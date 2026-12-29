import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Manifest } from "vite";
import {
  rendererEntryKey,
  startupKeys,
  staticClosure,
  wideStartupKeys,
} from "../../scripts/build-size-report";
import {
  WIDE_STARTUP_CHUNK_LIMIT,
  WIDE_STARTUP_OUTPUT_BUDGET,
} from "../../vite-plugin-startup-chunks";

/**
 * How long one production build may take. It needs about 20 s of CPU time, and
 * nothing can be awaited in its place; on a starved host it took over a minute
 * (flake 10615).
 */
const RENDERER_BUILD_MS = 180_000;

test("the built startup document preloads the renderer's static closure after its CSP", async () => {
  const web = resolve(import.meta.dir, "../..");
  const out = await mkdtemp(join(tmpdir(), "ork-renderer-preload-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        join(web, "node_modules/vite/bin/vite.js"),
        "build",
        "--outDir",
        out,
        "--manifest",
        "--logLevel",
        "error",
      ],
      {
        cwd: web,
        env: { ...process.env, NODE_ENV: "production" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: RENDERER_BUILD_MS,
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exit, [stdout, stderr].join("\n")).toBe(0);

    const [html, manifestJson] = await Promise.all([
      readFile(join(out, "index.html"), "utf8"),
      readFile(join(out, ".vite/manifest.json"), "utf8"),
    ]);
    const manifest = JSON.parse(manifestJson) as Manifest;
    const files = (keys: Iterable<string>) => new Set([...keys].map((key) => manifest[key]!.file));
    const closure = files(staticClosure(manifest, [rendererEntryKey(manifest)]));
    expect(closure.size).toBeGreaterThan(1);

    const page = new DOMParser().parseFromString(html, "text/html");
    const head = Array.from(page.head.children);
    const csp = head.findIndex(
      (element) => element.getAttribute("http-equiv")?.toLowerCase() === "content-security-policy",
    );
    expect(csp).toBeGreaterThanOrEqual(0);
    const preloads = head.filter((element) => element.matches('link[rel="modulepreload"]'));
    const hrefs = preloads.map((link) => link.getAttribute("href"));
    expect(new Set(hrefs).size).toBe(hrefs.length);
    for (const link of preloads) expect(head.indexOf(link)).toBeGreaterThan(csp);

    // The static startup frame ships in the built document (UI-performance 2002).
    expect(page.querySelector("#root [data-startup-frame]")?.textContent).toContain("Starting…");
    const scripts = Array.from(page.querySelectorAll("script"));
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) {
      expect(script.hasAttribute("src")).toBe(true);
      expect(script.textContent?.trim()).toBe("");
    }
    // Rolldown may share code by importing the same module already installed
    // by the startup script. The remaining chunks need their own preload.
    const startupScript = `./${manifest["index.html"]?.file}`;
    expect(
      head.findIndex(
        (element) =>
          element.matches('script[type="module"]') && element.getAttribute("src") === startupScript,
      ),
    ).toBeGreaterThan(csp);
    for (const file of closure) {
      const href = `./${file}`;
      if (href !== startupScript) expect(hrefs).toContain(href);
    }

    // The links a phone skips are the workspace's own files, all of them and
    // no other: a phone fetches every link that has no condition.
    const startup = files(startupKeys(manifest));
    const wideStartup = files(wideStartupKeys(manifest));
    const wideOnly = preloads.filter((link) => link.hasAttribute("media"));
    expect(wideOnly.map((link) => link.getAttribute("href")).sort()).toEqual(
      [...wideStartup]
        .filter((file) => !startup.has(file))
        .map((file) => `./${file}`)
        .sort(),
    );
    expect(wideOnly.length).toBeGreaterThan(0);
    for (const link of wideOnly) {
      expect(link.getAttribute("media")).toBe("not all and (max-width: 767px)");
    }
    // Everything the document names is what a wide window downloads to start.
    const named = [startupScript, ...hrefs];
    expect(new Set(named)).toEqual(new Set([...wideStartup].map((file) => `./${file}`)));
    expect(named.length).toBeLessThanOrEqual(WIDE_STARTUP_CHUNK_LIMIT);
    const sizes = named.map((href) => Bun.file(join(out, href!)).size);
    expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(
      WIDE_STARTUP_OUTPUT_BUDGET,
    );
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 200_000);
