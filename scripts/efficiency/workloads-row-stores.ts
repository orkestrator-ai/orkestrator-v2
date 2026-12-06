/**
 * Row-level store writes (efficiency item 2001, findings S-2 and S-4): how
 * many Kanban ticket rows and pane-layout rows one ticket operation or one
 * pane-layout selection write parses and serializes, against a Kanban store
 * of the size `docs/architecture/storage.md` records (871 tickets, about
 * 6.5 MB, 761 of them on one project's board).
 *
 * Rows are counted by interposing on `JSON.parse` and `JSON.stringify` for
 * the measured call only: a parse whose result is (or contains, one level
 * down) a ticket or a pane layout, and a stringify whose input is one, counts
 * once per such row. Encodings are unchanged. Storage runs on a temporary
 * data directory that is removed afterwards.
 */
import type { CaseDefinition, WorkloadContext, WorkloadDefinition } from "./harness.js";
import { loadCheckpointPause, withTempDir } from "./workload-temp-dir.js";

type Json = Record<string, unknown>;

const TICKETS = 871;
const BOARD_TICKETS = 761;
const OTHER_PROJECTS = 10;
/** About 7.5 KB per ticket row, so 871 rows are about 6.5 MB. */
const DESCRIPTION_BYTES = 7_000;
const PANE_LAYOUTS = 200;
const TABS_PER_LAYOUT = 8;

interface KanbanArea {
  addKanbanTask(projectId: string, title: string, description?: string): Promise<Json>;
  updateKanbanTask(taskId: string, updates: Json): Promise<Json>;
  getKanbanTask(taskId: string): Promise<Json | null>;
}

interface StorageLike {
  init(): Promise<void>;
  close?(): void;
  kanban: KanbanArea;
  addEnvironment(environment: Json): Promise<unknown>;
  savePaneLayout(environmentId: string, layout: Json, expectedRevision: number): Promise<Json>;
}

interface Modules {
  StorageService: new (dataDir: string) => StorageLike;
  createEnvironment: (projectId: string, options?: Json) => Json;
  seedStore: (dataDir: string, file: string, value: unknown) => void;
  readStoredValue: (dataDir: string, file: string) => unknown;
  paneLayoutVersion: number;
}

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTicket = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.projectId === "string" &&
  Array.isArray(value.comments);

const isPaneLayout = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.environmentId === "string" &&
  typeof value.revision === "number" &&
  "root" in value;

/** Rows of one kind in a value: itself, the items of an array, or the values of a record. */
function rowsIn(value: unknown, isRow: (value: unknown) => boolean): number {
  if (isRow(value)) return 1;
  if (Array.isArray(value)) return value.filter(isRow).length;
  if (isRecord(value)) return Object.values(value).filter(isRow).length;
  return 0;
}

/** Counts ticket and pane-layout rows parsed and serialized while `run` is pending. */
export async function countRowCodecs<T>(run: () => Promise<T>): Promise<{
  result: T;
  counters: {
    ticketRowsParsed: number;
    ticketRowsSerialized: number;
    paneLayoutRowsParsed: number;
    paneLayoutRowsSerialized: number;
  };
}> {
  const counters = {
    ticketRowsParsed: 0,
    ticketRowsSerialized: 0,
    paneLayoutRowsParsed: 0,
    paneLayoutRowsSerialized: 0,
  };
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  JSON.parse = function countedParse(text: string, reviver?: Parameters<typeof parse>[1]) {
    const value = parse.call(JSON, text, reviver) as unknown;
    counters.ticketRowsParsed += rowsIn(value, isTicket);
    counters.paneLayoutRowsParsed += rowsIn(value, isPaneLayout);
    return value;
  } as typeof JSON.parse;
  JSON.stringify = function countedStringify(...args: Parameters<typeof stringify>) {
    counters.ticketRowsSerialized += rowsIn(args[0], isTicket);
    counters.paneLayoutRowsSerialized += rowsIn(args[0], isPaneLayout);
    return stringify.apply(JSON, args);
  } as typeof JSON.stringify;
  try {
    const result = await run();
    return { result, counters };
  } finally {
    JSON.parse = parse;
    JSON.stringify = stringify;
  }
}

function paneRoot(environmentId: string, active: number): Json {
  return {
    kind: "leaf",
    id: "default",
    tabs: Array.from({ length: TABS_PER_LAYOUT }, (_, index) => ({
      id: `tab-${index}`,
      type: index % 2 === 0 ? "claude-native" : "terminal",
      title: `Tab ${index} of ${environmentId}`,
    })),
    activeTabId: `tab-${active}`,
  };
}

async function seedBoard(modules: Modules, storage: StorageLike, dataDir: string) {
  const description = "Fixture ticket body. ".repeat(Math.ceil(DESCRIPTION_BYTES / 21));
  const template = await storage.kanban.addKanbanTask(
    "project-board",
    "template",
    description.slice(0, DESCRIPTION_BYTES),
  );
  const stored = modules.readStoredValue(dataDir, "kanban.json") as Json[];
  const row = stored.find((candidate) => candidate.id === template.id)!;
  const tickets = Array.from({ length: TICKETS }, (_, index) => {
    const onBoard = index < BOARD_TICKETS;
    return {
      ...structuredClone(row),
      id: `ticket-${String(index).padStart(4, "0")}`,
      projectId: onBoard ? "project-board" : `project-${index % OTHER_PROJECTS}`,
      title: `Ticket ${index}`,
      order: index,
    };
  });
  modules.seedStore(dataDir, "kanban.json", tickets);
  return { target: "ticket-0100" };
}

async function seedPaneLayouts(modules: Modules, storage: StorageLike, dataDir: string) {
  const environment = modules.createEnvironment("project-board", { environmentType: "local" });
  await storage.addEnvironment(environment);
  const environmentId = environment.id as string;
  const layouts: Record<string, Json> = {};
  for (let index = 0; index < PANE_LAYOUTS; index += 1) {
    const id = index === 0 ? environmentId : `environment-${index}`;
    layouts[id] = {
      version: modules.paneLayoutVersion,
      environmentId: id,
      containerId: null,
      activePaneId: "default",
      root: paneRoot(id, 0),
      updatedAt: "2026-12-06T00:00:00.000Z",
      revision: 1,
    };
  }
  modules.seedStore(dataDir, "pane-layouts.json", layouts);
  return { environmentId };
}

export async function rowStoreWritesWorkload(
  context: WorkloadContext,
): Promise<WorkloadDefinition> {
  const pauseCheckpoints = await loadCheckpointPause(context);
  const service = await context.load<Pick<Modules, "StorageService" | "createEnvironment">>(
    "apps/backend/src/core/storage/service.ts",
  );
  const support = await context.load<Pick<Modules, "seedStore" | "readStoredValue">>(
    "apps/backend/src/core/storage/test-support.ts",
  );
  const paneLayout = await context.load<{ PANE_LAYOUT_VERSION: number }>(
    "packages/protocol/src/pane-layout.ts",
  );
  const modules: Modules = {
    StorageService: service.StorageService,
    createEnvironment: service.createEnvironment,
    seedStore: support.seedStore,
    readStoredValue: support.readStoredValue,
    paneLayoutVersion: paneLayout.PANE_LAYOUT_VERSION,
  };

  const kanbanCase = (
    id: string,
    description: string,
    operation: (kanban: KanbanArea, target: string) => Promise<unknown>,
  ): CaseDefinition => ({
    id,
    description,
    repetitions: 3,
    run: () =>
      withTempDir(
        "orkestrator-efficiency-rows-",
        async (dataDir, opened) => {
          const storage = opened(new modules.StorageService(dataDir));
          await storage.init();
          const { target } = await seedBoard(modules, storage, dataDir);
          const started = performance.now();
          const { counters } = await countRowCodecs(() => operation(storage.kanban, target));
          const measuredMs = performance.now() - started;
          return {
            counters: {
              ticketRowsParsed: counters.ticketRowsParsed,
              ticketRowsSerialized: counters.ticketRowsSerialized,
            },
            measuredMs,
          };
        },
        pauseCheckpoints,
      ),
  });

  return {
    id: "p-row-store-writes",
    title: "Row-level store writes: one Kanban ticket and one pane layout",
    findings: ["S-2", "S-4"],
    fixture: {
      tickets: TICKETS,
      boardTickets: BOARD_TICKETS,
      ticketDescriptionBytes: DESCRIPTION_BYTES,
      paneLayouts: PANE_LAYOUTS,
      tabsPerLayout: TABS_PER_LAYOUT,
    },
    method:
      "Real StorageService on a temp data dir, its Kanban store seeded at the size storage.md records (871 tickets of about 7.5 KB, 761 on one board) and its pane-layout store with 200 layouts of 8 tabs. Counters are rows of each kind seen by JSON.parse (results, one level down) and JSON.stringify (inputs, one level down) during the measured call only; cold connection, first repetition.",
    cases: [
      kanbanCase("kanban-get", "Read one ticket by id", (kanban, target) =>
        kanban.getKanbanTask(target),
      ),
      kanbanCase("kanban-edit", "Rename one ticket (no column change)", (kanban, target) =>
        kanban.updateKanbanTask(target, { title: "Renamed" }),
      ),
      kanbanCase("kanban-move", "Move one ticket to another column", (kanban, target) =>
        kanban.updateKanbanTask(target, { status: "review" }),
      ),
      kanbanCase("kanban-create", "Create one ticket on the large board", (kanban) =>
        kanban.addKanbanTask("project-board", "New ticket", "Body"),
      ),
      {
        id: "pane-layout-select",
        description: "Change one environment's selected tab (savePaneLayout)",
        repetitions: 3,
        run: () =>
          withTempDir(
            "orkestrator-efficiency-rows-",
            async (dataDir, opened) => {
              const storage = opened(new modules.StorageService(dataDir));
              await storage.init();
              const { environmentId } = await seedPaneLayouts(modules, storage, dataDir);
              const started = performance.now();
              const { counters } = await countRowCodecs(() =>
                storage.savePaneLayout(
                  environmentId,
                  {
                    version: modules.paneLayoutVersion,
                    containerId: null,
                    activePaneId: "default",
                    root: paneRoot(environmentId, 3),
                  },
                  1,
                ),
              );
              const measuredMs = performance.now() - started;
              return {
                counters: {
                  paneLayoutRowsParsed: counters.paneLayoutRowsParsed,
                  paneLayoutRowsSerialized: counters.paneLayoutRowsSerialized,
                },
                measuredMs,
              };
            },
            pauseCheckpoints,
          ),
      },
    ],
  };
}
