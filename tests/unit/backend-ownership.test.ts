import { expect, test } from "bun:test";
import { runGuards, REPOSITORY_GUARDS } from "../../scripts/guards";
import { addedRanges, diffHeaderPath, ownershipWarnings } from "../source-guards/backend-ownership";

const file = "apps/web/src/stores/work.ts";
test.each([
  ["sequence", "await backend.createProject();\nawait invoke('start_environment');"],
  ["timer", "setTimeout(() => retryOperation(id), 300);"],
  ["lock", "const projectRemovalLocks = new Set<string>();"],
  ["persistence", "localStorage.setItem('sharedDraft', text);"],
  ["policy", "function canDeleteEnvironment(env) { return env.owner === user; }"],
])("%s warns at the added line without blocking review", async (rule, code) => {
  const lines: string[] = [];
  const guard = REPOSITORY_GUARDS.find((entry) => entry.id === "backend-ownership")!;
  const result = await runGuards({
    guards: [
      {
        ...guard,
        run: () =>
          ownershipWarnings(
            file,
            "async function run(){\n" + code + "\n}",
            (n) => n === (rule === "sequence" ? 3 : 2),
          ),
      },
    ],
    registerTests: false,
    log: (line) => lines.push(line),
  });
  expect(result).toBe(0);
  expect(lines.join("\n")).toContain(
    `WARN backend-ownership (advisory)\n${file}:${rule === "sequence" ? 3 : 2} [${rule}]`,
  );
});
test("leaves private input, layout, display timers, read refresh and separate handlers alone", () => {
  const source = `
 const focused = useRef(false);
 const canShowProject = project != null;
 localStorage.setItem("panel-width", width);
 sessionStorage.setItem("private-input", text);
 setTimeout(() => hideToast(), 1000);
 setTimeout(() => updateLayout("retry pending"), 100);
 setInterval(() => refreshSnapshot(), 1000);
 const create = () => backend.createProject();
 const remove = () => backend.deleteProject();
 `;
  expect(ownershipWarnings(file, source)).toEqual([]);
  expect(ownershipWarnings(file, "const sessionLock = new Map()", () => false)).toEqual([]);
  expect(
    ownershipWarnings(file.replace(".ts", ".test.ts"), "const sessionLock = new Map()"),
  ).toEqual([]);
});

test("a workflow call added inside an existing timer warns on its own line", () => {
  const source = [
    "function poll(id) {", // 1
    "  setTimeout(() => {", // 2
    "    showSpinner();", // 3
    "    retryOperation(id);", // 4
    "  }, 300);", // 5
    "}", // 6
  ].join("\n");
  expect(ownershipWarnings(file, source, (line) => line === 4)).toEqual([
    `${file}:4 [timer] Will this retry or mutation continue after the last client disconnects?`,
  ]);
  // An unchanged retry beside a new display call is not new workflow code.
  expect(ownershipWarnings(file, source, (line) => line === 3)).toEqual([]);
  // A new timer still reports once, at its start.
  expect(ownershipWarnings(file, source, (line) => line >= 2)).toEqual([
    `${file}:2 [timer] Will this retry or mutation continue after the last client disconnects?`,
  ]);
});

test("reducer and controller dispatch is presentation state, not a backend write", () => {
  const source = `
 function hide() { setTimeout(() => dispatch({ type: "hide" }), 300); }
 class Scroll { pin() { this.dispatch({ type: "pin" }); this.dispatch({ type: "settle" }); } }
 function both() { dispatch({ type: "a" }); dispatch({ type: "b" }); }
 `;
  expect(ownershipWarnings(file, source)).toEqual([]);
  // A dispatch that names a backend domain, or a workflow verb, still warns.
  expect(
    ownershipWarnings(
      file,
      "function go(){ sessionStore.dispatch(a); sessionStore.dispatch(b); }\nsetTimeout(() => dispatchRun(id), 1);",
    ),
  ).toEqual([
    `${file}:2 [timer] Will this retry or mutation continue after the last client disconnects?`,
    `${file}:1 [sequence] Can one backend operation own these writes and recover a partial result?`,
  ]);
});

test("diff headers decode Git-quoted paths and hunks give added ranges", () => {
  expect(diffHeaderPath("b/apps/web/src/a.ts")).toBe("apps/web/src/a.ts");
  expect(diffHeaderPath('"b/apps/web/src/caf\\303\\251.ts"')).toBe("apps/web/src/café.ts");
  expect(diffHeaderPath('"b/apps/web/src/q\\"uote\\\\d\\tx.ts"')).toBe(
    'apps/web/src/q"uote\\d\tx.ts',
  );
  expect(diffHeaderPath("b/apps/web/src/with space.ts\t")).toBe("apps/web/src/with space.ts");
  expect(diffHeaderPath("/dev/null")).toBeNull();
  const diff = [
    "diff --git a/apps/web/src/a.ts b/apps/web/src/a.ts",
    "--- a/apps/web/src/a.ts",
    "+++ b/apps/web/src/a.ts",
    "@@ -3 +3 @@",
    "@@ -9,0 +10,2 @@",
    "@@ -20,3 +21,0 @@",
    'diff --git "a/apps/web/src/caf\\303\\251.ts" "b/apps/web/src/caf\\303\\251.ts"',
    "new file mode 100644",
    "--- /dev/null",
    '+++ "b/apps/web/src/caf\\303\\251.ts"',
    "@@ -0,0 +1,4 @@",
    "diff --git a/apps/web/src/gone.ts b/apps/web/src/gone.ts",
    "--- a/apps/web/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
  ].join("\n");
  expect(Object.fromEntries(addedRanges(diff))).toEqual({
    "apps/web/src/a.ts": [
      [3, 1],
      [10, 2],
      [21, 0],
    ],
    "apps/web/src/café.ts": [[1, 4]],
  });
});

test("an advisory guard that throws or passes never fails the run", async () => {
  const lines: string[] = [];
  const result = await runGuards({
    guards: [
      {
        id: "backend-ownership",
        advisory: true,
        description: "throws",
        advice: "Review it.",
        run: () => {
          throw new Error("parse failed");
        },
      },
      { id: "raw-console", advisory: true, description: "passes", advice: "", run: () => [] },
    ],
    registerTests: false,
    log: (line) => lines.push(line),
  });
  expect(result).toBe(0);
  const output = lines.join("\n");
  expect(output).toContain("WARN backend-ownership (advisory)\nthe guard threw: parse failed");
  expect(output).toMatch(/^PASS raw-console \(/m);
  expect(output).toContain("Guards completed with 1 advisory warning(s)");
});
