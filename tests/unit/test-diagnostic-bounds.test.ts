import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expectDomAbsent, summarizeValue, truncateUtf8 } from "../bounded-test-diagnostics";
import {
  DOM_SCALAR_METHODS,
  DOM_SCALAR_PROPERTIES,
  findUnsafeDomAbsenceAssertions,
  rewriteUnsafeDomAbsenceAssertions,
} from "../dom-assertion-safety";

const root = path.resolve(import.meta.dir, "../..");
const MAX_CANARY_OUTPUT_BYTES = 64 * 1024;

/**
 * A projection may only be exempted from the `toBeNull` scanner if its value
 * stays this small even for an element with a large subtree. Well under the
 * 64 KiB canary budget, because a single assertion is only part of a failure.
 */
const MAX_EXEMPT_PROJECTION_BYTES = 512;

/** Names excluded from the allowlist precisely because they carry the subtree. */
const SUBTREE_SIZED_PROJECTIONS = ["innerHTML", "outerHTML", "textContent"];

function buildFixtureElement(rows: number): HTMLElement {
  const container = document.createElement("div");
  container.id = "fixture";
  container.className = "panel";
  container.setAttribute("data-state", "ready");
  container.innerHTML = Array.from(
    { length: rows },
    (_, index) => `<span class="row" data-index="${index}">row ${index} content</span>`,
  ).join("");
  return container;
}

function projectionByteLength(value: unknown): number {
  return Buffer.byteLength(typeof value === "string" ? value : String(value), "utf8");
}

describe("bounded test diagnostics", () => {
  test("detects and faithfully rewrites DOM-producing absence assertions", () => {
    const source = [
      "expect(screen.queryByRole('button')).toBeNull();",
      "expect(container.querySelector('.spinner')).toBeNull();",
      "expect(await screen.findByRole('status')).toBeNull();",
      "expect(container.querySelectorAll('.item')[0]).toBeNull();",
      "expect(container.querySelector('.spinner')?.getAttribute('data-state')).toBeNull();",
      "expect(container.querySelector('.ready')).not.toBeNull();",
    ].join("\n");

    expect(findUnsafeDomAbsenceAssertions("fixture.test.ts", source)).toHaveLength(4);
    expect(rewriteUnsafeDomAbsenceAssertions("fixture.test.ts", source)).toBe(
      [
        "expect(screen.queryByRole('button') === null).toBe(true);",
        "expect(container.querySelector('.spinner') === null).toBe(true);",
        "expect(await screen.findByRole('status') === null).toBe(true);",
        "expect(container.querySelectorAll('.item')[0] === null).toBe(true);",
        "expect(container.querySelector('.spinner')?.getAttribute('data-state')).toBeNull();",
        "expect(container.querySelector('.ready')).not.toBeNull();",
      ].join("\n"),
    );
  });

  test("rejects malformed source instead of scanning a partial tree", () => {
    const source = [
      "expect(container.querySelector('.spinner')).toBeNull();",
      "const broken = ;",
    ].join("\n");

    for (const scan of [findUnsafeDomAbsenceAssertions, rewriteUnsafeDomAbsenceAssertions]) {
      expect(() => scan("malformed.test.ts", source)).toThrow(/^malformed\.test\.ts: .+/);
    }
  });

  test("classifies template literal projections conservatively", () => {
    const assertions = [
      { source: "expect(container.querySelector('.spinner')[`id`]).toBeNull();", hits: 0 },
      {
        source: "expect(container.querySelector('.spinner')[`getAttribute`]('x')).toBeNull();",
        hits: 0,
      },
      {
        source: "expect(container.querySelector('.spinner')[`textContent`]).toBeNull();",
        hits: 1,
      },
      { source: "expect(container.querySelector('.spinner')[`${key}`]).toBeNull();", hits: 1 },
    ];

    for (const { source, hits } of assertions) {
      expect({
        source,
        hits: findUnsafeDomAbsenceAssertions("fixture.test.ts", source).length,
      }).toEqual({ source, hits });
    }
  });

  test("flags spread DOM arguments even when their expression is a scalar projection", () => {
    for (const received of [
      "...container.querySelectorAll('.item')",
      "...container.querySelector('.spinner')!.id",
      "...container.querySelector('.spinner')!.getAttribute('x')",
    ]) {
      const source = `expect(${received}).toBeNull();`;
      const hits = findUnsafeDomAbsenceAssertions("fixture.test.ts", source);
      expect(hits).toHaveLength(1);
      expect(source.slice(hits[0]!.receivedStart, hits[0]!.receivedEnd)).toBe(received);
    }

    expect(
      findUnsafeDomAbsenceAssertions("fixture.test.ts", "expect(...values).toBeNull();"),
    ).toEqual([]);
  });

  test("exempts every allowlisted scalar projection", () => {
    const source = [
      "expect(container.querySelector('.spinner')?.getAttribute('data-state')).toBeNull();",
      "expect(container.querySelector('.spinner')?.getAttributeNS(null, 'x')).toBeNull();",
      "expect(container.querySelector('.spinner')!.hasAttribute('data-state')).toBeNull();",
      "expect(container.querySelector('.spinner')!.hasAttributeNS(null, 'x')).toBeNull();",
      "expect(container.querySelector('.spinner')!.matches('.spinner')).toBeNull();",
      "expect(container.querySelector('input')!.checked).toBeNull();",
      "expect(container.querySelector('.spinner')!.className).toBeNull();",
      "expect(container.querySelector('input')!.disabled).toBeNull();",
      "expect(container.querySelector('.spinner')!.id).toBeNull();",
      "expect(container.querySelectorAll('.item').length).toBeNull();",
      "expect(container.querySelector('.spinner')!.nodeName).toBeNull();",
      "expect(container.querySelector('.spinner')!.nodeType).toBeNull();",
      "expect(container.querySelector('.spinner')!.nodeValue).toBeNull();",
      "expect(container.querySelector('option')!.selected).toBeNull();",
      "expect(container.querySelector('.spinner')!.tagName).toBeNull();",
      "expect(container.querySelector('input')!.value).toBeNull();",
      // Bracket form of the same reads.
      "expect(container.querySelector('.spinner')['id']).toBeNull();",
      "expect(container.querySelector('.spinner')['getAttribute']('data-state')).toBeNull();",
      // The scalar-ness of getAttribute does not depend on where the query sits.
      "expect(element.getAttribute(container.querySelector('.spinner')!.id)).toBeNull();",
    ].join("\n");

    expect(findUnsafeDomAbsenceAssertions("fixture.test.ts", source)).toEqual([]);
    expect(rewriteUnsafeDomAbsenceAssertions("fixture.test.ts", source)).toBe(source);
  });

  test("looks through parentheses, non-null, as, angle-bracket, and satisfies", () => {
    const wrapped = [
      "expect((container.querySelector('.spinner')!.id)).toBeNull();",
      "expect(container.querySelector('.spinner')!.getAttribute('x')!).toBeNull();",
      "expect(container.querySelector('.spinner')!.id as string).toBeNull();",
      "expect(<string>container.querySelector('.spinner')!.id).toBeNull();",
      "expect(container.querySelector('.spinner')!.id satisfies string).toBeNull();",
    ];
    for (const assertion of wrapped) {
      expect({
        assertion,
        hits: findUnsafeDomAbsenceAssertions("f.test.ts", assertion).length,
      }).toEqual({ assertion, hits: 0 });
    }

    // The same wrappers must not launder a node into an exemption.
    const laundered = [
      "expect((container.querySelector('.spinner'))).toBeNull();",
      "expect(container.querySelector('.spinner')!).toBeNull();",
      "expect(container.querySelector('.spinner') as HTMLElement).toBeNull();",
      "expect(<HTMLElement>container.querySelector('.spinner')).toBeNull();",
      "expect(container.querySelector('.spinner') satisfies Element | null).toBeNull();",
    ];
    for (const assertion of laundered) {
      expect({
        assertion,
        hits: findUnsafeDomAbsenceAssertions("f.test.ts", assertion).length,
      }).toEqual({ assertion, hits: 1 });
    }
  });

  test("still flags node projections and subtree-sized strings", () => {
    const flagged = [
      "expect(container.querySelector('.spinner')!.innerHTML).toBeNull();",
      "expect(container.querySelector('.spinner')!.outerHTML).toBeNull();",
      "expect(container.querySelector('.spinner')!.textContent).toBeNull();",
      "expect(container.querySelector('.spinner')['textContent']).toBeNull();",
      "expect(container.querySelector('.spinner')?.parentElement).toBeNull();",
      "expect(container.querySelector('.spinner')!.closest('.panel')).toBeNull();",
      "expect(container.querySelectorAll('.item').item(0)).toBeNull();",
      "expect((container.querySelector('.spinner') as HTMLElement).firstElementChild).toBeNull();",
    ];

    for (const assertion of flagged) {
      expect({
        assertion,
        hits: findUnsafeDomAbsenceAssertions("f.test.ts", assertion).length,
      }).toEqual({ assertion, hits: 1 });
    }
  });

  test("exempts only projections that stay small for a large subtree", () => {
    const container = buildFixtureElement(400);
    const input = document.createElement("input");
    input.value = "typed";
    const probes: Record<string, () => unknown> = {
      getAttribute: () => container.getAttribute("data-state"),
      getAttributeNS: () => container.getAttributeNS(null, "data-state"),
      hasAttribute: () => container.hasAttribute("data-state"),
      hasAttributeNS: () => container.hasAttributeNS(null, "data-state"),
      matches: () => container.matches(".panel"),
      checked: () => input.checked,
      className: () => container.className,
      disabled: () => input.disabled,
      id: () => container.id,
      length: () => container.querySelectorAll(".row").length,
      nodeName: () => container.nodeName,
      nodeType: () => container.nodeType,
      nodeValue: () => container.firstChild?.firstChild?.nodeValue,
      selected: () => document.createElement("option").selected,
      tagName: () => container.tagName,
      value: () => input.value,
    };

    // Every allowlist entry must have a probe, so widening the allowlist cannot
    // land without evidence that the new projection is bounded.
    expect(Object.keys(probes).sort()).toEqual(
      [...DOM_SCALAR_METHODS, ...DOM_SCALAR_PROPERTIES].sort(),
    );

    const oversized = Object.entries(probes)
      .filter(([, probe]) => projectionByteLength(probe()) > MAX_EXEMPT_PROJECTION_BYTES)
      .map(([name]) => name);
    expect(oversized).toEqual([]);

    // Guard against a fixture too small to distinguish the two classes, then
    // pin the reason the subtree-sized projections are excluded.
    expect(projectionByteLength(container.innerHTML)).toBeGreaterThan(
      MAX_EXEMPT_PROJECTION_BYTES * 8,
    );
    for (const projection of SUBTREE_SIZED_PROJECTIONS) {
      expect({ projection, exempt: DOM_SCALAR_PROPERTIES.has(projection) }).toEqual({
        projection,
        exempt: false,
      });
      expect(
        projectionByteLength((container as unknown as Record<string, unknown>)[projection]),
      ).toBeGreaterThan(MAX_EXEMPT_PROJECTION_BYTES);
    }
  });

  test("distinguishes shared references from genuine cycles", () => {
    const shared = { id: 42 };
    expect(summarizeValue({ a: shared, b: shared })).toBe(
      "Object { a: Object { id: 42 }, b: Object { id: 42 } }",
    );

    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(summarizeValue(circular)).toBe("Object { self: [Circular] }");
  });

  test("bounds depth, collection size, object keys, and special collections", () => {
    expect(summarizeValue({ first: { second: { third: true } } })).toBe(
      "Object { first: Object { second: [Object] } }",
    );
    expect(summarizeValue(Array.from({ length: 14 }, (_, index) => index))).toContain("… 2 more");
    expect(
      summarizeValue(
        Object.fromEntries(Array.from({ length: 22 }, (_, index) => [`key${index}`, index])),
      ),
    ).toContain("… 2 more keys");
    expect(summarizeValue(new Map([["key", "value"]]))).toBe("[Map(size=1)]");
    expect(summarizeValue(new Set([1, 2]))).toBe("[Set(size=2)]");
  });

  test("does not invoke accessors and truncates at a valid UTF-8 boundary", () => {
    const target = {};
    Object.defineProperty(target, "danger", {
      enumerable: true,
      get: () => {
        throw new Error("must not run");
      },
    });
    expect(summarizeValue(target)).toBe("Object { danger: [Accessor] }");

    const truncated = truncateUtf8("😀".repeat(100), 64);
    expect(Buffer.byteLength(truncated)).toBeLessThanOrEqual(64);
    expect(truncated).not.toContain("�");
    expect(truncated).toContain("truncated at 64 bytes");
  });

  test("keeps a failing DOM console diagnostic below the byte budget", async () => {
    const child = Bun.spawn(
      ["bun", "test", "./test-fixtures/test-diagnostics/console-object-failure.test.ts"],
      { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env } },
    );
    let bytes = 0;
    let output = "";
    const consume = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) {
        bytes += chunk.byteLength;
        if (bytes > MAX_CANARY_OUTPUT_BYTES) child.kill("SIGKILL");
        if (output.length < MAX_CANARY_OUTPUT_BYTES) output += Buffer.from(chunk).toString("utf8");
      }
    };
    await Promise.all([consume(child.stdout), consume(child.stderr)]);
    const status = await child.exited;

    expect(status).not.toBe(0);
    expect(bytes).toBeLessThan(MAX_CANARY_OUTPUT_BYTES);
    expect(output).toContain("intentional diagnostic canary");
    expect(output).toContain('<button aria-label="Context window">');
    expect(output).not.toContain("react-stack-top-frame");
  }, 10_000);

  test("reports an unexpected DOM element without serializing its subtree", () => {
    const element = buildFixtureElement(400);

    expect(() => expectDomAbsent(element, "inactive tab marker")).toThrow(
      'inactive tab marker: expected no matching element; received <div id="fixture">',
    );
    try {
      expectDomAbsent(element, "inactive tab marker");
      throw new Error("expected expectDomAbsent to fail");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(Buffer.byteLength(message, "utf8")).toBeLessThan(MAX_EXEMPT_PROJECTION_BYTES * 2);
      expect(message).toContain('id="fixture"');
      expect(message).not.toContain("row 399 content");
    }
  });

  test("keeps Node-only console diagnostics below the same byte budget", async () => {
    const child = Bun.spawn(
      [
        "bun",
        "test",
        "--preload",
        "./tests/setup-node.ts",
        "./test-fixtures/test-diagnostics/console-node-object-failure.test.ts",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env } },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
      child.exited,
    ]);
    const output = Buffer.concat([Buffer.from(stdout), Buffer.from(stderr)]);

    expect(status).not.toBe(0);
    expect(output.byteLength).toBeLessThan(MAX_CANARY_OUTPUT_BYTES);
    expect(output.toString("utf8")).toContain("intentional node diagnostic canary");
  }, 10_000);

  test("a run a test starts itself does not inherit this run's report folder", async () => {
    // The outer process is given a folder, as the validation worker gives one.
    // What it starts must not see it, whichever way the environment is passed.
    const print = "process.stdout.write(process.env.ORKESTRATOR_TEST_REPORT_DIR ?? 'none')";
    const outer = (setup: string) => `${setup}
      const { spawnSync } = require("node:child_process");
      const start = (options) =>
        spawnSync(process.execPath, ["-e", ${JSON.stringify(print)}], { encoding: "utf8", ...options }).stdout;
      process.stdout.write([start({}), start({ env: { ...process.env } })].join(" "));`;
    const run = async (setup: string) => {
      const child = Bun.spawn([process.execPath, "-e", outer(setup)], {
        cwd: root,
        stdout: "pipe",
        stderr: "inherit",
        env: { ...process.env, ORKESTRATOR_TEST_REPORT_DIR: "sentinel" },
      });
      const [output, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect(status).toBe(0);
      return output;
    };
    expect(await run('require("./tests/isolate-report-dir.ts");')).toBe("none none");
    // Without it the folder is handed on, so the check above can fail.
    expect(await run("")).toBe("sentinel sentinel");
  }, 10_000);

  test("assigns the browser and Node-only preload stacks to the intended workspaces", async () => {
    expect(path.basename(path.dirname(process.env.GIT_CONFIG_GLOBAL ?? ""))).toMatch(
      /^orkestrator-test-git-config-/,
    );
    // A throwaway suite a test starts must not report into this run's folder.
    expect(process.env.ORKESTRATOR_TEST_REPORT_DIR).toBeUndefined();
    for (const setup of ["tests/setup.ts", "tests/setup-node.ts"]) {
      const source = await readFile(path.join(root, setup), "utf8");
      expect(source).toContain('import "./isolate-git-config"');
      expect(source).toContain('import "./isolate-worktree-dir"');
      expect(source).toContain('import "./isolate-report-dir"');
    }
    for (const config of ["apps/web/bunfig.toml", "apps/web-public/bunfig.toml"]) {
      const source = await readFile(path.join(root, config), "utf8");
      expect(source).toContain("register-dom.ts");
      expect(source).toContain("setup.ts");
    }
    // The root group's preload picks the stack per set (plan item 3004, V-7):
    // the DOM set gets the browser stack, the node set the Node-only one.
    const rootConfig = Bun.TOML.parse(await readFile(path.join(root, "bunfig.toml"), "utf8")) as {
      test?: { preload?: string[] };
    };
    expect(rootConfig.test?.preload).toEqual(["./tests/root-preload.ts"]);
    const rootPreload = await readFile(path.join(root, "tests/root-preload.ts"), "utf8");
    for (const stack of [
      'require("./register-dom")',
      'require("./setup")',
      'require("./setup-node")',
    ])
      expect(rootPreload).toContain(stack);
    const backendConfig = Bun.TOML.parse(
      await readFile(path.join(root, "apps/backend/bunfig.toml"), "utf8"),
    ) as { test?: { preload?: string[] } };
    expect(backendConfig.test?.preload).toEqual(["../../tests/setup-node.ts"]);
    for (const manifest of [
      "apps/backend/package.json",
      "apps/desktop/package.json",
      "packages/cli/package.json",
      "packages/protocol/package.json",
    ]) {
      const source = await readFile(path.join(root, manifest), "utf8");
      expect(source).toContain("tests/setup-node.ts");
    }
  });
});
