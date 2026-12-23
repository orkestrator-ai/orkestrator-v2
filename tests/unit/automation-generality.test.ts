import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Automations are general: any part of Orkestrator can declare an event, and
 * the engine, storage, screens, agent tools and CLI read what it declares.
 * So none of them may name an event type or know what one is about. That
 * belongs in the event's own source (`automation-events/sources/`) and in the
 * ready-made templates, which are data.
 *
 * When this fails, move the special case into the source: a field, a target,
 * a signal or a sentence in its catalogue entry. See "Adding an event" in
 * `docs/architecture/automations.md`.
 */

const root = join(import.meta.dir, "../..");
const EVENTS = join(root, "apps/backend/src/core/automation-events");
const SOURCES = join(EVENTS, "sources");
/** The ready-made automations: data that names events, checked below to be only that. */
const TEMPLATES = join(EVENTS, "templates");

const GENERAL = [
  "packages/protocol/src/automation-events.ts",
  "packages/protocol/src/automation-templates.ts",
  "packages/protocol/src/scheduled-jobs.ts",
  "apps/backend/src/core/automation-events",
  "apps/backend/src/core/scheduled-jobs",
  "apps/backend/src/core/storage/scheduled-jobs.ts",
  "apps/backend/src/core/commands/registry-scheduled-jobs.ts",
  "apps/backend/src/core/public-api/actions-schedules.ts",
  "apps/web/src/components/automations",
  "apps/web/src/components/settings/ScheduleManager.tsx",
  "apps/web/src/components/settings/ScheduleDialog.tsx",
  "apps/web/src/components/settings/SchedulesSettings.tsx",
  "apps/web/src/components/projects/ProjectSchedulesView.tsx",
  "apps/web/src/lib/backend/scheduled-jobs.ts",
  "packages/cli/src/client/commands/schedule.ts",
];

function files(path: string): string[] {
  const full = join(root, path);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [full];
  return readdirSync(full).flatMap((name) => files(join(path, name)));
}

const general = GENERAL.flatMap(files).filter(
  (file) =>
    !file.startsWith(SOURCES) &&
    !file.startsWith(TEMPLATES) &&
    !/\.(test|spec)\.tsx?$|test-support/.test(file),
);

/** Code only: prose may use an event as an example. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

function declaredEvents(): string[] {
  if (!existsSync(SOURCES)) return [];
  return files(relative(root, SOURCES))
    .filter((file) => !file.endsWith(".test.ts"))
    .flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/\bname:\s*"([a-z][a-z-]*\.[a-z][a-z-]*)"/g)].map(
        (match) => match[1]!,
      ),
    );
}

/** Words only an event's own source has a reason to use. */
const SUBJECT_WORDS =
  /pull[-_ ]?request|\bpr\b(?!-\d)|\bprUrl\b|\bprState\b|mergeab|checkSummary|headSha|github|multi[-_ ]?review|build[-_ ]?pipeline/i;

/** Lines about what an automation may do, not about what set it off. */
const ALLOWED: Record<string, RegExp> = {
  // The public action and tool names a schedule's own action can call.
  "apps/backend/src/core/scheduled-jobs/tools.ts": /description|Tool|tool|action/,
};

describe("automations stay general", () => {
  test("the scan reaches the engine, the surfaces and the event sources", () => {
    const scanned = general.map((file) => relative(root, file));
    for (const part of ["event-model.ts", "ledger.ts", "executor.ts", "ScheduleManager.tsx"]) {
      expect(scanned.some((file) => file.endsWith(part))).toBe(true);
    }
  });

  test("templates are data in one file, which only the composition root reads", () => {
    const own = files(relative(root, TEMPLATES)).filter((file) => !file.endsWith(".test.ts"));
    expect(own.map((file) => relative(TEMPLATES, file))).toEqual(["index.ts"]);
    const text = code(readFileSync(own[0]!, "utf8"));
    expect(text).not.toMatch(/\bfunction\b|\bclass\b|\bawait\b|\bif \(|from "\./);
    const readers = [...general, join(root, "apps/backend/src/core/index.ts")].filter((file) =>
      readFileSync(file, "utf8").includes("automation-events/templates/index"),
    );
    expect(readers.map((file) => relative(root, file))).toEqual(["apps/backend/src/core/index.ts"]);
  });

  test("no general file names a template", () => {
    const text = readFileSync(join(TEMPLATES, "index.ts"), "utf8");
    const ids = [...text.matchAll(/^\s{4}id: "([^"]+)"/gm)].map((match) => match[1]!);
    expect(ids.length).toBeGreaterThan(0);
    const found = general.flatMap((file) => {
      const source = readFileSync(file, "utf8");
      return ids.filter((id) => source.includes(id)).map((id) => `${relative(root, file)}: ${id}`);
    });
    expect(found).toEqual([]);
  });

  test("no general file names an event type", () => {
    const events = declaredEvents();
    const found = general.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return events
        .filter((event) => new RegExp(`["'\`]${event.replaceAll(".", "\\.")}["'\`]`).test(text))
        .map((event) => `${relative(root, file)}: ${event}`);
    });
    expect(found).toEqual([]);
  });

  test("no general file contains logic about what an event is about", () => {
    const found = general.flatMap((file) => {
      const name = relative(root, file);
      return code(readFileSync(file, "utf8"))
        .split("\n")
        .filter((line) => SUBJECT_WORDS.test(line) && !ALLOWED[name]?.test(line))
        .map((line) => `${name}: ${line.trim()}`);
    });
    expect(found).toEqual([]);
  });
});
