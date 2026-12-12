import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type SVGProps,
} from "react";
import {
  ArrowRight,
  Ban,
  Bot,
  CalendarClock,
  Check,
  CircleCheck,
  Command,
  Container,
  Copy,
  Download,
  Eye,
  FileCheck,
  Fingerprint,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  KeyRound,
  Layers,
  LogIn,
  Mail,
  MonitorSmartphone,
  Network,
  Palette,
  ScanEye,
  Server,
  ShieldCheck,
  SquareKanban,
  SquareTerminal,
  Workflow,
} from "lucide-react";
// 176 px: twice the largest size the logo is shown at (network-bytes 2025).
import orkLogo from "./assets/ork-logo-176.webp";
import {
  ChatScreen,
  CoordinatorScreen,
  KanbanScreen,
  PipelineScreen,
  ReviewScreen,
} from "./AppScreens";
import {
  ALL_RELEASES_URL,
  LATEST_RELEASE_URL,
  detectDownloadPlatform,
  loadLatestDesktopDownloads,
  type PublishedDownload,
} from "./downloads";
import { CONNECT_PATH, RELEASES_PATH } from "./routes";
import { SiteFooter, SiteHeader } from "./SiteChrome";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

const INSTALL_COMMAND =
  "curl -fsSL https://orkestrator.dev/install.sh | bash -s -- --tailscale-serve --allowed-origins https://orkestrator.dev,https://www.orkestrator.dev";

const CLI_COMMAND = "bunx orkestrator --help";

const AGENTS = ["Claude Code", "Codex", "OpenCode", "Cursor Agent", "Grok Build", "Pi"];

const HOW_IT_WORKS: Array<{ icon: Icon; title: string; body: string }> = [
  {
    icon: FolderGit2,
    title: "Add a repository",
    body: "Point Orkestrator at a Git repository. Agents work on their own branches in separate checkouts, so your working copy stays as you left it.",
  },
  {
    icon: Layers,
    title: "Give each task an environment",
    body: "Every task gets its own Docker container or local Git worktree, with a dedicated branch, terminals and agent sessions. Run several side by side.",
  },
  {
    icon: Bot,
    title: "Work with any agent",
    body: "Chat with Claude Code, Codex, OpenCode, Cursor Agent, Grok Build or Pi in one native interface, or run an agent’s own CLI in a terminal tab. Watch the diff grow and answer approvals as they come.",
  },
  {
    icon: GitPullRequest,
    title: "Ship through review",
    body: "When the work is ready, a pipeline validates it, sends it to independent reviewers, fixes what they find, verifies the fixes and opens the pull request.",
  },
];

type TourId = "pipeline" | "review" | "coordinator" | "kanban";

const LEGACY_TOUR_ANCHORS = new Map<string, TourId>([
  ["graphs", "pipeline"],
  ["multi-review", "review"],
]);

function legacyTourTab(): TourId | undefined {
  return LEGACY_TOUR_ANCHORS.get(window.location.hash.slice(1));
}

const TOUR: Array<{
  id: TourId;
  tab: string;
  icon: Icon;
  title: string;
  body: string;
  points: string[];
  Screen: ComponentType;
}> = [
  {
    id: "pipeline",
    tab: "Build pipelines",
    icon: Workflow,
    title: "From ticket to pull request, unattended.",
    body: "Hand a ticket to a build pipeline and it runs each stage as its own agent session. Every node in the graph is a real session you can open, restart or take over.",
    points: [
      "Build, validate, review, address findings, verify, then open the pull request.",
      "Validation evidence (format, lint, types, tests) is recorded and handed to the reviewers.",
      "Mix providers: build with one agent, review with two others.",
      "Merges the base branch and resolves conflicts before it opens the PR.",
    ],
    Screen: PipelineScreen,
  },
  {
    id: "review",
    tab: "Multi Review",
    icon: ScanEye,
    title: "Several reviewers, one list of findings.",
    body: "Send a change to several reviewers at once and get back a single prioritised list, each finding traced to the reviewers who raised it.",
    points: [
      "Prepare: commit the change, run the checks and seal the output into one package with SHA-256 digests.",
      "Fan out: every reviewer gets the same HEAD and the same test evidence.",
      "Consolidate: duplicates collapse into P0, P1 and P2 findings.",
      "Fix them by hand, hand them to an agent, or finish the work as a pipeline.",
    ],
    Screen: ReviewScreen,
  },
  {
    id: "coordinator",
    tab: "Coordinator",
    icon: Bot,
    title: "A lead agent that delegates.",
    body: "Each project has a coordinator: a conversation that reads your checkout, plans the work and launches worker environments for it. It can’t edit the checkout itself.",
    points: [
      "Launches build pipelines for settled work and prompt environments for exploratory work.",
      "Workers report back over durable agent mail, so nothing is lost when you look away.",
      "With Claude Code, Codex and Pi, read-only is enforced by a sandbox, not just asked for in a prompt.",
      "Reads GitHub issues, pull requests and Actions runs without launching a worker.",
    ],
    Screen: CoordinatorScreen,
  },
  {
    id: "kanban",
    tab: "Kanban",
    icon: SquareKanban,
    title: "Tickets that build themselves.",
    body: "Every project has a board. You and your agents create and update tickets, and a ticket’s Build button starts a pipeline that moves the card along.",
    points: [
      "Agents read, create and update tickets over MCP.",
      "Choose what a verified build does: commit only, push the branch, or open a pull request.",
      "Linear boards and GitHub issues sit next to the project’s own board.",
      "Schedule prompts and environment launches to run once or on a recurring timetable.",
    ],
    Screen: KanbanScreen,
  },
];

const SECURITY_FEATURES: Array<{ icon: Icon; title: string; body: string }> = [
  {
    icon: Ban,
    title: "Default-deny egress",
    body: "Restricted containers limit outbound traffic to approved destinations. If the firewall rules can’t be applied, the container doesn’t start.",
  },
  {
    icon: Fingerprint,
    title: "Unprivileged agents",
    body: "Container agents run as a non-root user. Root terminals use a separate identity.",
  },
  {
    icon: GitBranch,
    title: "One container per branch",
    body: "Container environments have their own workspace, terminals and Git branch. Current restricted containers also have their own Docker network.",
  },
  {
    icon: ShieldCheck,
    title: "Approvals fail safe",
    body: "A timeout, a disconnect or a malformed answer denies the request. Stopping a container never approves one.",
  },
  {
    icon: FileCheck,
    title: "Verified toolchain",
    body: "Every agent CLI is pinned to an exact version, and downloads are checked against their SHA-256 before use.",
  },
  {
    icon: Server,
    title: "Your hardware, your network",
    body: "Agents run on your machine. This site is static files; your browser talks straight to your own backend over your tailnet.",
  },
];

const EGRESS_LOG: Array<{ host: string; allowed: boolean }> = [
  { host: "github.com:443", allowed: true },
  { host: "api.anthropic.com:443", allowed: true },
  { host: "registry.npmjs.org:443", allowed: true },
  { host: "paste.example.net:443", allowed: false },
  { host: "203.0.113.7:22", allowed: false },
];

const MORE_FEATURES: Array<{ icon: Icon; title: string; body: string }> = [
  {
    icon: Mail,
    title: "Agent mail",
    body: "Durable mailboxes let agents message each other, with budgets and automatic retry.",
  },
  {
    icon: Eye,
    title: "Previews & annotations",
    body: "Open a running dev server privately and mark up the page for an agent to fix.",
  },
  {
    icon: Palette,
    title: "Design canvas",
    body: "An HTML/CSS canvas an agent designs on, with history, sync and safe export.",
  },
  {
    icon: SquareTerminal,
    title: "Real terminals",
    body: "Every environment has its own terminals, which keep running and keep their history when you switch away.",
  },
  {
    icon: KeyRound,
    title: "Approved credentials",
    body: "Trusted HTTP requests keep approved secret values out of agent-controlled execution. An approved command can read any credential passed to it.",
  },
  {
    icon: CalendarClock,
    title: "Scheduled jobs",
    body: "Send a prompt or launch an environment at a set time or on a cron schedule.",
  },
  {
    icon: Command,
    title: "Command palette",
    body: "Cmd/Ctrl-K to jump to any project, environment, setting or action.",
  },
  {
    icon: Network,
    title: "Several machines",
    body: "Open another machine’s workspace in your window; its work keeps running when you switch.",
  },
  {
    icon: MonitorSmartphone,
    title: "Anywhere",
    body: "The desktop app, this web client, the iOS app and the CLI all drive the same backend.",
  },
];

type DownloadCatalog = PublishedDownload[] | "unavailable" | null;

function useDownloadCatalog(): DownloadCatalog {
  const [catalog, setCatalog] = useState<DownloadCatalog>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    let active = true;
    void loadLatestDesktopDownloads(controller.signal)
      .then((downloads) => {
        if (active) setCatalog(downloads);
      })
      .catch(() => {
        if (active) setCatalog("unavailable");
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);
  return catalog;
}

function DownloadButton({ download }: { download: PublishedDownload | undefined }) {
  return (
    <a className="landing-button landing-button--primary" href={download?.href ?? "#download"}>
      <Download aria-hidden="true" />
      {download ? `Download for ${download.label}` : "Download Orkestrator"}
    </a>
  );
}

function LoginButton({ label }: { label: string }) {
  return (
    <a className="landing-button landing-button--secondary" href={CONNECT_PATH}>
      <LogIn aria-hidden="true" />
      {label}
    </a>
  );
}

function DownloadNote({ download }: { download: PublishedDownload | undefined }) {
  return (
    <p className="landing-download-note">
      {download ? (
        <>
          {download.requirement} · <a href="#download">Other downloads</a>
        </>
      ) : (
        <>
          For Apple Silicon Macs (macOS 13+) and Linux · <a href="#download">See all downloads</a>
        </>
      )}
    </p>
  );
}

function ContainerCard() {
  return (
    <figure
      className="landing-window container-card"
      aria-label="An isolated environment and its egress log"
    >
      <div className="container-card__head">
        <span className="container-card__icon">
          <Container aria-hidden="true" />
        </span>
        <span>
          <b>feature/gateway-auth</b>
          <small>container · user node (uid 1000) · own network</small>
        </span>
        <span className="status-pill status-pill--ok">restricted</span>
      </div>
      <ul className="egress-log" aria-label="Outbound connections">
        {EGRESS_LOG.map((entry) => (
          <li key={entry.host} data-allowed={entry.allowed}>
            {entry.allowed ? <CircleCheck aria-hidden="true" /> : <Ban aria-hidden="true" />}
            <code>{entry.host}</code>
            <span>{entry.allowed ? "allowed" : "blocked"}</span>
          </li>
        ))}
      </ul>
      <div className="approval-row">
        <ShieldCheck aria-hidden="true" />
        <span>
          <b>Approval needed</b>
          <small>No answer within the timeout means deny.</small>
        </span>
      </div>
    </figure>
  );
}

function ProductTour() {
  const [active, setActive] = useState<TourId>(() => legacyTourTab() ?? "pipeline");
  const tabs = useRef(new Map<TourId, HTMLButtonElement>());
  useEffect(() => {
    const selectFragment = () => {
      const tab = legacyTourTab();
      if (tab) setActive(tab);
    };
    window.addEventListener("hashchange", selectFragment);
    return () => window.removeEventListener("hashchange", selectFragment);
  }, []);

  // Arrow keys move between tabs, as the WAI-ARIA tabs pattern expects.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const index = TOUR.findIndex((item) => item.id === active);
    const next = TOUR[(index + step + TOUR.length) % TOUR.length]!;
    setActive(next.id);
    tabs.current.get(next.id)?.focus();
  };

  return (
    <div className="tour">
      <div className="tour-tabs" role="tablist" aria-label="Product tour" onKeyDown={onKeyDown}>
        {TOUR.map(({ id, tab, icon: TabIcon }) => (
          <button
            key={id}
            ref={(node) => {
              if (node) tabs.current.set(id, node);
              else tabs.current.delete(id);
            }}
            type="button"
            role="tab"
            id={`tour-tab-${id}`}
            aria-selected={id === active}
            aria-controls={`tour-panel-${id}`}
            tabIndex={id === active ? 0 : -1}
            onClick={() => setActive(id)}
          >
            <TabIcon aria-hidden="true" />
            {tab}
          </button>
        ))}
      </div>
      {TOUR.map(({ id, title, body, points, Screen }) => (
        <div
          key={id}
          className="tour-panel"
          role="tabpanel"
          id={`tour-panel-${id}`}
          aria-labelledby={`tour-tab-${id}`}
          hidden={id !== active}
          tabIndex={0}
        >
          {id === active && (
            <>
              <div className="tour-copy">
                <h3>{title}</h3>
                <p>{body}</p>
                <ul>
                  {points.map((point) => (
                    <li key={point}>
                      <Check aria-hidden="true" />
                      {point}
                    </li>
                  ))}
                </ul>
              </div>
              <Screen />
            </>
          )}
        </div>
      ))}
    </div>
  );
}

function CopyCommand({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timeout);
  }, [copied]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      // Clipboard access can be refused; the command stays selectable.
    }
  };
  return (
    <div className="install-command">
      <code>
        <span aria-hidden="true">$ </span>
        {command}
      </code>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? `${label} copied` : `Copy ${label.toLowerCase()}`}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </button>
    </div>
  );
}

function Downloads({
  catalog,
  recommended,
  missingMatch,
}: {
  catalog: DownloadCatalog;
  recommended: PublishedDownload | undefined;
  missingMatch: boolean;
}) {
  const downloads = Array.isArray(catalog) ? catalog : [];
  return (
    <section id="download" className="landing-section" aria-labelledby="download-title">
      <div className="landing-section__intro">
        <p className="landing-eyebrow">
          <Download aria-hidden="true" /> Download
        </p>
        <h2 id="download-title">Get the desktop app.</h2>
        <p className="landing-lead">
          The app includes the backend and installs pinned, hash-verified agent CLIs for you. Sign
          in to the agents you already use. Docker is only needed for container environments.
        </p>
      </div>
      {downloads.length > 0 && (
        <ul className="download-grid">
          {downloads.map((download) => (
            <li key={download.id} data-recommended={download === recommended || undefined}>
              <span className="download-grid__head">
                <b>{download.label}</b>
                <code>{download.format}</code>
              </span>
              <small>{download.requirement}</small>
              <small>{download.updates}</small>
              {download === recommended && (
                <span className="download-grid__badge">Matches your Linux architecture</span>
              )}
              <a
                className={`landing-button ${
                  download === recommended ? "landing-button--primary" : "landing-button--secondary"
                }`}
                href={download.href}
                aria-label={`Download for ${download.label}, ${download.requirement} (${download.format})`}
              >
                <Download aria-hidden="true" />
                Download
              </a>
            </li>
          ))}
        </ul>
      )}
      {catalog === null ? (
        <p className="download-footnote" role="status">
          Checking the latest Stable release…
        </p>
      ) : (
        (downloads.length === 0 || missingMatch) && (
          <p className="download-footnote" role="status">
            {catalog === "unavailable"
              ? "Could not check desktop downloads."
              : downloads.length === 0
                ? "The latest Stable release has no desktop installers listed."
                : "The latest Stable release has no AppImage for your Linux architecture."}{" "}
            <a href={LATEST_RELEASE_URL}>View the latest Stable release on GitHub</a>
          </p>
        )
      )}
      <p className="download-footnote">
        Windows is not supported. Looking for a Beta or an older build?{" "}
        <a href={ALL_RELEASES_URL} rel="noreferrer">
          All releases on GitHub
        </a>{" "}
        · <a href={RELEASES_PATH}>What’s new</a>
      </p>
      <div className="download-extras">
        <section aria-labelledby="headless-backend-title">
          <h3 id="headless-backend-title">
            <Server aria-hidden="true" /> Headless backend
          </h3>
          <p>
            For a server or a spare machine without the desktop app. Installs the backend as a
            service on macOS or Linux, then you log in from this site or the iOS app.
          </p>
          <CopyCommand command={INSTALL_COMMAND} label="Install command" />
        </section>
        <section aria-labelledby="command-line-title">
          <h3 id="command-line-title">
            <SquareTerminal aria-hidden="true" /> Command line
          </h3>
          <p>
            Script Orkestrator, or let another agent drive it: the <code>orkestrator</code> CLI
            manages projects, environments and agent sessions with JSON output.
          </p>
          <CopyCommand command={CLI_COMMAND} label="CLI command" />
        </section>
      </div>
    </section>
  );
}

export function LandingPage() {
  const [platform] = useState(() => detectDownloadPlatform(navigator));
  const catalog = useDownloadCatalog();
  const recommended = Array.isArray(catalog)
    ? catalog.find((download) => download.id === platform)
    : undefined;

  // On a direct load, the browser may resolve the fragment before React mounts.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    document.getElementById(id)?.scrollIntoView();
  }, []);

  return (
    <div className="landing">
      <SiteHeader current="landing" />

      <main>
        <section className="landing-hero" aria-labelledby="landing-title">
          <div className="landing-hero__copy">
            <p className="landing-eyebrow">Agentic development, contained</p>
            <h1 id="landing-title">
              Coding agents in parallel. <em>Every change through a review graph.</em>
            </h1>
            <p className="landing-lead">
              Orkestrator is a desktop app for running coding agents in parallel. Each task gets an
              Docker container or a separate local Git checkout. Pipelines build and validate the
              change, send it to independent reviewers and open the pull request.
            </p>
            <div className="landing-actions">
              <DownloadButton download={recommended} />
              <LoginButton label="Log in to your backend" />
            </div>
            <DownloadNote download={recommended} />
          </div>
          <ChatScreen />
          <div className="landing-agents" aria-label="Supported agents">
            <span>Works with</span>
            <ul>
              {AGENTS.map((agent) => (
                <li key={agent}>{agent}</li>
              ))}
            </ul>
          </div>
        </section>

        <section id="how-it-works" className="landing-section" aria-labelledby="how-title">
          <div className="landing-section__intro">
            <p className="landing-eyebrow">
              <Layers aria-hidden="true" /> What it does
            </p>
            <h2 id="how-title">One window for every agent, every branch, every review.</h2>
            <p className="landing-lead">
              Orkestrator keeps the work in a backend that runs on your machine. Switch to another
              environment or project and agent sessions, terminals, mail and pipelines carry on;
              come back and everything is where you left it.
            </p>
          </div>
          <ol className="how-steps">
            {HOW_IT_WORKS.map(({ icon: StepIcon, title, body }, index) => (
              <li key={title}>
                <span className="how-steps__head">
                  <span className="feature-icon">
                    <StepIcon aria-hidden="true" />
                  </span>
                  <span className="how-steps__index">{String(index + 1).padStart(2, "0")}</span>
                </span>
                <h3>{title}</h3>
                <p>{body}</p>
              </li>
            ))}
          </ol>
        </section>

        <section id="tour" className="landing-section" aria-labelledby="tour-title">
          {Array.from(LEGACY_TOUR_ANCHORS.keys(), (id) => (
            <span key={id} id={id} className="tour-anchor" aria-hidden="true" />
          ))}
          <div className="landing-section__intro">
            <p className="landing-eyebrow">
              <Workflow aria-hidden="true" /> Graph-based development
            </p>
            <h2 id="tour-title">Work moves through a graph, not a chat scroll.</h2>
            <p className="landing-lead">
              Hand off a task and Orkestrator runs it as connected agent sessions in the background.
              Every stage is a node you can open, inspect, restart or take over.
            </p>
          </div>
          <ProductTour />
        </section>

        <section id="security" className="landing-section" aria-labelledby="security-title">
          <div className="landing-split">
            <div>
              <p className="landing-eyebrow landing-eyebrow--green">
                <ShieldCheck aria-hidden="true" /> Security
              </p>
              <h2 id="security-title">Docker containers provide isolation.</h2>
              <p className="landing-lead">
                A Docker container gives agents a separate filesystem. They can access host files
                you mount into it, and restricted networking limits outbound destinations. Local
                worktrees are separate Git checkouts on the host, without the container firewall.
                Host sessions run without a vendor sandbox by default.
              </p>
            </div>
            <ContainerCard />
          </div>
          <ul className="feature-grid">
            {SECURITY_FEATURES.map(({ icon: FeatureIcon, title, body }) => (
              <li key={title}>
                <span className="feature-icon feature-icon--green">
                  <FeatureIcon aria-hidden="true" />
                </span>
                <h3>{title}</h3>
                <p>{body}</p>
              </li>
            ))}
          </ul>
        </section>

        <section className="landing-section" aria-labelledby="more-title">
          <div className="landing-section__intro">
            <p className="landing-eyebrow">And the rest of the workshop</p>
            <h2 id="more-title">Agents that can work together.</h2>
          </div>
          <ul className="feature-grid feature-grid--compact">
            {MORE_FEATURES.map(({ icon: FeatureIcon, title, body }) => (
              <li key={title}>
                <span className="feature-icon">
                  <FeatureIcon aria-hidden="true" />
                </span>
                <h3>{title}</h3>
                <p>{body}</p>
              </li>
            ))}
          </ul>
        </section>

        <Downloads
          catalog={catalog}
          recommended={recommended}
          missingMatch={Array.isArray(catalog) && platform !== null && !recommended}
        />

        <section className="landing-cta" aria-labelledby="cta-title">
          <img src={orkLogo} alt="" width={88} height={88} />
          <h2 id="cta-title">Start orchestrating.</h2>
          <p className="landing-lead">
            Download the app to run agents on this machine. Already running a backend? Log in and
            this browser connects straight to it over your private network; commands, terminals and
            agent sessions never pass through this site.
          </p>
          <div className="landing-actions landing-actions--center">
            <DownloadButton download={recommended} />
            <LoginButton label="Log in to your backend" />
          </div>
          <a className="landing-cta__more" href="#how-it-works">
            How it works <ArrowRight aria-hidden="true" />
          </a>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
