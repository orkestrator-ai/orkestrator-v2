/**
 * Recreations of the Orkestrator desktop app for the landing page. They copy
 * the real window's layout, spacing and colours (sidebar, toolbar, tab strip,
 * transcript, pipeline graph, Kanban board) with made-up demo content, so the
 * page shows what the app looks like without shipping screenshots of anyone's
 * projects. Everything inside is decorative: each window is one labelled
 * figure, and its controls are spans, not buttons.
 */
import type { ComponentType, ReactNode, SVGProps } from "react";
import {
  ArrowUp,
  ArrowUpDown,
  Box,
  Bug,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Code,
  Columns3,
  Copy,
  Eye,
  FileText,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Globe,
  Hammer,
  House,
  ListChecks,
  Loader2,
  Mail,
  MessagesSquare,
  Network,
  Package,
  PanelLeft,
  Paintbrush,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ScanEye,
  Search,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  Workflow,
} from "lucide-react";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/* ------------------------------------------------------------------ */
/* Window chrome                                                       */
/* ------------------------------------------------------------------ */

interface SidebarEnvironment {
  name: string;
  status: "working" | "idle" | "waiting" | "done";
  kind?: "pipeline" | "container";
  diff?: [number, number];
}

const ENVIRONMENTS: SidebarEnvironment[] = [
  { name: "rate-limit-gateway", status: "working", kind: "pipeline", diff: [142, 18] },
  { name: "fix-flaky-upload", status: "done", kind: "pipeline", diff: [12, 3] },
  { name: "onboarding-copy", status: "waiting", diff: [38, 21] },
  { name: "dark-mode-tokens", status: "working", kind: "container", diff: [204, 96] },
  { name: "spike-sqlite-wal", status: "idle" },
];

function Sidebar({ active }: { active?: string }) {
  return (
    <aside className="app-sidebar">
      <div className="app-sidebar__head">
        <b>Projects</b>
        <span className="app-icons">
          <ArrowUpDown />
          <RefreshCw />
          <Plus />
        </span>
      </div>
      <div className="app-search">
        <Search />
        <span>Search projects, environments…</span>
        <kbd>⌘K</kbd>
      </div>
      <div className="app-project">
        <span>
          acme-web <i className="app-count">5</i>
        </span>
        <ChevronDown />
      </div>
      <ul className="app-envs">
        {ENVIRONMENTS.map((env) => (
          <li key={env.name} data-active={env.name === active || undefined}>
            <span className={`app-dot app-dot--${env.status}`} />
            <span className="app-envs__name">{env.name}</span>
            {env.kind === "pipeline" && <Workflow className="app-envs__kind" />}
            {env.kind === "container" && <Box className="app-envs__kind" />}
            {env.diff && (
              <span className="app-diff">
                <i>+{env.diff[0]}</i> <s>-{env.diff[1]}</s>
              </span>
            )}
          </li>
        ))}
      </ul>
      <div className="app-project app-project--collapsed">
        <span>
          billing-service <i className="app-count">2</i>
        </span>
        <ChevronRight />
      </div>
      <div className="app-project app-project--collapsed">
        <span>
          mobile-app <i className="app-count">1</i>
        </span>
        <ChevronRight />
      </div>
      <div className="app-sidebar__foot">
        <SlidersHorizontal />
        <FolderGit2 />
        <Package />
        <Bug className="app-sidebar__bug" />
      </div>
    </aside>
  );
}

const TOOLBAR_GROUPS: Icon[][] = [
  [PanelLeft],
  [Plus, SquareTerminal, Shield, Paintbrush, Globe, Eye, Play],
  [Code, Copy],
];

function Toolbar() {
  return (
    <div className="app-toolbar">
      {TOOLBAR_GROUPS.map((group, index) => (
        <span key={index} className="app-icons app-toolbar__group">
          {group.map((ToolIcon, iconIndex) => (
            <ToolIcon key={iconIndex} />
          ))}
        </span>
      ))}
      <span className="app-pr">
        <GitPullRequest />
        PR
      </span>
      <span className="app-icons">
        <Trash2 />
      </span>
    </div>
  );
}

interface TabSpec {
  label: string;
  icon: Icon;
  tone?: "claude" | "codex" | "build" | "review" | "terminal";
}

function TabStrip({ tabs }: { tabs: TabSpec[] }) {
  return (
    <div className="app-tabs">
      {tabs.map(({ label, icon: TabIcon, tone }, index) => (
        <span key={label} className="app-tab" data-active={index === 0 || undefined}>
          <TabIcon className={tone ? `app-tone--${tone}` : undefined} />
          {label}
        </span>
      ))}
    </div>
  );
}

const PROJECT_TABS: Array<{ label: string; icon: Icon }> = [
  { label: "Home", icon: House },
  { label: "Coordinator", icon: MessagesSquare },
  { label: "Automations", icon: CalendarClock },
  { label: "Kanban", icon: Columns3 },
  { label: "Linear", icon: ListChecks },
  { label: "Notes", icon: FileText },
  { label: "Pull requests", icon: GitPullRequest },
];

function ProjectTabs({ active }: { active: string }) {
  return (
    <div className="app-project-tabs">
      {PROJECT_TABS.map(({ label, icon: TabIcon }) => (
        <span key={label} data-active={label === active || undefined}>
          <TabIcon />
          {label}
        </span>
      ))}
    </div>
  );
}

function AppWindow({
  label,
  title,
  active,
  children,
  className,
}: {
  label: string;
  title: string;
  active?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <figure className={`app-window ${className ?? ""}`} aria-label={label}>
      <div className="app-titlebar" aria-hidden="true">
        <span className="app-lights">
          <i />
          <i />
          <i />
        </span>
        <span>{title}</span>
      </div>
      <div className="app-body" aria-hidden="true">
        <Sidebar active={active} />
        <div className="app-main">{children}</div>
      </div>
    </figure>
  );
}

/* ------------------------------------------------------------------ */
/* Agent chat                                                          */
/* ------------------------------------------------------------------ */

function ToolRow({
  icon: RowIcon,
  verb,
  target,
  meta,
  ok,
}: {
  icon: Icon;
  verb: string;
  target: string;
  meta?: ReactNode;
  ok?: boolean;
}) {
  return (
    <li>
      <RowIcon />
      <b>{verb}</b>
      <code>{target}</code>
      {meta && <span className="app-tool__meta">{meta}</span>}
      {ok && <CircleCheck className="app-tool__ok" />}
    </li>
  );
}

export function ChatScreen() {
  return (
    <AppWindow
      label="The Orkestrator app: a Claude Code session working in its own environment, next to four others"
      title="Orkestrator AI — acme-web"
      active="rate-limit-gateway"
      className="app-window--hero"
    >
      <Toolbar />
      <TabStrip
        tabs={[
          { label: "Claude 1 · Rate limit the gateway", icon: Sparkles, tone: "claude" },
          { label: "Codex 2 · Review", icon: Code, tone: "codex" },
          { label: "Terminal 3", icon: SquareTerminal },
        ]}
      />
      <div className="app-threadbar">
        <span>
          <GitMerge /> Thread changes <i className="app-plus">+142</i>{" "}
          <s className="app-minus">-18</s>
        </span>
        <code>
          <Box /> container · restricted network · <GitBranch /> rate-limit-gateway
        </code>
      </div>
      <div className="app-transcript">
        <p className="app-bubble">
          Add per-token rate limiting to the gateway: 60 requests a minute with a burst of 10.
          Return 429 with a Retry-After header, and cover it with tests.
        </p>
        <div className="app-reply">
          <p>
            I’ll put a token bucket in front of the auth middleware, keyed by the hashed token so
            nothing secret ends up in memory.
          </p>
          <ul className="app-tool">
            <ToolRow icon={FileText} verb="Read" target="src/gateway/auth.ts" />
            <ToolRow
              icon={Pencil}
              verb="Write"
              target="src/gateway/rate-limit.ts"
              meta={<i className="app-plus">+96</i>}
            />
            <ToolRow
              icon={Pencil}
              verb="Edit"
              target="src/gateway/server.ts"
              meta={
                <>
                  <i className="app-plus">+8</i> <s className="app-minus">-2</s>
                </>
              }
            />
            <ToolRow
              icon={SquareTerminal}
              verb="Bash"
              target="bun test src/gateway"
              meta="41 passed"
              ok
            />
          </ul>
          <p>
            Done. Requests over the limit now get <code>429</code> with <code>Retry-After</code>,
            and the bucket refills continuously rather than once a minute. Six new tests cover
            bursts, refill and separate tokens.
          </p>
          <small>claude-opus-5-5 · 10:42 AM · responded in 2m 14s</small>
        </div>
      </div>
      <div className="app-composer">
        <span className="app-composer__input">Message Claude</span>
        <span className="app-composer__chips">
          <span className="app-chip">
            <Plus />
          </span>
          <span className="app-chip">
            <Sparkles className="app-tone--claude" /> Opus <i>· High</i>
          </span>
          <span className="app-chip">
            <ShieldCheck className="app-tone--ok" /> Ask
          </span>
          <span className="app-send">
            <ArrowUp />
          </span>
        </span>
      </div>
    </AppWindow>
  );
}

/* ------------------------------------------------------------------ */
/* Graph canvas shared by the pipeline and Multi Review screens        */
/* ------------------------------------------------------------------ */

type NodeState = "done" | "running" | "queued" | "selected";

interface GraphNode {
  title: string;
  meta: string;
  state: NodeState;
  icon: Icon;
  note?: string;
}

interface GraphColumn {
  label: string;
  nodes: GraphNode[];
}

function NodeCard({ node }: { node: GraphNode }) {
  const NodeIcon = node.state === "running" ? Loader2 : node.icon;
  return (
    <span className="app-node" data-state={node.state}>
      <b>
        <NodeIcon className={node.state === "running" ? "landing-spin" : undefined} />
        {node.title}
      </b>
      <small>
        <span>{node.meta}</span>
        {node.note && <em>{node.note}</em>}
      </small>
    </span>
  );
}

function GraphCanvas({ columns, wide }: { columns: GraphColumn[]; wide?: boolean }) {
  return (
    <div className={wide ? "app-canvas app-canvas--wide" : "app-canvas"} tabIndex={-1}>
      <div className="app-canvas__track">
        {columns.map((column, index) => {
          const previous = columns[index - 1];
          return (
            <div key={column.label} className="app-canvas__step">
              <span className="app-canvas__label">{column.label}</span>
              {previous && <Edges from={previous.nodes.length} to={column.nodes.length} />}
              <span className="app-canvas__nodes">
                {column.nodes.map((node) => (
                  <NodeCard key={node.title} node={node} />
                ))}
              </span>
            </div>
          );
        })}
      </div>
      <span className="app-zoom">
        <i>−</i> 100% <i>+</i>
      </span>
    </div>
  );
}

/** Curved connectors between two columns of `from` and `to` nodes. */
function Edges({ from, to }: { from: number; to: number }) {
  const rows = (count: number) =>
    Array.from({ length: count }, (_, index) => ((index + 0.5) / count) * 100);
  const starts = rows(from);
  const ends = rows(to);
  const pairs =
    from === to
      ? starts.map((y, index) => [y, ends[index]!] as const)
      : from === 1
        ? ends.map((y) => [starts[0]!, y] as const)
        : starts.map((y) => [y, ends[0]!] as const);
  return (
    <svg className="app-edges" viewBox="0 0 100 100" preserveAspectRatio="none">
      {pairs.map(([y1, y2]) => (
        <path
          key={`${y1}-${y2}`}
          d={`M0 ${y1} C50 ${y1} 50 ${y2} 100 ${y2}`}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/* Build pipeline                                                      */
/* ------------------------------------------------------------------ */

const PIPELINE_COLUMNS: GraphColumn[] = [
  {
    label: "Build",
    nodes: [{ title: "Build", meta: "claude · opus", state: "done", icon: Hammer }],
  },
  {
    label: "Validate",
    nodes: [{ title: "Validate", meta: "6 checks", state: "done", icon: ListChecks }],
  },
  {
    label: "Review · 3",
    nodes: [
      { title: "Claude Code", meta: "2 findings", state: "done", icon: ScanEye },
      { title: "Codex", meta: "1 finding", state: "done", icon: ScanEye },
      { title: "OpenCode", meta: "1 finding", state: "done", icon: ScanEye },
    ],
  },
  {
    label: "Address",
    nodes: [{ title: "Address", meta: "3 fixed", state: "done", icon: Pencil }],
  },
  {
    label: "Verify",
    nodes: [{ title: "Verify", meta: "re-running checks", state: "running", icon: ShieldCheck }],
  },
  {
    label: "Pull request",
    nodes: [{ title: "Pull request", meta: "ahead", state: "queued", icon: GitPullRequest }],
  },
];

const VALIDATION: Array<[string, string]> = [
  ["format", "0.8s"],
  ["lint", "6.1s"],
  ["typecheck", "21s"],
  ["unit tests · 1,284 passed", "1m 52s"],
  ["browser tests · 46 passed", "3m 08s"],
];

export function PipelineScreen() {
  return (
    <AppWindow
      label="A build pipeline in the Orkestrator app: build, validate, three reviewers, fixes and verification, ending in a pull request"
      title="Orkestrator AI — acme-web"
      active="rate-limit-gateway"
    >
      <Toolbar />
      <TabStrip
        tabs={[
          { label: "Build: Rate limit the gateway", icon: Hammer, tone: "build" },
          { label: "Terminal 2", icon: SquareTerminal },
        ]}
      />
      <div className="app-runhead">
        <span>
          <b>Rate limit the gateway</b>
          <small>
            <Loader2 className="landing-spin app-tone--run" /> Running · Claude · 6 of 8 steps · 18m
            32s
          </small>
        </span>
        <span className="app-icons app-runhead__actions">
          <Play />
          <Square />
          <FileText />
        </span>
      </div>
      <GraphCanvas columns={PIPELINE_COLUMNS} />
      <div className="app-detail">
        <div className="app-detail__head">
          <CircleCheck className="app-tone--ok" />
          <b>Validate</b>
          <span className="app-badge app-badge--ok">Passed</span>
          <span className="app-detail__actions">
            <span className="app-button">Open session</span>
            <span className="app-button">Restart</span>
          </span>
        </div>
        <ul className="app-checks">
          {VALIDATION.map(([name, time]) => (
            <li key={name}>
              <CircleCheck />
              <code>{name}</code>
              <small>{time}</small>
            </li>
          ))}
        </ul>
      </div>
    </AppWindow>
  );
}

/* ------------------------------------------------------------------ */
/* Multi Review                                                        */
/* ------------------------------------------------------------------ */

const REVIEW_COLUMNS: GraphColumn[] = [
  {
    label: "Prepare",
    nodes: [
      { title: "Review package", meta: "HEAD a5d338c · sealed", state: "done", icon: Package },
    ],
  },
  {
    label: "Review · 3",
    nodes: [
      {
        title: "Reviewer 1 · claude",
        meta: "opus · high",
        note: "3",
        state: "done",
        icon: ScanEye,
      },
      {
        title: "Reviewer 2 · codex",
        meta: "gpt-6.1 · high",
        note: "2",
        state: "done",
        icon: ScanEye,
      },
      { title: "Reviewer 3 · pi", meta: "default", note: "1", state: "done", icon: ScanEye },
    ],
  },
  {
    label: "Consolidate",
    nodes: [{ title: "Consolidation", meta: "6 → 3 unique", state: "selected", icon: Network }],
  },
  {
    label: "Address findings",
    nodes: [{ title: "Address findings", meta: "claude · opus", state: "running", icon: Pencil }],
  },
];

const REVIEW_FINDINGS: Array<{
  priority: "P0" | "P1" | "P2";
  title: string;
  at: string;
  by: string;
}> = [
  { priority: "P0", title: "Token compared with ===", at: "gateway/auth.ts:88", by: "3 of 3" },
  {
    priority: "P1",
    title: "Retry loop has no upper bound",
    at: "bridge/client.ts:141",
    by: "2 of 3",
  },
  { priority: "P2", title: "Stale comment after rename", at: "connect.tsx:12", by: "1 of 3" },
];

export function ReviewScreen() {
  return (
    <AppWindow
      label="A Multi Review run in the Orkestrator app: one sealed package, three reviewers, consolidated findings"
      title="Orkestrator AI — acme-web"
      active="fix-flaky-upload"
    >
      <Toolbar />
      <TabStrip tabs={[{ label: "Multi Review 1", icon: ScanEye, tone: "review" }]} />
      <div className="app-runhead">
        <span className="app-runhead__title">
          <span className="app-runhead__icon">
            <ScanEye />
          </span>
          <span>
            <b>Multi Review</b>
            <small>Addressing findings · 3 reviewers · 6m 12s</small>
          </span>
        </span>
      </div>
      <GraphCanvas columns={REVIEW_COLUMNS} wide />
      <div className="app-detail">
        <div className="app-detail__head">
          <Network className="app-tone--review" />
          <b>Consolidation</b>
          <span className="app-badge app-badge--ok">Done</span>
          <span className="app-detail__actions">
            <span className="app-prio app-prio--p0">P0 1</span>
            <span className="app-prio app-prio--p1">P1 1</span>
            <span className="app-prio app-prio--p2">P2 1</span>
          </span>
        </div>
        <ul className="app-findings">
          {REVIEW_FINDINGS.map((finding) => (
            <li key={finding.title}>
              <span className={`app-prio app-prio--${finding.priority.toLowerCase()}`}>
                {finding.priority}
              </span>
              <b>{finding.title}</b>
              <code>{finding.at}</code>
              <small>raised by {finding.by}</small>
            </li>
          ))}
        </ul>
      </div>
    </AppWindow>
  );
}

/* ------------------------------------------------------------------ */
/* Kanban                                                              */
/* ------------------------------------------------------------------ */

interface KanbanCard {
  title: string;
  body: string;
  footer: string;
  build?: { label: string; state: "running" | "done" };
  label?: string;
}

const KANBAN: Array<{ name: string; tone: string; cards: KanbanCard[] }> = [
  {
    name: "Backlog",
    tone: "muted",
    cards: [
      {
        title: "Keyboard navigation for the activity feed",
        body: "Move between entries with the arrow keys.",
        footer: "Updated 3h ago",
        label: "accessibility",
      },
      {
        title: "Keep filters on reload",
        body: "Restore the activity filters when the project opens again.",
        footer: "Updated yesterday",
      },
    ],
  },
  {
    name: "In Progress",
    tone: "blue",
    cards: [
      {
        title: "Rate limit the gateway",
        body: "60 requests a minute per token, burst of 10.",
        footer: "Created by coordinator",
        build: { label: "Verify · 6 of 8", state: "running" },
      },
      {
        title: "Dark mode tokens",
        body: "Move hard-coded colours onto theme tokens.",
        footer: "Updated 12m ago",
        build: { label: "Build · 2 of 8", state: "running" },
      },
    ],
  },
  {
    name: "Review",
    tone: "amber",
    cards: [
      {
        title: "Fix the flaky upload test",
        body: "The test raced the temp-dir cleanup.",
        footer: "PR #412 open",
        build: { label: "Verified · PR opened", state: "done" },
      },
    ],
  },
  {
    name: "Done",
    tone: "green",
    cards: [
      {
        title: "Onboarding copy pass",
        body: "Shorter steps, clearer first run.",
        footer: "Merged · #409",
      },
    ],
  },
];

export function KanbanScreen() {
  return (
    <AppWindow
      label="The project Kanban board in the Orkestrator app, with tickets that start build pipelines"
      title="Orkestrator AI — acme-web"
    >
      <Toolbar />
      <ProjectTabs active="Kanban" />
      <div className="app-board" tabIndex={-1}>
        {KANBAN.map((column) => (
          <div key={column.name} className="app-board__column">
            <div className="app-board__head">
              <span className={`app-dot app-dot--${column.tone}`} />
              <b>{column.name}</b>
              <small>{column.cards.length}</small>
              <Plus />
            </div>
            {column.cards.map((card) => (
              <div key={card.title} className="app-card">
                <b>{card.title}</b>
                <p>{card.body}</p>
                {card.label && <span className="app-card__label">{card.label}</span>}
                {card.build && (
                  <span className="app-card__build" data-state={card.build.state}>
                    {card.build.state === "running" ? (
                      <Loader2 className="landing-spin" />
                    ) : (
                      <CircleCheck />
                    )}
                    {card.build.label}
                  </span>
                )}
                <small>{card.footer}</small>
              </div>
            ))}
          </div>
        ))}
      </div>
    </AppWindow>
  );
}

/* ------------------------------------------------------------------ */
/* Coordinator                                                         */
/* ------------------------------------------------------------------ */

const LAUNCHES: Array<{ name: string; kind: string; agent: string }> = [
  { name: "rate-limit-gateway", kind: "pipeline", agent: "Claude Code" },
  { name: "fix-flaky-upload", kind: "pipeline", agent: "Codex" },
  { name: "onboarding-copy", kind: "prompt", agent: "Pi" },
];

export function CoordinatorScreen() {
  return (
    <AppWindow
      label="The project coordinator in the Orkestrator app, delegating three tasks to worker environments and reading their mail"
      title="Orkestrator AI — acme-web"
    >
      <Toolbar />
      <ProjectTabs active="Coordinator" />
      <div className="app-transcript app-transcript--coordinator">
        <p className="app-bubble">
          Three things this sprint: the gateway rate limit, the flaky upload test and the onboarding
          copy. Run them in parallel and tell me when PRs are up.
        </p>
        <div className="app-reply">
          <p>
            I’ve read the checkout and the tickets. Two are well specified, so they go to build
            pipelines; the copy pass needs back-and-forth, so it gets a prompt environment.
          </p>
          <ul className="app-tool">
            {LAUNCHES.map((launch) => (
              <ToolRow
                key={launch.name}
                icon={Workflow}
                verb="launch_environment"
                target={launch.name}
                meta={`${launch.kind} · ${launch.agent}`}
                ok
              />
            ))}
          </ul>
        </div>
        <div className="app-mail">
          <span className="app-mail__head">
            <Mail /> Mail from <b>fix-flaky-upload</b>
            <small>10:58 AM</small>
          </span>
          <p>
            The upload test raced the temp-dir cleanup. Fixed, reviewed by three agents and
            verified; PR #412 is open.
          </p>
        </div>
        <div className="app-reply">
          <p>
            <b>fix-flaky-upload</b> is done and PR #412 is waiting for you. The gateway pipeline is
            verifying its fixes; I’ll report back when it opens a PR.
          </p>
          <small>coordinator · read-only · 10:58 AM</small>
        </div>
      </div>
      <div className="app-composer">
        <span className="app-composer__input">Message the coordinator</span>
        <span className="app-composer__chips">
          <span className="app-chip">
            <Sparkles className="app-tone--claude" /> Opus <i>· High</i>
          </span>
          <span className="app-send">
            <ArrowUp />
          </span>
        </span>
      </div>
    </AppWindow>
  );
}
