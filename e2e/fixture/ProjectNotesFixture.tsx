import { useState } from "react";
import { ProjectWorkspace } from "../../apps/web/src/components/projects/ProjectWorkspace";
import { Toaster } from "../../apps/web/src/components/ui/sonner";
import { TooltipProvider } from "../../apps/web/src/components/ui/tooltip";
import { useProjectStore, useUIStore } from "../../apps/web/src/stores";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import type { Project } from "../../apps/web/src/types";

const PROJECT_ID = "notes-project";
const STATE_KEY = "project-notes-fixture";
const MACHINE = "Workshop";
const SAVED_AT = "2026-12-24T09:30:00.000Z";

const LONG_PATH = `packages/checkout/${"deeply-nested-folder/".repeat(12)}settings.example.toml`;
const LONG_ADDRESS = `https://example.invalid/runbooks/${"release-checklist-".repeat(14)}final`;

const NOTES = `# Acme Storefront

These notes say how we work on the storefront. They are written for every agent that starts on this project, so keep them short, keep them current and say why a rule exists whenever the reason is not obvious from the rule itself.

## Before you start

- Run the **unit tests** first. A red suite is worth a message before any other work.
- Use \`make seed\` for local data, never a copy of the live shop.
- Ask before you add a dependency.

## Checkout

The payment code is fragile. Change one thing at a time and write down what you tried:

1. Reproduce the problem with a test.
2. Fix it in the smallest place that works.
3. Run the slow checkout tests as well.

\`\`\`sh
make test
make checkout-tests CHECKOUT_REGION=all CHECKOUT_CURRENCY=all CHECKOUT_REPORT=reports/checkout/latest/full-report.json
\`\`\`

## Releases

Settings live in ${LONG_PATH}

The runbook is at ${LONG_ADDRESS}

| Day | Who | What |
| --- | --- | --- |
| Tuesday | Robin | Cuts the release |
| Thursday | Sam | Checks the numbers |

## Pictures and links

![The checkout flow](https://pictures.example.invalid/checkout.png)

See the [style guide](https://example.invalid/style) and [the seed script](/srv/acme/seed.ts).
`;

function rules(count: number): string {
  return Array.from(
    { length: count },
    (_, index) =>
      `### Rule ${index + 1}\n\nKeep the change small, say what you checked and leave the storefront as you would like to find it. This is rule number ${index + 1} of the long list.\n`,
  ).join("\n");
}

const TEXTS: Record<string, string> = {
  normal: NOTES,
  empty: "",
  long: `${NOTES}\n## House rules\n\n${rules(60)}\nThis is the last line of the notes.\n`,
  // Past what agents are sent whole, and past what the Markdown parser takes at once.
  over: `${NOTES}\n## House rules\n\n${rules(240)}\nThis is the last line of the notes.\n`,
  // One paragraph past what the Markdown parser takes at once, so it is not formatted.
  block: `${NOTES}\n## House rules\n\n${`Settings live in ${LONG_PATH} and the runbook is at ${LONG_ADDRESS} for now. `.repeat(80)}\n\nThis is the last line of the notes.\n`,
  huge: `${NOTES}\n## House rules\n\n${rules(2_600)}\nThis is the last line of the notes.\n`,
};

interface FixtureState {
  content: string;
  revision: number;
  savedBy: "user" | "coordinator";
  savedAt: string;
  undecided: number;
  /** Notes cannot be read until the spec turns this off. */
  refusing: boolean;
  drafts: Record<string, { value: unknown; revision: number }>;
}

function read(): FixtureState {
  return JSON.parse(sessionStorage.getItem(STATE_KEY)!) as FixtureState;
}

function write(change: Partial<FixtureState>): FixtureState {
  const next = { ...read(), ...change };
  sessionStorage.setItem(STATE_KEY, JSON.stringify(next));
  return next;
}

function install(params: URLSearchParams): boolean {
  if (!sessionStorage.getItem(STATE_KEY)) {
    const content = TEXTS[params.get("notes") ?? "normal"] ?? NOTES;
    const state: FixtureState = {
      content,
      revision: content ? 4 : 0,
      savedBy: params.has("coordinator") ? "coordinator" : "user",
      savedAt: SAVED_AT,
      undecided: Number(params.get("undecided") ?? 0),
      refusing: params.has("fail-load"),
      drafts: {},
    };
    sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
  }
  const note = ({ content, revision, savedAt, undecided } = read()) => ({
    projectId: PROJECT_ID,
    content,
    revision,
    updatedAt: savedAt,
    ...(undecided ? { undecided } : {}),
  });
  const version = {
    id: "version-1",
    revision: 3,
    savedAt: "2026-12-20T15:00:00.000Z",
    savedBy: "coordinator",
    machineName: MACHINE,
    length: 400,
  };
  const setAside = {
    ...version,
    id: "version-2",
    savedAt: "2026-12-22T11:00:00.000Z",
    savedBy: "user",
    conflict: true,
  };
  const old = params.has("old-machine");
  let unanswered = params.has("fail-save") ? 1 : 0;
  // Another writer gets in before this page's first save.
  let overtaken = params.has("conflict");
  window.orkestrator = {
    process: { exit: async () => undefined },
    window: { startDragging: async () => undefined },
    listen: () => () => undefined,
    invoke: async <T,>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
      const state = read();
      const draftKey = String(args.draftKey);
      switch (command) {
        case "get_project_notes":
          if (state.refusing) throw new Error("The machine did not answer");
          return note() as T;
        case "commit_project_notes": {
          await new Promise((done) => setTimeout(done, Number(params.get("save-ms") ?? 0)));
          if (unanswered-- > 0) throw new Error("The connection was lost");
          if (overtaken) {
            overtaken = false;
            const elsewhere = { content: "Saved by someone else.", revision: state.revision + 1 };
            return { conflict: true, note: note(write(elsewhere)) } as T;
          }
          if (args.expectedRevision !== state.revision)
            return { conflict: true, note: note() } as T;
          const next = write({
            content: String(args.content),
            revision: state.revision + 1,
            savedBy: "user",
            savedAt: new Date().toISOString(),
          });
          return { conflict: false, note: note(next) } as T;
        }
        case "list_project_notes_versions":
          if (old) throw new Error(`Unknown backend command: ${command}`);
          return {
            projectId: PROJECT_ID,
            current: {
              revision: state.revision,
              savedAt: state.savedAt,
              savedBy: state.savedBy,
              machineName: MACHINE,
              length: state.content.length,
            },
            versions: state.undecided ? [setAside, version] : [version],
          } as T;
        case "get_project_notes_version":
          return {
            ...(args.versionId === setAside.id ? setAside : version),
            content: `An earlier version, with a path: ${LONG_PATH}\n\n${NOTES}`,
          } as T;
        case "get_compose_draft":
          return (state.drafts[draftKey] ?? null) as T;
        case "save_compose_draft": {
          const saved = {
            value: args.value,
            revision: (state.drafts[draftKey]?.revision ?? 0) + 1,
          };
          write({ drafts: { ...state.drafts, [draftKey]: saved } });
          return saved as T;
        }
        case "delete_compose_draft": {
          const { [draftKey]: _deleted, ...drafts } = state.drafts;
          write({ drafts });
          return null as T;
        }
        default:
          throw new Error(`Unexpected project notes fixture command: ${command}`);
      }
    },
  } as unknown as Window["orkestrator"];
  const project: Project = {
    id: PROJECT_ID,
    name: "Acme Storefront",
    gitUrl: "https://example.invalid/acme/storefront.git",
    localPath: "/tmp/acme-storefront",
    addedAt: SAVED_AT,
    order: 0,
  };
  appCommandStore(useProjectStore.def).setState({ projects: [project] });
  appCommandStore(useUIStore.def).setState({ projectBoardTab: "notes" });
  return true;
}

/**
 * The project's Notes tab over an in-memory backend that a reload keeps.
 * `?notes=` picks the text (normal, empty, long, over, block, huge); `undecided`,
 * `fail-load`, `fail-save`, `conflict`, `old-machine`, `coordinator` and
 * `save-ms` set up the other states.
 */
export function ProjectNotesFixture() {
  useState(() => install(new URLSearchParams(window.location.search)));
  return (
    <TooltipProvider>
      <div className="flex h-screen flex-col bg-background text-foreground">
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-divider bg-chrome px-3 text-xs">
          <label htmlFor="other-field">Search</label>
          <input id="other-field" className="rounded-md bg-input-surface px-2" />
        </div>
        <main className="relative min-h-0 flex-1 overflow-hidden">
          <div className="absolute inset-0 bg-background">
            <ProjectWorkspace projectId={PROJECT_ID} />
          </div>
        </main>
      </div>
      <Toaster />
    </TooltipProvider>
  );
}
