import { KanbanBoard } from "@/components/kanban/KanbanBoard";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { FeaturePlan, KanbanTask } from "@/lib/backend";
import { kanbanStore } from "@/stores/kanbanStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";

const projectId = "ticket-examples";
const createdAt = "2026-12-01T12:00:00Z";
const examples: [KanbanTask["status"], string, string][] = [
  [
    "backlog",
    "Save a custom dashboard layout for every workspace and restore it across devices",
    "Keep the last arrangement of panels when switching projects.",
  ],
  ["in-progress", "Pin favourite reports", "Show pinned reports first in the sidebar."],
  ["review", "Share a read-only view", "Let teammates review a dashboard without editing it."],
  ["done", "Remember the date range", "Restore the last selected range on return."],
];
const tasks: KanbanTask[] = examples.map(([status, title, summary], order) => ({
  projectId,
  id: String(order),
  priority: ([undefined, "very-high", "high", "low"] as const)[order],
  // The second is a leaf's ticket its command node has not numbered.
  ticketNumber: order === 1 ? "temp-kxqmbz" : `ork-${1245 + order}`,
  order,
  status,
  title,
  sections: { summary },
  description: summary,
  kind: "feature",
  acceptanceCriteria: "",
  comments: [],
  images: [],
  createdAt,
}));
// Each story is built through its own Kanban ticket, recorded as its
// `ticketId` when the plan's stories are converted to tickets.
const stories = tasks.map((task) => ({
  id: "story-" + task.id,
  ticketId: task.id,
  title: task.title,
  description: task.description,
  acceptanceCriteria: ["The saved view survives a reload."],
  messages: [],
  createdAt,
  updatedAt: createdAt,
}));
const feature: FeaturePlan = {
  projectId,
  id: "dashboard",
  order: 0,
  title: "Personal dashboards",
  status: "stories",
  summary: "Let each team member organise reports around their daily work.",
  stories,
  messages: [],
  createdAt,
  updatedAt: createdAt,
};

export function installTicketViewsFixture() {
  const params = new URLSearchParams(location.search);
  const board = params.get("view") === "kanban";
  appCommandStore(uiStore).setState({ projectBoardTab: board ? "kanban" : "features" });

  const features: FeaturePlan[] = [
    feature,
    {
      ...feature,
      id: "exports",
      order: 1,
      title: "Export history",
      status: "collecting",
      stories: [],
    },
  ];
  if (params.has("drafts")) {
    features[0] = {
      ...feature,
      stories: stories.map(({ ticketId: _ticketId, ...story }) => story),
    };
  }
  if (params.has("long")) {
    features[0] = { ...feature, title: "Personal dashboards " + "internationalisation".repeat(8) };
  }
  window.orkestrator = {
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      // Reflect board moves and priority changes on the returned ticket.
      if (command === "update_kanban_task") {
        const task = tasks.find((candidate) => candidate.id === args.taskId);
        return (
          task && {
            ...task,
            priority: args.priority ?? task.priority,
            status: (args.status as KanbanTask["status"]) ?? task.status,
          }
        );
      }
      if (command === "list_feature_agents") return [{ agent: "codex", tier: "enforced" }];
      const plans = command === "get_feature_plans";
      if (!plans && command !== "get_kanban_tasks") return null;
      // Features reads plans and the board apart: fail only the board read.
      if (!plans && new URLSearchParams(location.search).has("board-error")) {
        throw new Error("Fixture board unavailable");
      }
      if (board !== plans) {
        const state = new URLSearchParams(location.search).get("state");
        if (state === "loading") return new Promise(() => {});
        if (state === "error") {
          throw new Error("Fixture unavailable");
        }
        if (state === "empty") return [];
      }
      return plans ? features : tasks;
    },
    listen: () => () => undefined,
  } as unknown as Window["orkestrator"];
}

export function TicketViewsFixture() {
  return (
    <TooltipProvider>
      <div className="h-screen bg-background text-foreground">
        <KanbanBoard projectId={projectId} />
        {new URLSearchParams(location.search).has("updates") && (
          <button
            type="button"
            className="fixed right-2 bottom-2"
            onClick={() => {
              appCommandStore(kanbanStore).setState(({ tasks }) => ({
                tasks: tasks.map((task) =>
                  task.id === "0" ? { ...task, status: "in-progress" } : task,
                ),
                buildStarts: new Map([["0", { status: "starting", startedAt: createdAt }]]),
              }));
            }}
          >
            Simulate build start
          </button>
        )}
      </div>
    </TooltipProvider>
  );
}
