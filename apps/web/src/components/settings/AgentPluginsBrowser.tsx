import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, Loader2, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Switch } from "@/components/ui/switch";
import type {
  AccountMachine,
  AgentExtensionId,
  AgentExtensionItem,
  AgentPluginCatalog,
  AgentSkill,
} from "@/lib/backend";
import { cn } from "@/lib/utils";
import { useScopeBackend } from "@/hooks/useScopeBackend";

const STATUS_LABELS: Record<AgentExtensionItem["status"], string> = {
  connected: "Connected",
  configured: "Enabled",
  disabled: "Disabled",
  failed: "Failed",
  pending: "Pending",
};

export interface AgentPluginsState {
  catalog?: AgentPluginCatalog;
  loading: boolean;
  error?: string;
}

/** IPC responses are untrusted at runtime, and an empty list is a claim about the machine. */
function normalizePluginCatalog(value: unknown, provider: AgentExtensionId): AgentPluginCatalog {
  const candidate = value as Partial<AgentPluginCatalog> | null;
  if (!Array.isArray(candidate?.plugins)) {
    throw new Error("The backend returned an unreadable plugin list");
  }
  // Cursor has no plugin inventory API; its unavailable response is permanent.
  // Other providers return pluginError for CLI failures, which must remain retryable.
  if (candidate.pluginError && provider !== "cursor") {
    throw new Error(candidate.pluginError);
  }
  return {
    agent: provider,
    plugins: candidate.plugins,
    ...(candidate.pluginError ? { pluginError: candidate.pluginError } : {}),
  };
}

/**
 * Loads a provider's plugins the first time they are shown, then keeps them until
 * a reload. Unlike the skill scan this starts the agent's CLI, so a tab visit does
 * not repeat it and nothing runs for someone who never opens the view. Results
 * are keyed by machine so a machine change cannot reuse another catalogue.
 * `null` is a provider whose plugins are not discovered (Antigravity): nothing
 * loads and the state is idle.
 */
export function useAgentPlugins(
  provider: AgentExtensionId | null,
  machine: AccountMachine,
  enabled: boolean,
) {
  const nodeBackend = useScopeBackend();
  const [states, setStates] = useState<Record<string, AgentPluginsState>>({});
  const tokens = useRef<Record<string, number>>({});
  const requested = useRef<Set<string>>(new Set());

  const load = useCallback(
    async (target: AgentExtensionId) => {
      const key = JSON.stringify([typeof machine, machine, target]);
      const token = (tokens.current[key] ?? 0) + 1;
      tokens.current[key] = token;
      requested.current.add(key);
      setStates((prev) => ({
        ...prev,
        [key]: { ...prev[key], loading: true, error: undefined },
      }));
      try {
        const catalog = normalizePluginCatalog(
          await nodeBackend.listAgentPlugins(target, machine),
          target,
        );
        if (tokens.current[key] !== token) return;
        setStates((prev) => ({ ...prev, [key]: { catalog, loading: false } }));
      } catch (err) {
        if (tokens.current[key] !== token) return;
        // A failed read is not a result to keep; the next visit tries again.
        requested.current.delete(key);
        setStates((prev) => ({
          ...prev,
          [key]: {
            ...prev[key],
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    [machine, nodeBackend],
  );

  useEffect(() => {
    if (
      provider !== null &&
      enabled &&
      !requested.current.has(JSON.stringify([typeof machine, machine, provider]))
    )
      void load(provider);
  }, [enabled, provider, machine, load]);

  const reload = useCallback(() => {
    if (provider !== null) void load(provider);
  }, [load, provider]);
  if (provider === null) return { state: { loading: false }, reload };
  return {
    state: states[JSON.stringify([typeof machine, machine, provider])] ?? { loading: enabled },
    reload,
  };
}

/**
 * Switching a plugin on or off, for a provider that keeps a per-plugin flag
 * Orkestrator can edit (Codex's `config.toml`, `set_capability_plugin_enabled`).
 * Absent for providers without one; `unavailable` explains why the switch is
 * shown but cannot be used (for example, another machine's plugins).
 */
export type AgentPluginSwitch =
  | { kind: "available"; setEnabled: (qualifiedId: string, enabled: boolean) => Promise<unknown> }
  | { kind: "unavailable"; reason: string };

interface AgentPluginsBrowserProps {
  state: AgentPluginsState;
  onReload: () => void;
  /** The enable switch in a plugin's details; absent where the provider has none. */
  pluginSwitch?: AgentPluginSwitch;
  /** The provider's scanned skills; undefined until a scan has completed. */
  skills: AgentSkill[] | undefined;
  skillsLoading?: boolean;
  skillsError?: string;
  onOpenSkill: (skill: AgentSkill) => void;
}

export function AgentPluginsBrowser({
  state,
  onReload,
  pluginSwitch,
  skills,
  skillsLoading,
  skillsError,
  onOpenSkill,
}: AgentPluginsBrowserProps) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Two marketplaces can publish the same plugin name, so the name alone is not a key.
  const plugins = useMemo(
    () =>
      (state.catalog?.plugins ?? []).map((item, index) => ({
        item,
        id: `${item.name}:${item.source ?? item.status}:${index}`,
      })),
    [state.catalog],
  );
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? plugins.filter(
        ({ item }) =>
          item.name.toLowerCase().includes(needle) ||
          (item.source?.toLowerCase().includes(needle) ?? false),
      )
    : plugins;
  const selectedEntry = plugins.find((plugin) => plugin.id === selectedId) ?? filtered[0];
  const selected = selectedEntry?.item;
  const pluginError = state.catalog?.pluginError;
  // Scans currently expose only the short plugin name. Do not guess the marketplace.
  const ambiguous =
    selected && plugins.filter(({ item }) => item.name === selected.name).length > 1;
  const pluginSkills = selected
    ? skills?.filter((skill) => skill.plugin === selected.name)
    : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 rounded-md border border-zinc-800 md:flex-row">
      <div className="flex h-56 w-full shrink-0 flex-col border-b border-zinc-800 md:h-auto md:w-[17rem] md:border-b-0 md:border-r">
        <div className="flex items-center gap-2 border-b border-zinc-800 p-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter plugins"
              aria-label="Filter plugins"
              className="h-8 pl-7 text-xs"
            />
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground"
            onClick={onReload}
            disabled={state.loading}
            aria-label="Reload plugins"
            title="Reload plugins"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", state.loading && "animate-spin")} />
          </Button>
        </div>

        {state.error && state.catalog && (
          <p role="alert" className="border-b border-zinc-800 px-3 py-2 text-xs text-failure">
            Refresh failed: {state.error}
          </p>
        )}

        <ScrollArea className="min-h-0 flex-1">
          {state.loading && !state.catalog ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : state.error && !state.catalog ? (
            <p role="alert" className="p-3 text-xs text-failure">
              {state.error}
            </p>
          ) : pluginError ? (
            <p className="flex items-start gap-1.5 p-3 text-xs text-muted-foreground">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />
              {pluginError}
            </p>
          ) : filtered.length === 0 ? (
            <p className="p-3 text-xs text-muted-foreground">
              {plugins.length === 0
                ? "This agent reports no plugins on this machine."
                : "No plugins match this filter."}
            </p>
          ) : (
            <ul aria-label="Plugins">
              {filtered.map(({ item, id }) => {
                const isSelected = selected === item;
                return (
                  <li key={id}>
                    <button
                      type="button"
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => setSelectedId(id)}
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
                            item.status === "disabled"
                              ? "text-muted-foreground"
                              : "text-foreground",
                          )}
                        >
                          {item.name}
                        </span>
                        {item.status === "disabled" && (
                          <span className="shrink-0 rounded bg-zinc-800 px-1 text-[11px] uppercase tracking-wide text-muted-foreground">
                            Disabled
                          </span>
                        )}
                      </span>
                      {item.source && (
                        <span className="w-full truncate font-mono text-[10px] text-muted-foreground">
                          {item.source}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </ScrollArea>

        <div className="border-t border-zinc-800 px-3 py-1.5 text-[10px] text-muted-foreground">
          {state.catalog && !pluginError ? (
            <>
              {needle && `${filtered.length} of `}
              {plugins.length} plugin{plugins.length === 1 ? "" : "s"}
            </>
          ) : state.loading ? (
            "Reading…"
          ) : (
            "Not available"
          )}
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {!selected ? (
          <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
            {plugins.length > 0 && "Select a plugin to see its details."}
          </div>
        ) : (
          <>
            <div className="border-b border-zinc-800 p-3">
              <div className="flex items-center gap-2">
                <h4 className="truncate text-sm font-medium text-foreground">{selected.name}</h4>
                <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] uppercase tracking-wide text-muted-foreground">
                  {STATUS_LABELS[selected.status]}
                </span>
              </div>
              {selected.source && (
                <p className="mt-1 truncate font-mono text-[10px] text-muted-foreground">
                  {selected.source}
                </p>
              )}
              {pluginSwitch && selectedEntry ? (
                <PluginEnabledSwitch
                  key={selectedEntry.id}
                  item={selected}
                  pluginSwitch={pluginSwitch}
                  onChanged={onReload}
                />
              ) : null}
            </div>

            <ScrollArea className="min-h-0 flex-1 p-4">
              {selected.status === "disabled" ? (
                <p className="text-xs text-muted-foreground">
                  This plugin is disabled, so its skills are not loaded.
                </p>
              ) : ambiguous ? (
                <p className="text-xs text-muted-foreground">
                  Multiple marketplaces provide this plugin name. Skills cannot be attributed to a
                  specific installation.
                </p>
              ) : (
                <>
                  {skillsLoading && (
                    <p role="status" className="mb-2 text-xs text-muted-foreground">
                      Scanning plugin skills…
                    </p>
                  )}
                  {skillsError && (
                    <p role="alert" className="mb-2 text-xs text-failure">
                      Skill scan failed: {skillsError}
                    </p>
                  )}
                  {pluginSkills === undefined ? null : pluginSkills.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No skills from this plugin are listed for this agent.
                    </p>
                  ) : (
                    <>
                      <h5 className="mb-2 text-xs font-medium text-foreground">
                        Skills from this plugin
                      </h5>
                      <ul aria-label={`Skills from ${selected.name}`} className="space-y-1">
                        {pluginSkills.map((skill) => (
                          <li key={skill.id}>
                            <button
                              type="button"
                              onClick={() => onOpenSkill(skill)}
                              className="flex w-full flex-col items-start gap-0.5 rounded-md border border-zinc-800 px-3 py-2 text-left transition-colors hover:bg-zinc-900/50"
                            >
                              <span className="w-full truncate text-xs font-medium text-foreground">
                                {skill.name}
                              </span>
                              {skill.description && (
                                <span className="line-clamp-2 text-[11px] text-muted-foreground">
                                  {skill.description}
                                </span>
                              )}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                </>
              )}
            </ScrollArea>
          </>
        )}
      </div>
    </div>
  );
}

/** Why a plugin's switch cannot be used, or `undefined` when it can. */
function switchUnavailableReason(
  item: AgentExtensionItem,
  pluginSwitch: AgentPluginSwitch,
): string | undefined {
  if (pluginSwitch.kind === "unavailable") return pluginSwitch.reason;
  if (!pluginQualifiedId(item)) {
    return "The agent did not report which marketplace this plugin came from, so it cannot be switched here.";
  }
  if (item.status !== "configured" && item.status !== "disabled") {
    return `The agent reports this plugin as ${STATUS_LABELS[item.status].toLowerCase()}; switch it in the agent itself.`;
  }
  return undefined;
}

function pluginQualifiedId(item: AgentExtensionItem): string | undefined {
  return item.qualifiedId ?? (item.name.includes("@") ? item.name : undefined);
}

/**
 * The plugin's on/off switch. The provider's own list is read back after the
 * change, so what the switch shows is what the agent reports.
 */
function PluginEnabledSwitch({
  item,
  pluginSwitch,
  onChanged,
}: {
  item: AgentExtensionItem;
  pluginSwitch: AgentPluginSwitch;
  onChanged: () => void;
}) {
  const [pending, setPending] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reasonId = useId();
  const unavailable = switchUnavailableReason(item, pluginSwitch);
  const enabled = pending ?? item.status !== "disabled";
  const qualifiedId = pluginQualifiedId(item);
  const toggle = async (next: boolean) => {
    if (pluginSwitch.kind !== "available" || !qualifiedId) return;
    setPending(next);
    setError(null);
    try {
      await pluginSwitch.setEnabled(qualifiedId, next);
      onChanged();
    } catch (toggleError) {
      setError(toggleError instanceof Error ? toggleError.message : String(toggleError));
    } finally {
      setPending(null);
    }
  };
  return (
    <div className="mt-2 space-y-1" data-testid="plugin-enabled-switch">
      <div className="flex items-center gap-2">
        <Switch
          checked={enabled}
          disabled={unavailable !== undefined || pending !== null}
          aria-label={`Enable ${item.name}`}
          aria-describedby={reasonId}
          onCheckedChange={(next) => void toggle(next)}
        />
        {/* The status pill above says on or off; this names the control (and is in its name). */}
        <span className="text-xs text-foreground">Enable</span>
        {pending !== null ? (
          <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" aria-hidden />
        ) : null}
      </div>
      <p id={reasonId} className="text-[11px] text-muted-foreground">
        {unavailable ?? "Changes this machine's agent configuration; new sessions pick it up."}
      </p>
      {error ? (
        <p role="alert" className="text-xs text-failure">
          Could not switch {item.name}: {error}
        </p>
      ) : null}
    </div>
  );
}
