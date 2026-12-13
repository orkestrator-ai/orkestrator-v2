import { expect, test } from "bun:test";
import { runGuards, REPOSITORY_GUARDS } from "../../scripts/guards";
import { ownershipWarnings } from "../source-guards/backend-ownership";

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
