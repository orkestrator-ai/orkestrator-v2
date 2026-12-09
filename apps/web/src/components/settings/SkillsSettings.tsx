import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ImgHTMLAttributes,
} from "react";
import { AlertTriangle, Check, Copy, FolderOpen, Loader2, RefreshCw, Search } from "lucide-react";
import { toast } from "sonner";
import type { Components } from "react-markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { MessageMarkdown } from "@/components/chat/MessageMarkdown";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import type * as backend from "@/lib/backend";
import type {
  AgentExtensionId,
  AgentSkill,
  AgentSkillProvider,
  AgentSkillScan,
  AgentSkillScope,
} from "@/lib/backend";
import { cn } from "@/lib/utils";
import { isWindowMachine, useAccountMachine } from "./account-machine";
import {
  AgentPluginsBrowser,
  useAgentPlugins,
  type AgentPluginSwitch,
} from "./AgentPluginsBrowser";
import {
  SETTINGS_PAGE_BROWSER_WIDTH_CLASS,
  SettingsPageHeader,
  SettingsSectionHeader,
} from "./SettingsPageLayout";
import { useScopeApi, useScopeBackend } from "@/hooks/useScopeBackend";
import { capabilitiesApi, createCapabilitiesApi } from "@/lib/backend/capabilities";

const PROVIDERS: Array<{ id: AgentSkillProvider; label: string }> = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "cursor", label: "Cursor" },
  { id: "grok", label: "Grok" },
  { id: "opencode", label: "OpenCode" },
  { id: "pi", label: "Pi" },
  { id: "antigravity", label: "Antigravity" },
];

/**
 * Providers whose plugins the page lists. Antigravity's skills are listed, but
 * its plugins are not discovered, so it has no Plugins view.
 */
function pluginProviderFor(provider: AgentSkillProvider): AgentExtensionId | null {
  return provider === "antigravity" ? null : provider;
}

const SCOPE_LABELS: Record<AgentSkillScope, string> = {
  project: "Project",
  admin: "Managed",
  user: "Personal",
  shared: "Shared",
  system: "Built-in",
  plugin: "Plugin",
};

/** Matches the compact tab strip in ActionBar so the two read as one system. */
const TAB_TRIGGER_CLASSES = "h-7 text-xs";
const TAB_COUNT_CLASS = "tabular-nums opacity-70 group-data-[state=active]/count:opacity-100";

/**
 * The two panes scroll independently, which needs a definite height. The
 * enclosing settings body is `flex-1` inside a scroll container, so a
 * percentage height there resolves against content rather than the viewport
 * and the whole section grows instead. These subtract the settings chrome:
 * the shared desktop title-bar height, the 48px content header, and the body's
 * `py-4` / `md:py-6` padding. The fixed 96px desktop remainder is the header
 * plus the body's 48px vertical padding.
 */
const PANE_HEIGHT_CLASSES =
  "h-[calc(100dvh-80px)] md:h-[calc(100dvh-var(--desktop-title-bar-height)-96px)]";

/** Long enough that a typed word filters once, short enough to feel instant. */
const FILTER_DEBOUNCE_MS = 150;

const COPY_CONFIRM_MS = 1500;

/**
 * Strips YAML frontmatter before rendering.
 *
 * remark reads `---\nname: x\n---` as a setext heading, so leaving it in turns
 * the metadata block into an enormous H2 above the actual document. Raw mode
 * still shows the file untouched.
 *
 * The opening fence tolerates trailing spaces and an empty body because real
 * SKILL.md files have both, and the backend's `parseSkillFrontmatter` treats an
 * empty block as frontmatter too — the two must not disagree about where the
 * document starts.
 */
export function stripFrontmatter(content: string): string {
  const match = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(
    content,
  );
  return match ? content.slice(match[0].length) : content;
}

/**
 * Keep the settings pane compatible with an older or unavailable backend. The
 * command is typed as `AgentSkillScan`, but IPC responses are still untrusted
 * at runtime; an old agent-test backend returned `[]` for this command.
 *
 * Only that one shape is coerced. Anything else throws so the pane shows its
 * error state, because "0 skills · 0 of 0 directories present" is a claim about
 * the user's disk — rendering it for a response we could not read would be a
 * false statement, not a neutral one, and it would hide the broken backend
 * behind a screen that looks like a successful empty scan.
 */
function normalizeSkillScan(value: unknown, provider: AgentSkillProvider): AgentSkillScan {
  if (Array.isArray(value) && value.length === 0) {
    return { provider, roots: [], skills: [], errors: [] };
  }
  const candidate = value as Partial<AgentSkillScan> | null;
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(candidate?.roots) ||
    !Array.isArray(candidate.skills) ||
    !Array.isArray(candidate.errors)
  ) {
    throw new Error("The backend returned an unreadable skill catalog");
  }
  // The response's own `provider` is ignored: state is keyed by the tab that
  // was asked, and a mismatched echo must not file results under another tab.
  return {
    provider,
    roots: candidate.roots,
    skills: candidate.skills,
    errors: candidate.errors,
  };
}

/** `//host/x.png` and any scheme other than `data:` reaches the network. */
function isRemoteImageSrc(src: string | undefined): boolean {
  if (!src) return false;
  if (src.startsWith("//")) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(src);
  return scheme ? scheme[1]!.toLowerCase() !== "data" : false;
}

/**
 * A skill is often supplied by a plugin or a marketplace rather than written by
 * the user, so `![](https://attacker.example/px.png)` would disclose the
 * viewer's IP and a "read this skill" signal the moment the pane opens. Local
 * and `data:` images still render.
 */
function SkillMarkdownImage({ src, alt, title }: ImgHTMLAttributes<HTMLImageElement>) {
  if (isRemoteImageSrc(typeof src === "string" ? src : undefined)) {
    return (
      <span className="text-xs text-muted-foreground">
        {alt || "Image"} <em>(remote image blocked)</em>
      </span>
    );
  }
  return <img src={src} alt={alt} title={title} />;
}

/** Module-level so `MessageMarkdown`'s memo on `content` still holds. */
const SKILL_MARKDOWN_COMPONENTS: Components = { img: SkillMarkdownImage };

interface ProviderState {
  scan?: AgentSkillScan;
  loading: boolean;
  error?: string;
  /** Changes after every successful scan, even when the file paths do not. */
  revision?: number;
}

interface SkillsSettingsProps {
  /** Controlled by the parent when its agent tabs are the primary navigation. */
  provider?: AgentSkillProvider;
  showProviderTabs?: boolean;
  description?: React.ReactNode;
  listSkills?: (provider: AgentSkillProvider) => Promise<AgentSkillScan>;
  readSkill?: (provider: AgentSkillProvider, filePath: string) => Promise<backend.AgentSkillFile>;
  canRevealInFileManager?: boolean;
  embedded?: boolean;
  /**
   * Keeps a provider's completed scan instead of rescanning when the user
   * returns to its tab. Rescanning is the right default for host directories,
   * where the scan is a local `readdir` — but an environment scan runs a
   * process inside a container, so the Rescan button becomes the way to ask
   * for fresh data.
   */
  reuseLoadedScans?: boolean;
}

export function SkillsSettings({
  provider: controlledProvider,
  showProviderTabs = true,
  description,
  listSkills: listSkillsOverride,
  readSkill: readSkillOverride,
  canRevealInFileManager: canRevealOverride = true,
  embedded = false,
  reuseLoadedScans = false,
}: SkillsSettingsProps = {}) {
  const nodeBackend = useScopeBackend();
  // Without a loader, the skills are those of the machine Settings shows.
  const { machine } = useAccountMachine();
  const listSkills = useMemo(
    () =>
      listSkillsOverride ??
      ((target: AgentSkillProvider) => nodeBackend.listAgentSkills(target, machine)),
    [listSkillsOverride, machine, nodeBackend],
  );
  const readSkill = useMemo(
    () =>
      readSkillOverride ??
      ((target: AgentSkillProvider, filePath: string) =>
        nodeBackend.readAgentSkill(target, filePath, machine)),
    [readSkillOverride, machine, nodeBackend],
  );
  // Another machine's skill files are not on this one, so there is nothing to reveal.
  const canRevealInFileManager = canRevealOverride && isWindowMachine(machine);
  const [internalProvider, setInternalProvider] = useState<AgentSkillProvider>("claude");
  const provider = controlledProvider ?? internalProvider;
  const [states, setStates] = useState<Record<string, ProviderState>>({});
  const [selectedByProvider, setSelectedByProvider] = useState<Record<string, string>>({});
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [rawMode, setRawMode] = useState(false);
  const [file, setFile] = useState<backend.AgentSkillFile | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [fileRetry, setFileRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  // An environment's dialog lists its plugins beside this pane, so only the page has the view.
  const pluginProvider = pluginProviderFor(provider);
  const showPlugins = !embedded && pluginProvider !== null;
  const [selectedView, setView] = useState<"skills" | "plugins">("skills");
  // A provider without a Plugins view shows its skills, whatever was chosen before.
  const view = showPlugins ? selectedView : "skills";
  const plugins = useAgentPlugins(pluginProvider, machine, showPlugins && view === "plugins");
  // Codex keeps a per-plugin flag Orkestrator edits on the machine that answers
  // (`set_capability_plugin_enabled`): the command node for `null`, this
  // view's node for `undefined`, the same node the plugin list came from.
  const scopeCapabilities = useScopeApi(createCapabilitiesApi, capabilitiesApi);
  const pluginSwitch = useMemo((): AgentPluginSwitch | undefined => {
    if (provider !== "codex") return undefined;
    if (machine !== null && machine !== undefined) {
      return {
        kind: "unavailable",
        reason:
          "Orkestrator switches Codex plugins only on the machine Settings belongs to; open Orkestrator on that machine to switch this one.",
      };
    }
    const api = machine === null ? capabilitiesApi : scopeCapabilities;
    return {
      kind: "available",
      setEnabled: (qualifiedId, enabled) =>
        api.setCapabilityPluginEnabled("codex", qualifiedId, enabled),
    };
  }, [provider, machine, scopeCapabilities]);

  /**
   * Guards both async paths against a stale response landing after the user has
   * already switched tab or skill. Without this, a slow plugin-cache scan can
   * overwrite the list the user is currently looking at.
   */
  const scanTokens = useRef<Record<string, number>>({});
  const fileToken = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySelectionVersion = useRef(0);
  /** Providers whose scan has completed, for `reuseLoadedScans`. */
  const loadedProviders = useRef<Set<string>>(new Set());

  /**
   * Rescans on every tab visit rather than caching: skills are files on disk
   * that change outside this app, and a directory scan is cheap. The previous
   * result stays on screen while the new one loads, so revisiting a tab does
   * not flash a spinner. `reuseLoadedScans` opts out for callers whose scan is
   * not cheap; the Rescan button calls this directly either way.
   */
  const loadProvider = useCallback(
    async (target: AgentSkillProvider) => {
      const token = (scanTokens.current[target] ?? 0) + 1;
      scanTokens.current[target] = token;
      // Marked before the await, not after it: a scan already in flight is a scan
      // this provider has, so a remount or a second visit must not start another.
      loadedProviders.current.add(target);

      setStates((prev) => ({
        ...prev,
        [target]: { ...prev[target], loading: true, error: undefined },
      }));
      try {
        const scan = normalizeSkillScan(await listSkills(target), target);
        if (scanTokens.current[target] !== token) return;
        setStates((prev) => ({
          ...prev,
          [target]: {
            scan,
            loading: false,
            revision: (prev[target]?.revision ?? 0) + 1,
          },
        }));
      } catch (err) {
        if (scanTokens.current[target] !== token) return;
        // A failed scan is not a result to reuse; the next visit tries again.
        loadedProviders.current.delete(target);
        setStates((prev) => ({
          ...prev,
          [target]: {
            ...prev[target],
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    [listSkills],
  );

  /**
   * A new loader means a different source (another environment), so nothing
   * scanned under the previous one may be reused. Declared before the load
   * effect so the reset lands first when both fire on the same commit.
   */
  useEffect(() => {
    loadedProviders.current.clear();
  }, [listSkills]);

  useEffect(() => {
    if (reuseLoadedScans && loadedProviders.current.has(provider)) return;
    void loadProvider(provider);
  }, [provider, loadProvider, reuseLoadedScans]);

  /**
   * The input stays controlled, but the list only refilters once typing pauses:
   * the head of the filtered list feeds the selection below, so an undebounced
   * query costs an IPC round trip and a disk read on every keystroke.
   */
  useEffect(() => {
    const timer = setTimeout(() => setAppliedQuery(query), FILTER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const state = states[provider] ?? { loading: true };
  const skills = useMemo(() => state.scan?.skills ?? [], [state.scan]);

  const needle = appliedQuery.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!needle) return skills;
    return skills.filter(
      (skill) =>
        skill.name.toLowerCase().includes(needle) ||
        skill.location.toLowerCase().includes(needle) ||
        skill.description.toLowerCase().includes(needle),
    );
  }, [skills, needle]);

  /**
   * Resolved against the *unfiltered* list: an explicit selection must survive a
   * filter that excludes it, because re-targeting to `filtered[0]` would swap the
   * detail pane and refire the read below while the user is still typing.
   * Falling back to the first visible skill keeps the pane from starting blank.
   */
  const selectedId = selectedByProvider[provider];
  const selected: AgentSkill | undefined =
    skills.find((skill) => skill.id === selectedId) ?? filtered[0];

  // Keyed on selected?.filePath, not `selected`: the identity changes as the
  // list re-filters while the user types, and re-reading the file on every
  // keystroke is exactly what the comment above this hook warns against.
  /* oxlint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    const token = fileToken.current + 1;
    fileToken.current = token;
    if (!selected) {
      setFile(null);
      setFileError(null);
      setFileLoading(false);
      return;
    }
    setFileLoading(true);
    setFileError(null);

    readSkill(provider, selected.filePath)
      .then((result) => {
        if (fileToken.current !== token) return;
        setFile(result);
        setFileLoading(false);
      })
      .catch((err: unknown) => {
        if (fileToken.current !== token) return;
        setFile(null);
        setFileError(err instanceof Error ? err.message : String(err));
        setFileLoading(false);
      });
  }, [provider, selected?.filePath, state.revision, fileRetry, readSkill]);
  /* oxlint-enable react-hooks/exhaustive-deps */

  /**
   * The confirmation is pane-scoped, so a timer armed for one skill would leave
   * the next skill's button reading "copied", and a second copy would have its
   * confirmation cancelled by the first copy's timer.
   */
  useLayoutEffect(() => {
    copySelectionVersion.current += 1;
    setCopied(false);
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = null;
    };
  }, [selected?.filePath]);

  const copyPath = useCallback(async () => {
    if (!selected) return;
    const selectionVersion = copySelectionVersion.current;
    try {
      await navigator.clipboard.writeText(selected.filePath);
      // The clipboard API may settle after the user has selected another skill.
      // That success belongs to the old pane and must not arm its confirmation
      // timer (or reappear if the user returns before the timer expires).
      if (copySelectionVersion.current !== selectionVersion) return;
      if (copyTimer.current) clearTimeout(copyTimer.current);
      setCopied(true);
      copyTimer.current = setTimeout(() => setCopied(false), COPY_CONFIRM_MS);
    } catch {
      // A failure from a pane the user has already left is as stale as its
      // success. Do not surface an error for an action that is no longer
      // visible or relevant to the current selection.
      if (copySelectionVersion.current !== selectionVersion) return;
      toast.error("Could not copy the path to the clipboard");
    }
  }, [selected]);

  const revealSkill = useCallback(async () => {
    if (!selected) return;
    try {
      await nodeBackend.revealInFileManager(selected.filePath);
    } catch {
      toast.error("Could not reveal the skill in the file manager");
    }
  }, [selected, nodeBackend]);

  const missingRoots = state.scan?.roots.filter((root) => !root.exists).length ?? 0;
  const presentRoots = (state.scan?.roots.length ?? 0) - missingRoots;
  const headerDescription = description ?? (
    <>
      Every skill and plugin each agent can load. Skills come from its user-level skill directories,
      including shared locations such as <code className="text-[11px]">~/.agents/skills</code>.
      Project skills are not listed here.
    </>
  );
  const providerTabs = showProviderTabs ? (
    <Tabs
      value={provider}
      onValueChange={(value) => setInternalProvider(value as AgentSkillProvider)}
    >
      <TabsList variant="pill" aria-label="Agent" className="h-auto flex-wrap">
        {PROVIDERS.map((entry) => (
          <TabsTrigger key={entry.id} value={entry.id} className={TAB_TRIGGER_CLASSES}>
            <AgentPlatformIcon platform={entry.id} accent className="h-3.5 w-3.5" />
            {entry.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  ) : null;

  return (
    <div
      className={cn(
        "flex min-h-[28rem] flex-col gap-4",
        embedded
          ? "h-[calc(100dvh-17rem)]"
          : cn(PANE_HEIGHT_CLASSES, SETTINGS_PAGE_BROWSER_WIDTH_CLASS),
      )}
    >
      {embedded ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <SettingsSectionHeader title="Skills">{headerDescription}</SettingsSectionHeader>
          {providerTabs}
        </div>
      ) : (
        <SettingsPageHeader
          title="Skills and plugins"
          description={headerDescription}
          actions={providerTabs}
        />
      )}

      {showPlugins && (
        <Tabs value={view} onValueChange={(value) => setView(value as "skills" | "plugins")}>
          <TabsList variant="pill" aria-label="Skills or plugins">
            <TabsTrigger value="skills" className={cn(TAB_TRIGGER_CLASSES, "group/count")}>
              Skills
              {state.scan && <span className={TAB_COUNT_CLASS}>{skills.length}</span>}
            </TabsTrigger>
            <TabsTrigger value="plugins" className={cn(TAB_TRIGGER_CLASSES, "group/count")}>
              Plugins
              {plugins.state.catalog && !plugins.state.catalog.pluginError && (
                <span className={TAB_COUNT_CLASS}>{plugins.state.catalog.plugins.length}</span>
              )}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      )}

      {view === "plugins" ? (
        <AgentPluginsBrowser
          key={provider}
          state={plugins.state}
          {...(pluginSwitch ? { pluginSwitch } : {})}
          onReload={() => {
            plugins.reload();
            void loadProvider(provider);
          }}
          skillsLoading={state.loading}
          skillsError={
            state.error ??
            (state.scan?.errors.length ? "Some skill directories could not be read." : undefined)
          }
          skills={state.scan?.skills}
          onOpenSkill={(skill) => {
            setSelectedByProvider((prev) => ({ ...prev, [provider]: skill.id }));
            setQuery("");
            setView("skills");
          }}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-4 rounded-md border border-zinc-800 md:flex-row">
          {/* Skill list */}
          <div className="flex h-56 w-full shrink-0 flex-col border-b border-zinc-800 md:h-auto md:w-[17rem] md:border-b-0 md:border-r">
            <div className="flex items-center gap-2 border-b border-zinc-800 p-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Filter skills"
                  aria-label="Filter skills"
                  className="h-8 pl-7 text-xs"
                />
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
                onClick={() => void loadProvider(provider)}
                disabled={state.loading}
                aria-label="Rescan skill directories"
                title="Rescan skill directories"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", state.loading && "animate-spin")} />
              </Button>
            </div>

            {state.error && state.scan && (
              <p role="alert" className="border-b border-zinc-800 px-3 py-2 text-xs text-failure">
                Refresh failed: {state.error}
              </p>
            )}

            <ScrollArea className="min-h-0 flex-1">
              {state.loading && !state.scan ? (
                <div className="flex items-center justify-center py-10">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : state.error && !state.scan ? (
                <p className="p-3 text-xs text-failure">{state.error}</p>
              ) : filtered.length === 0 ? (
                <p className="p-3 text-xs text-muted-foreground">
                  {skills.length === 0
                    ? "No skills found in any of this agent's skill directories."
                    : "No skills match this filter."}
                </p>
              ) : (
                <ul aria-label="Skills">
                  {filtered.map((skill) => {
                    const isSelected = selected?.id === skill.id;
                    return (
                      <li key={skill.id}>
                        <button
                          type="button"
                          aria-current={isSelected ? "true" : undefined}
                          onClick={() =>
                            setSelectedByProvider((prev) => ({ ...prev, [provider]: skill.id }))
                          }
                          className={cn(
                            "flex w-full flex-col items-start gap-0.5 border-l-2 px-3 py-2 text-left transition-colors",
                            isSelected
                              ? "border-ring bg-zinc-900/80"
                              : "border-transparent hover:bg-zinc-900/50",
                          )}
                        >
                          <span className="flex w-full items-center gap-1.5">
                            <span
                              className={cn(
                                "truncate text-xs font-medium",
                                skill.shadowed ? "text-muted-foreground" : "text-foreground",
                              )}
                            >
                              {skill.name}
                            </span>
                            {skill.shadowed && (
                              <span
                                title="A higher-precedence directory provides a skill with this name, so this copy is not loaded"
                                className="shrink-0 rounded bg-zinc-800 px-1 text-[11px] uppercase tracking-wide text-muted-foreground"
                              >
                                Shadowed
                              </span>
                            )}
                          </span>
                          <span
                            className="w-full truncate font-mono text-[10px] text-muted-foreground"
                            title={skill.location}
                          >
                            {skill.location}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </ScrollArea>

            {/* Gated on a completed scan: before one lands the counts are all
              zero, which reads as a definitive "no skills, no directories"
              rather than "not looked yet". */}
            <div className="border-t border-zinc-800 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
              {state.scan ? (
                <>
                  {needle && `${filtered.length} of `}
                  {skills.length} skill{skills.length === 1 ? "" : "s"} · {presentRoots} of{" "}
                  {state.scan.roots.length} directories present
                </>
              ) : state.loading ? (
                "Scanning…"
              ) : (
                "Scan failed"
              )}
            </div>
          </div>

          {/* Skill detail */}
          <div className="flex min-w-0 flex-1 flex-col">
            {!selected ? (
              <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
                Select a skill to read its SKILL.md.
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-3 border-b border-zinc-800 p-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h4 className="truncate text-sm font-medium text-foreground">
                        {selected.name}
                      </h4>
                      <span
                        className="max-w-full truncate rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] uppercase tracking-wide text-muted-foreground"
                        title={selected.plugin}
                      >
                        {selected.plugin
                          ? `Plugin · ${selected.plugin}`
                          : SCOPE_LABELS[selected.scope]}
                      </span>
                    </div>
                    <p
                      className="mt-1 truncate font-mono text-[10px] text-muted-foreground"
                      title={selected.filePath}
                    >
                      {selected.location}/SKILL.md
                    </p>
                    {/* Rendered mode strips the frontmatter, so surface its
                      description here rather than losing it entirely. */}
                    {selected.description && (
                      <p className="mt-1.5 line-clamp-2 text-[11px] text-muted-foreground">
                        {selected.description}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <Tabs
                      value={rawMode ? "raw" : "rendered"}
                      onValueChange={(v) => setRawMode(v === "raw")}
                    >
                      <TabsList variant="segmented" aria-label="Skill preview">
                        <TabsTrigger value="rendered" className={TAB_TRIGGER_CLASSES}>
                          Rendered
                        </TabsTrigger>
                        <TabsTrigger value="raw" className={TAB_TRIGGER_CLASSES}>
                          Raw
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-muted-foreground hover:text-foreground"
                      onClick={() => void copyPath()}
                      aria-label={copied ? "Skill path copied" : "Copy skill path"}
                      title={copied ? "Skill path copied" : "Copy skill path"}
                    >
                      {copied ? (
                        <Check className="h-3.5 w-3.5 text-success" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </Button>
                    {canRevealInFileManager && (
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7 text-muted-foreground hover:text-foreground"
                        onClick={() => void revealSkill()}
                        aria-label="Reveal skill in file manager"
                        title="Reveal in file manager"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>

                <ScrollArea className="min-h-0 flex-1 p-4">
                  {fileLoading ? (
                    <div className="flex items-center justify-center py-10">
                      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                    </div>
                  ) : fileError ? (
                    /* Nothing else re-reads the same path, so without this the
                     obvious recovery — clicking the skill again — is a no-op. */
                    <div className="flex items-center gap-2">
                      <p className="text-xs text-failure">{fileError}</p>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-xs"
                        onClick={() => setFileRetry((attempt) => attempt + 1)}
                      >
                        Retry
                      </Button>
                    </div>
                  ) : file ? (
                    <>
                      {file.truncated && (
                        <p className="mb-3 flex items-center gap-1.5 text-[11px] text-amber-400">
                          <AlertTriangle className="h-3 w-3" />
                          This file is large and has been truncated for display.
                        </p>
                      )}
                      {rawMode ? (
                        <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">
                          {file.content}
                        </pre>
                      ) : (
                        <MessageMarkdown
                          content={stripFrontmatter(file.content)}
                          components={SKILL_MARKDOWN_COMPONENTS}
                          enableBreaks={false}
                        />
                      )}
                    </>
                  ) : null}
                </ScrollArea>
              </>
            )}
          </div>
        </div>
      )}

      {view === "skills" && state.scan && state.scan.errors.length > 0 && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2">
          <p className="flex items-center gap-1.5 text-[11px] font-medium text-amber-400">
            <AlertTriangle className="h-3 w-3" />
            Some skill directories could not be read
          </p>
          <ul className="mt-1 space-y-0.5">
            {state.scan.errors.map((entry) => (
              <li key={entry.path} className="font-mono text-[11px] text-muted-foreground">
                {entry.path}: {entry.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
