import { AgentDefaultsPane } from "@/components/settings/agent/AgentDefaultsPane";
import { AgentPlatformPane } from "@/components/settings/agent/AgentPlatformPane";
import { Globe2, SlidersHorizontal } from "lucide-react";
import { agentSettingsTiers } from "@/lib/agent-settings";
import { useProjectModelCatalog } from "@/hooks/useBuildLaunchOptions";
import {
  isTmuxModeEnabled,
  normalizeAgentSettings,
  type AgentSettingsTier,
} from "@orkestrator/protocol/agent-settings";
import { normalizeAgentPlatforms } from "@orkestrator/protocol/agent-platforms";
import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import { useDockerAvailability } from "@/contexts/DockerAvailabilityContext";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Loader2,
  Shield,
  Globe,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Settings2,
  Network,
  Plus,
  Trash2,
  Laptop,
  FolderOpen,
  Puzzle,
  Server,
  RefreshCw,
} from "lucide-react";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { cn } from "@/lib/utils";
import {
  FullscreenSettingsLayout,
  type SettingsMenuItem,
} from "@/components/settings/FullscreenSettingsLayout";
import { SkillsSettings } from "@/components/settings/SkillsSettings";
import { CapabilityScopeCard } from "@/components/settings/capabilities/CapabilityScopeCard";
import { EnvironmentDeliveryPanel } from "@/components/settings/capabilities/EnvironmentDeliveryPanel";
import { EnvironmentDiskUsageBreakdown } from "@/components/disk-usage/EnvironmentDiskUsageBreakdown";
import type * as backend from "@/lib/backend";
import { useConfigStore } from "@/stores";
import type { DomainTestResult, Environment, PortMapping, PortProtocol } from "@/types";
import { EnvironmentStartingCommit } from "./EnvironmentStartingCommit";
import { EnvironmentPreviewServices } from "./EnvironmentPreviewServices";
import { EnvironmentRebuildSection } from "./EnvironmentRebuildSection";
import { EnvironmentMoveSection } from "./EnvironmentMoveSection";
import { EnvironmentRecoveryCopies } from "./EnvironmentRecoveryCopies";
import { EnvironmentInputsSection } from "./EnvironmentInputsSection";
import { EnvironmentResourcesSection } from "./EnvironmentResourcesSection";
import { ContainerLogViewer } from "./ContainerLogViewer";
import { EnvironmentNetworkPolicyStatus } from "./EnvironmentNetworkPolicyStatus";
import { EnvironmentAgentToolsStatus } from "./EnvironmentAgentToolsStatus";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import {
  LEGACY_CONTAINER_DISCARD_WARNING,
  parseContainerLifecycleError,
} from "@orkestrator/protocol/container-lifecycle";
import {
  ALLOWLIST_ENTRY_HINT,
  ALLOWLIST_RESIDUAL_RISK,
  parseAllowlistEntry,
} from "@orkestrator/protocol/network-allowlist";
import {
  SETTINGS_CARD_CLASS,
  SettingsPageLayout,
  SettingsSectionHeader,
} from "@/components/settings/SettingsPageLayout";
import { createLogger, formatLogError } from "@/lib/logger";
import { useScopeBackend } from "@/hooks/useScopeBackend";

const log = createLogger("web.environment");

/** The same entries in the same order: the list the backend already holds. */
export function sameDomainList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((domain, index) => domain === right[index]);
}

interface EnvironmentSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environment: Environment;
  onUpdate: (environment: Environment) => void;
  /**
   * Replaces the container. Only ever called with an explicit, reviewed
   * discard: the default port-edit path saves settings instead.
   */
  onRestart?: (environmentId: string, options: backend.RecreateEnvironmentOptions) => Promise<void>;
  /** The section to open on; the first section when absent or not shown. */
  initialSection?: string;
  /** Reselect the requested section for each navigation request. */
  sectionRequest?: number;
}

const AGENT_ORDER: backend.AgentExtensionId[] = [
  "claude",
  "codex",
  "cursor",
  "grok",
  "opencode",
  "pi",
];

const AGENT_EXTENSION_COPY: Record<
  backend.AgentExtensionId,
  {
    label: string;
    mcpConfig: string;
    pluginConfig: string;
  }
> = {
  claude: {
    label: "Claude",
    mcpConfig: ".mcp.json or ~/.claude.json",
    pluginConfig: ".claude/plugins.json or ~/.claude/plugins",
  },
  codex: {
    label: "Codex",
    mcpConfig: "~/.codex/config.toml",
    pluginConfig: "~/.codex/config.toml",
  },
  cursor: {
    label: "Cursor",
    mcpConfig: "~/.cursor/mcp.json or .cursor/mcp.json",
    pluginConfig: "~/.cursor/plugins",
  },
  grok: {
    label: "Grok",
    mcpConfig: "~/.grok/config.toml or .grok/config.toml",
    pluginConfig: "~/.grok/plugins or ~/.grok/config.toml",
  },
  opencode: {
    label: "OpenCode",
    mcpConfig: "opencode.json(c) or ~/.config/opencode/opencode.json(c)",
    pluginConfig: "opencode.json(c) or ~/.config/opencode/opencode.json(c)",
  },
  pi: {
    label: "Pi",
    mcpConfig: "~/.pi/agent/mcp.json (native Pi sessions; containers also read .pi/mcp.json)",
    pluginConfig: ".pi/ or ~/.pi/agent",
  },
};

function AgentExtensionIcon({
  agent,
  className,
}: {
  agent: backend.AgentExtensionId;
  className?: string;
}) {
  return <AgentPlatformIcon platform={agent} accent className={className} />;
}

function ExtensionStatusIcon({ status }: { status: backend.AgentExtensionItem["status"] }) {
  if (status === "connected") {
    return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />;
  }
  if (status === "failed") {
    return <XCircle className="h-3.5 w-3.5 shrink-0 text-failure" />;
  }
  if (status === "pending") {
    return <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" />;
  }
  return (
    <span
      className={cn(
        "h-2 w-2 shrink-0 rounded-full",
        status === "disabled" ? "bg-muted-foreground/50" : "bg-sky-500",
      )}
    />
  );
}

function ExtensionCollection({
  title,
  emptyLabel,
  icon,
  items,
  error,
  configHint,
}: {
  title: string;
  emptyLabel: string;
  icon: React.ReactNode;
  items: backend.AgentExtensionItem[];
  error?: string;
  configHint: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 p-4">
      <div className="flex items-center gap-2">
        {icon}
        <h4 className="text-sm font-medium">{title}</h4>
        <span className="ml-auto rounded-full bg-muted px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
          {items.length}
        </span>
      </div>
      {error ? (
        <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-failure">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      ) : items.length === 0 ? (
        <p className="py-1 text-sm text-muted-foreground">{emptyLabel}</p>
      ) : (
        <div className="space-y-1.5">
          {items.map((item, index) => (
            // Two marketplaces can publish the same plugin name, so the name
            // alone is not a stable key.
            <div
              key={`${item.name}:${item.source ?? item.status}:${index}`}
              className="flex min-w-0 items-center gap-2 rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 text-sm"
            >
              <ExtensionStatusIcon status={item.status} />
              <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {item.source ?? item.status}
              </span>
            </div>
          ))}
        </div>
      )}
      <p className="mt-auto text-[11px] leading-relaxed text-muted-foreground">
        Configure in{" "}
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px]">{configHint}</code>
      </p>
    </div>
  );
}

/**
 * The pane is pinned to an extension catalogue's agent, so Antigravity never
 * reaches here: environments do not run it and their scanner has no roots for it.
 */
function environmentSkillProvider(provider: backend.AgentSkillProvider): backend.AgentExtensionId {
  if (provider === "antigravity") {
    throw new Error("Antigravity's environment skills are not discovered");
  }
  return provider;
}

function AgentExtensionSection({
  catalog,
  environmentId,
  canRevealSkills,
  onRebuild,
}: {
  catalog: backend.AgentExtensionCatalog;
  environmentId: string;
  canRevealSkills: boolean;
  /** Opens the Container section, where the existing rebuild re-stages capabilities. */
  onRebuild?: () => void;
}) {
  const nodeBackend = useScopeBackend();
  const copy = AGENT_EXTENSION_COPY[catalog.agent];
  const extensionCount = catalog.mcpServers.length + catalog.plugins.length;
  const unavailableCollections =
    Number(Boolean(catalog.mcpError)) + Number(Boolean(catalog.pluginError));
  const listSkills = useCallback(
    async (provider: backend.AgentSkillProvider) =>
      nodeBackend.listEnvironmentAgentSkills(environmentId, environmentSkillProvider(provider)),
    [environmentId, nodeBackend],
  );
  const readSkill = useCallback(
    async (provider: backend.AgentSkillProvider, filePath: string) =>
      nodeBackend.readEnvironmentAgentSkill(
        environmentId,
        environmentSkillProvider(provider),
        filePath,
      ),
    [environmentId, nodeBackend],
  );

  return (
    <section className="space-y-5" aria-label={`${copy.label} extensions`}>
      <CapabilityScopeCard
        scope="environment"
        scopeId={environmentId}
        environmentId={environmentId}
        provider={catalog.agent}
        {...(onRebuild ? { onRebuild } : {})}
      />
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span>
          {unavailableCollections === 2
            ? "Extension discovery unavailable"
            : unavailableCollections === 1
              ? `${extensionCount} configured extension${extensionCount === 1 ? "" : "s"}; one collection unavailable`
              : extensionCount === 0
                ? "No configured extensions found"
                : `${extensionCount} configured extension${extensionCount === 1 ? "" : "s"}`}
        </span>
      </div>
      <div
        className={cn(
          SETTINGS_CARD_CLASS,
          "grid grid-cols-1 divide-y divide-zinc-800 overflow-hidden md:grid-cols-2 md:divide-x md:divide-y-0",
        )}
      >
        <ExtensionCollection
          title="MCP servers"
          emptyLabel="No MCP servers configured"
          icon={<Server className="h-4 w-4 text-muted-foreground" />}
          items={catalog.mcpServers}
          error={catalog.mcpError}
          configHint={copy.mcpConfig}
        />
        <ExtensionCollection
          title="Plugins"
          emptyLabel="No plugins configured"
          icon={<Puzzle className="h-4 w-4 text-muted-foreground" />}
          items={catalog.plugins}
          error={catalog.pluginError}
          configHint={copy.pluginConfig}
        />
      </div>
      <SkillsSettings
        provider={catalog.agent}
        showProviderTabs={false}
        embedded
        reuseLoadedScans
        canRevealInFileManager={canRevealSkills}
        listSkills={listSkills}
        readSkill={readSkill}
        description={
          <>
            Skills available to {copy.label} in this environment, including project, personal,
            shared, built-in, and plugin locations.
          </>
        }
      />
    </section>
  );
}

function emptyExtensionCatalogs(): backend.AgentExtensionCatalog[] {
  return AGENT_ORDER.map((agent) => ({
    agent,
    mcpServers: [],
    plugins: [],
  }));
}

function orderExtensionCatalogs(
  catalogs: backend.AgentExtensionCatalog[],
): backend.AgentExtensionCatalog[] {
  const byAgent = new Map(catalogs.map((catalog) => [catalog.agent, catalog]));
  return AGENT_ORDER.map(
    (agent) =>
      byAgent.get(agent) ?? {
        agent,
        mcpServers: [],
        plugins: [],
        mcpError: `Could not read ${AGENT_EXTENSION_COPY[agent].label} MCP servers.`,
        pluginError: `Could not read ${AGENT_EXTENSION_COPY[agent].label} plugins.`,
      },
  );
}

export function EnvironmentSettingsDialog({
  open,
  onOpenChange,
  environment,
  onUpdate,
  onRestart,
  initialSection,
  sectionRequest,
}: EnvironmentSettingsDialogProps) {
  const nodeBackend = useScopeBackend();
  const dockerAvailable = useDockerAvailability();
  const config = useConfigStore((state) => state.config);
  // Memoised so the identity only changes when the domains do. Left inline, the
  // `?? []` fallback produced a fresh array every render, so the effects below
  // re-ran on every render and re-set state with a fresh `[]` — an unbounded
  // render loop whenever the config has no allowedDomains yet.
  const globalDomains = useMemo(
    () => config.global.allowedDomains ?? [],
    [config.global.allowedDomains],
  );

  // Name state
  const [name, setName] = useState(environment.name);
  // A capability card's "Rebuild container…" opens the Container section in
  // place; closing the dialog forgets it (state adjusted while rendering).
  const [sectionJump, setSectionJump] = useState(0);
  const [jumpOpen, setJumpOpen] = useState(open);
  if (jumpOpen !== open) {
    setJumpOpen(open);
    if (!open) setSectionJump(0);
  }
  const [nameError, setNameError] = useState<string | null>(null);

  // Network state
  const [useGlobalDefaults, setUseGlobalDefaults] = useState(
    !environment.allowedDomains || environment.allowedDomains.length === 0,
  );
  const [customDomains, setCustomDomains] = useState(
    (environment.allowedDomains || globalDomains).join("\n"),
  );
  const [domainErrors, setDomainErrors] = useState<string[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testResults, setTestResults] = useState<DomainTestResult[] | null>(null);

  // Port mapping state
  const [portMappings, setPortMappings] = useState<PortMapping[]>(environment.portMappings || []);
  const [showAddPortForm, setShowAddPortForm] = useState(false);
  const [newPortMapping, setNewPortMapping] = useState<PortMapping>({
    containerPort: 3000,
    hostPort: 3000,
    protocol: "tcp",
  });
  const [portError, setPortError] = useState<string | null>(null);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [showContainerLog, setShowContainerLog] = useState(false);
  const [resetAcknowledged, setResetAcknowledged] = useState(false);
  // Resetting keeps the current container and files as a recovery copy
  // unless the user explicitly chooses to delete them.
  const [keepResetCopy, setKeepResetCopy] = useState(true);
  const [isResetting, setIsResetting] = useState(false);
  // The runtime the reset confirmation describes. Captured when the dialog
  // opens so a container replaced while it is open conflicts instead of being
  // removed on the strength of a confirmation about a different one.
  const [reviewedContainerId, setReviewedContainerId] = useState<string | null>(null);

  // Agent settings state
  // One block, the same shape the repository and app tiers store. Absent means
  // "inherit from the repository, then the app".
  const [agentSettings, setAgentSettings] = useState<AgentSettingsTier>(() =>
    normalizeAgentSettings(environment.agentSettings),
  );
  const enabledPlatforms = useMemo(
    () => normalizeAgentPlatforms(config.global.enabledAgentPlatforms),
    [config.global.enabledAgentPlatforms],
  );
  const modelCatalog = useProjectModelCatalog(environment.projectId, open);
  const tiers = useMemo(
    () => ({ ...agentSettingsTiers(config, environment.projectId), environment: agentSettings }),
    [config, environment.projectId, agentSettings],
  );

  // Effective MCP server and plugin state for every supported agent.
  const [extensionCatalogs, setExtensionCatalogs] =
    useState<backend.AgentExtensionCatalog[]>(emptyExtensionCatalogs);
  const [isLoadingExtensions, setIsLoadingExtensions] = useState(false);
  /**
   * Gates the placeholder on the *first* load rather than on `isLoading`, which
   * starts false: the panel used to render the agent section for one commit,
   * swap it for the placeholder, then mount it a second time — remounting the
   * skills pane and rescanning the environment for nothing.
   */
  const [hasLoadedExtensions, setHasLoadedExtensions] = useState(false);
  const [extensionsError, setExtensionsError] = useState<string | null>(null);
  const [activeExtensionAgent, setActiveExtensionAgent] =
    useState<backend.AgentExtensionId>("claude");
  // Only the newest extension load may write state; see the close effect below.
  const extensionLoadSeq = useRef(0);

  // Track if port mappings have changed
  const portMappingsChanged =
    JSON.stringify(portMappings) !== JSON.stringify(environment.portMappings || []);

  const agentSettingsChanged =
    JSON.stringify(agentSettings) !==
    JSON.stringify(normalizeAgentSettings(environment.agentSettings));

  // Reset state when dialog opens. Both resets also run on the first render.
  const resetInputs = {
    open,
    name: environment.name,
    allowedDomains: environment.allowedDomains,
    portMappings: environment.portMappings,
    agentSettings: environment.agentSettings,
    globalDomains,
  };
  const [resetFor, setResetFor] = useState<typeof resetInputs | null>(null);
  if (
    resetFor?.open !== open ||
    resetFor.name !== resetInputs.name ||
    resetFor.allowedDomains !== resetInputs.allowedDomains ||
    resetFor.portMappings !== resetInputs.portMappings ||
    resetFor.agentSettings !== resetInputs.agentSettings ||
    resetFor.globalDomains !== globalDomains
  ) {
    setResetFor(resetInputs);
    if (open) {
      // Reset name
      setName(environment.name);
      setNameError(null);

      // Reset network settings
      const customDomainList = environment.allowedDomains ?? [];
      const hasCustom = customDomainList.length > 0;
      setUseGlobalDefaults(!hasCustom);
      setCustomDomains((hasCustom ? customDomainList : globalDomains).join("\n"));
      setDomainErrors([]);
      setTestResults(null);

      // Reset port state
      setPortMappings(environment.portMappings || []);
      setShowAddPortForm(false);
      setNewPortMapping({ containerPort: 3000, hostPort: 3000, protocol: "tcp" });
      setPortError(null);
      setShowResetConfirm(false);
      setResetAcknowledged(false);
      setIsResetting(false);

      // Reset agent settings
      setAgentSettings(normalizeAgentSettings(environment.agentSettings));
      setActiveExtensionAgent("claude");
    }
  }

  // Update custom domains when toggling to global
  const [globalSyncFor, setGlobalSyncFor] = useState<{
    useGlobalDefaults: boolean;
    globalDomains: string[];
  } | null>(null);
  if (
    globalSyncFor?.useGlobalDefaults !== useGlobalDefaults ||
    globalSyncFor.globalDomains !== globalDomains
  ) {
    setGlobalSyncFor({ useGlobalDefaults, globalDomains });
    if (useGlobalDefaults) {
      setCustomDomains(globalDomains.join("\n"));
      setDomainErrors([]);
      setTestResults(null);
    }
  }

  // Clear extensions data when dialog closes to prevent stale data flash, and
  // show each environment's first load as loading.
  const [extensionsFor, setExtensionsFor] = useState({
    open: false,
    environmentId: environment.id,
  });
  if (extensionsFor.open !== open || extensionsFor.environmentId !== environment.id) {
    setExtensionsFor({ open, environmentId: environment.id });
    if (open) {
      setIsLoadingExtensions(true);
      setExtensionsError(null);
    } else {
      setExtensionCatalogs(emptyExtensionCatalogs());
      setExtensionsError(null);
      setIsLoadingExtensions(false);
      setHasLoadedExtensions(false);
    }
  }
  // Abandon any in-flight load too, in the same commit. This dialog instance
  // is shared across environments, so a late response would repopulate the
  // panel after it was cleared and surface one environment's extensions under
  // the next.
  useLayoutEffect(() => {
    if (!open) extensionLoadSeq.current += 1;
  }, [open]);

  /** Loads without marking the load as started; `loadExtensions` does both. */
  const fetchExtensions = useCallback(
    (options: { refresh?: boolean } = {}) => {
      const seq = ++extensionLoadSeq.current;
      const isCurrent = () => seq === extensionLoadSeq.current;
      return nodeBackend
        .getEnvironmentExtensions(environment.id, options)
        .then(
          (catalogs) => {
            if (!isCurrent()) return;
            setExtensionCatalogs(orderExtensionCatalogs(catalogs));
          },
          (err: unknown) => {
            if (!isCurrent()) return;
            log.error("settings.extensions-load-failed", {
              environmentId: environment.id,
              error: formatLogError(err),
            });
            setExtensionCatalogs(emptyExtensionCatalogs());
            setExtensionsError(
              "Extension settings could not be loaded. Check that the environment is available and try again.",
            );
          },
        )
        .finally(() => {
          if (isCurrent()) {
            setIsLoadingExtensions(false);
            setHasLoadedExtensions(true);
          }
        });
    },
    [environment.id, nodeBackend],
  );

  const loadExtensions = (options: { refresh?: boolean } = {}) => {
    setIsLoadingExtensions(true);
    setExtensionsError(null);
    return fetchExtensions(options);
  };

  // The backend owns discovery so this snapshot remains correct even if no
  // agent chat tab is mounted or its live events were missed while inactive.
  // Opening already marked the load as started.
  useEffect(() => {
    if (!open) return;
    void fetchExtensions();
  }, [open, fetchExtensions]);

  // Validate name
  const validateName = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed) {
      setNameError("Name cannot be empty");
      return false;
    }
    if (trimmed.length > 100) {
      setNameError("Name cannot exceed 100 characters");
      return false;
    }
    setNameError(null);
    return true;
  };

  // Handle name change
  const handleNameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setName(value);
    validateName(value);
  };

  // Validate domains locally
  const validateDomainsLocally = useCallback((domainsText: string) => {
    const domains = domainsText
      .split("\n")
      .map((d) => d.trim())
      .filter((d) => d.length > 0);

    const errors: string[] = [];
    for (const domain of domains) {
      if (!parseAllowlistEntry(domain)) {
        errors.push(`Invalid domain or port: ${domain}`);
      }
    }
    setDomainErrors(errors);
    setTestResults(null);
    return errors.length === 0;
  }, []);

  // Handle domain textarea change
  const handleDomainsChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setCustomDomains(value);
    validateDomainsLocally(value);
  };

  // Test DNS resolution
  const handleTestDomains = async () => {
    const domains = customDomains
      .split("\n")
      .map((d) => d.trim())
      .filter((d) => d.length > 0);

    if (domains.length === 0) return;

    setIsTesting(true);
    setTestResults(null);
    try {
      const results = await nodeBackend.testDomainResolution(domains);
      setTestResults(results);
    } catch (err) {
      log.error("domains.test-failed", {
        environmentId: environment.id,
        error: formatLogError(err),
      });
    } finally {
      setIsTesting(false);
    }
  };

  // Add a port mapping (locally, will be saved on save)
  const handleAddPortMapping = () => {
    // Validate port numbers
    if (newPortMapping.containerPort < 1 || newPortMapping.containerPort > 65535) {
      setPortError("Container port must be between 1 and 65535");
      return;
    }
    const automatic = newPortMapping.hostPortMode === "auto";
    if (!automatic && (newPortMapping.hostPort < 1 || newPortMapping.hostPort > 65535)) {
      setPortError("Host port must be between 1 and 65535");
      return;
    }

    // Check for duplicate container port
    if (
      portMappings.some(
        (m) =>
          m.containerPort === newPortMapping.containerPort &&
          m.protocol === newPortMapping.protocol,
      )
    ) {
      setPortError(
        `Port ${newPortMapping.containerPort}/${newPortMapping.protocol} is already mapped`,
      );
      return;
    }

    setPortError(null);
    setPortMappings([
      ...portMappings,
      automatic ? { ...newPortMapping, hostPort: 0, hostPortMode: "auto" } : { ...newPortMapping },
    ]);
    setShowAddPortForm(false);
    setNewPortMapping({ containerPort: 3000, hostPort: 3000, protocol: "tcp" });
  };

  // Remove a port mapping (locally, will be saved on save)
  const handleRemovePortMapping = (index: number) => {
    setPortMappings(portMappings.filter((_, i) => i !== index));
    setPortError(null);
  };

  const openResetConfirm = () => {
    setReviewedContainerId(environment.containerId);
    setResetAcknowledged(false);
    setKeepResetCopy(true);
    setShowResetConfirm(true);
  };

  // Explicit, destructive reset: removes the container (and every file in it)
  // and creates a new one with the saved settings.
  const handleResetContainer = async () => {
    if (!onRestart || !dockerAvailable || !reviewedContainerId) return;
    if (!keepResetCopy && !resetAcknowledged) return;

    setIsResetting(true);
    try {
      if (portMappingsChanged) {
        await nodeBackend.updatePortMappings(environment.id, portMappings);
      }
      onUpdate({ ...environment, status: "creating" });
      setShowResetConfirm(false);
      onOpenChange(false);

      await onRestart(environment.id, {
        intent: "discard",
        expectedContainerId: reviewedContainerId,
        ...(keepResetCopy ? { keepRecoveryCopy: true } : {}),
      });

      const synced = await nodeBackend.syncEnvironmentStatus(environment.id);
      onUpdate(synced);
      toast.success("Container reset", {
        description: keepResetCopy
          ? "A new container was created. The previous one is kept as a recovery copy."
          : "A new container was created and setup is running again.",
      });
    } catch (err) {
      log.error("settings.container-reset-failed", {
        environmentId: environment.id,
        error: formatLogError(err),
      });
      const lifecycle = parseContainerLifecycleError(err);
      const message = lifecycle?.message ?? (err instanceof Error ? err.message : String(err));
      toast.error(
        lifecycle?.code === "runtime-changed"
          ? "Container changed before the reset"
          : "Failed to reset container",
        { description: message },
      );
      try {
        const synced = await nodeBackend.syncEnvironmentStatus(environment.id);
        onUpdate(synced);
      } catch {
        // Ignore sync errors
      }
    } finally {
      setIsResetting(false);
    }
  };

  // Save changes
  const handleSave = async () => {
    // Validate name
    if (!validateName(name)) {
      return;
    }

    // Saving never replaces the container. The workspace lives in its
    // filesystem, so applying new port mappings means discarding it; that is
    // offered only as the separately named, explicitly acknowledged reset.
    const portsDeferred =
      portMappingsChanged &&
      environment.environmentType !== "local" &&
      Boolean(environment.containerId);

    const domains = useGlobalDefaults
      ? undefined
      : customDomains
          .split("\n")
          .map((d) => d.trim())
          .filter((d) => d.length > 0);

    setIsSaving(true);
    try {
      let updated = environment;

      // Update name if changed
      const trimmedName = name.trim();
      if (trimmedName !== environment.name) {
        updated = await nodeBackend.renameEnvironment(environment.id, trimmedName);
      }

      // Update domains only when they changed (ui-performance 2006, FB-10g): a
      // rename must not rewrite them. A real change still goes through the
      // backend, which applies it to a running container.
      const isFullAccess = (environment.networkAccessMode ?? "restricted") === "full";
      const domainsToSave = useGlobalDefaults ? [] : domains || [];
      if (!isFullAccess && !sameDomainList(domainsToSave, environment.allowedDomains ?? [])) {
        updated = await nodeBackend.updateEnvironmentAllowedDomains(environment.id, domainsToSave);
      }

      // Update port mappings if changed (only effective after restart for running containers)
      if (portMappingsChanged) {
        updated = await nodeBackend.updatePortMappings(environment.id, portMappings);
      }

      // Update agent settings if changed
      if (agentSettingsChanged) {
        updated = await nodeBackend.updateEnvironmentAgentSettings(environment.id, agentSettings);
      }

      onUpdate(updated);
      toast.success("Environment settings saved", {
        description: portsDeferred
          ? "Port changes are saved and apply when this container is rebuilt. The current container keeps its ports and files."
          : undefined,
      });
      onOpenChange(false);
    } catch (err) {
      log.error("settings.save-failed", {
        environmentId: environment.id,
        error: formatLogError(err),
      });
      const message = err instanceof Error ? err.message : "Failed to save settings";
      setNameError(message);
      toast.error("Failed to save settings", { description: message });
    } finally {
      setIsSaving(false);
    }
  };

  const isFullAccess = (environment.networkAccessMode ?? "restricted") === "full";
  const isLocalEnvironment = environment.environmentType === "local";
  const hasErrors = nameError !== null || domainErrors.length > 0;

  const menuItems: SettingsMenuItem[] = [
    { id: "general", label: "General", icon: <Settings2 className="h-4 w-4" /> },
    { id: "defaults", label: "Defaults", icon: <SlidersHorizontal className="h-4 w-4" /> },
    { id: "policy", label: "Execution policy", icon: <Shield className="h-4 w-4" /> },
    ...enabledPlatforms.map((platform) => ({
      id: platform,
      label: AGENT_PLATFORM_LABELS[platform],
      icon: <AgentPlatformIcon platform={platform} accent className="h-4 w-4" />,
    })),
    ...(!isLocalEnvironment
      ? [
          { id: "network", label: "Network", icon: <Shield className="h-4 w-4" /> },
          { id: "ports", label: "Ports", icon: <Network className="h-4 w-4" /> },
          { id: "container", label: "Container", icon: <Server className="h-4 w-4" /> },
        ]
      : []),
    { id: "previews", label: "Preview services", icon: <Globe2 className="h-4 w-4" /> },
    { id: "extensions", label: "Extensions", icon: <Puzzle className="h-4 w-4" /> },
  ];

  const renderSection = (section: string) => {
    switch (section) {
      case "general":
        return (
          <div className="space-y-6">
            <div className="space-y-2">
              <Label htmlFor="env-name">Name</Label>
              <Input
                id="env-name"
                value={name}
                onChange={handleNameChange}
                placeholder="Environment name"
              />
              {nameError && <p className="text-sm text-failure">{nameError}</p>}
            </div>
            <EnvironmentStartingCommit environment={environment} />
            {isLocalEnvironment && (
              <div className="space-y-4">
                <Label>Environment type</Label>
                <div className="flex items-center gap-2 p-3 rounded-md bg-zinc-900">
                  <Laptop className="h-4 w-4 text-blue-500 shrink-0" />
                  <div>
                    <div className="font-medium text-sm">Local environment</div>
                    <div className="text-xs text-muted-foreground">
                      Uses a git worktree on your machine (no Docker container)
                    </div>
                  </div>
                </div>
                {environment.worktreePath && (
                  <div className="space-y-2">
                    <Label>Worktree location</Label>
                    <div className="flex items-center gap-2 p-2 rounded-md bg-zinc-900">
                      <FolderOpen className="h-4 w-4 text-muted-foreground shrink-0" />
                      <span className="text-sm font-mono truncate">{environment.worktreePath}</span>
                    </div>
                  </div>
                )}
                {environment.worktreePath && !environment.projectHome && (
                  <EnvironmentMoveSection environment={environment} onUpdate={onUpdate} />
                )}
              </div>
            )}
            <div className="space-y-2">
              <Label>Disk usage</Label>
              <EnvironmentDiskUsageBreakdown environmentId={environment.id} />
            </div>
          </div>
        );
      case "defaults":
        return (
          <AgentDefaultsPane
            tier={agentSettings}
            onChange={setAgentSettings}
            tiers={tiers}
            canInherit
            enabledPlatforms={enabledPlatforms}
            catalog={modelCatalog}
            scopeLabel="this environment"
          />
        );
      case "policy": {
        const policy = agentSettings.executionPolicy ?? {};
        const updatePolicy = (
          field: "sandbox" | "approvals" | "projectResources" | "networkAccess",
          value: string,
        ) => {
          const next = { ...policy };
          if (value === "inherit") delete next[field];
          else if (field === "projectResources") next[field] = value === "on";
          else Object.assign(next, { [field]: value });
          setAgentSettings({
            ...agentSettings,
            ...(Object.keys(next).length > 0
              ? { executionPolicy: next }
              : { executionPolicy: undefined }),
          });
        };
        const updateTools = (field: "allow" | "deny", value: string) => {
          const values = value
            .split(/[\n,]/)
            .map((item) => item.trim())
            .filter(Boolean);
          const toolPolicy = {
            ...policy.toolPolicy,
            [field]: values.length > 0 ? values : undefined,
          };
          if (!toolPolicy.allow && !toolPolicy.deny)
            delete (toolPolicy as { allow?: string[] }).allow;
          const next = {
            ...policy,
            ...(toolPolicy.allow || toolPolicy.deny ? { toolPolicy } : { toolPolicy: undefined }),
          };
          setAgentSettings({ ...agentSettings, executionPolicy: next });
        };
        return (
          <div className="space-y-5">
            <p className="text-sm text-muted-foreground">
              These overrides apply to new native-agent sessions in this environment. Inherit uses
              the backend&apos;s host or container default.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Sandbox</Label>
                <Select
                  value={policy.sandbox ?? "inherit"}
                  onValueChange={(value) => updatePolicy("sandbox", value)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">Inherit</SelectItem>
                    <SelectItem value="provider">Provider sandbox</SelectItem>
                    <SelectItem value="container">Container sandbox</SelectItem>
                    <SelectItem value="none">No sandbox</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Approvals</Label>
                <Select
                  value={policy.approvals ?? "inherit"}
                  onValueChange={(value) => updatePolicy("approvals", value)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">Inherit</SelectItem>
                    <SelectItem value="ask">Ask</SelectItem>
                    <SelectItem value="auto-approve">Auto-approve</SelectItem>
                    <SelectItem value="deny">Deny</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Project resources</Label>
                <Select
                  value={
                    policy.projectResources === undefined
                      ? "inherit"
                      : policy.projectResources
                        ? "on"
                        : "off"
                  }
                  onValueChange={(value) => updatePolicy("projectResources", value)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">Inherit</SelectItem>
                    <SelectItem value="on">On</SelectItem>
                    <SelectItem value="off">Off</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Network</Label>
                <Select
                  value={policy.networkAccess ?? "inherit"}
                  onValueChange={(value) => updatePolicy("networkAccess", value)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">Inherit</SelectItem>
                    <SelectItem value="restricted">Restricted</SelectItem>
                    <SelectItem value="full">Full</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="policy-tools-allow">Allowed tools</Label>
                <Textarea
                  id="policy-tools-allow"
                  value={(policy.toolPolicy?.allow ?? []).join("\n")}
                  onChange={(event) => updateTools("allow", event.target.value)}
                  placeholder="One tool name per line"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="policy-tools-deny">Denied tools</Label>
                <Textarea
                  id="policy-tools-deny"
                  value={(policy.toolPolicy?.deny ?? []).join("\n")}
                  onChange={(event) => updateTools("deny", event.target.value)}
                  placeholder="One tool name per line"
                />
              </div>
            </div>
          </div>
        );
      }
      case "claude":
      case "codex":
      case "cursor":
      case "grok":
      case "opencode":
        return (
          <AgentPlatformPane
            platform={section}
            tier={agentSettings}
            onChange={setAgentSettings}
            tiers={tiers}
            canInherit
            tmuxModeEnabled={isTmuxModeEnabled(config.global)}
            catalog={modelCatalog}
          />
        );
      case "network":
        return (
          <div className="space-y-4">
            {environment.environmentType !== "local" && environment.containerId ? (
              <>
                <EnvironmentAgentToolsStatus />
                <EnvironmentNetworkPolicyStatus environmentId={environment.id} />
              </>
            ) : null}
            <div className="flex items-center gap-2 p-3 rounded-md bg-zinc-800 border border-zinc-700">
              {isFullAccess ? (
                <>
                  <Globe className="h-4 w-4 text-blue-500 shrink-0" />
                  <div>
                    <div className="font-medium text-sm">Full network access</div>
                    <div className="text-xs text-muted-foreground">
                      Unrestricted internet access. Whitelist does not apply.
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <Shield className="h-4 w-4 text-success shrink-0" />
                  <div>
                    <div className="font-medium text-sm">Restricted network access</div>
                    <div className="text-xs text-muted-foreground">
                      Only whitelisted domains are accessible.
                    </div>
                  </div>
                </>
              )}
            </div>
            {!isFullAccess && (
              <>
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <Label>Use global defaults</Label>
                    <p className="text-xs text-muted-foreground">Use default allowed domains</p>
                  </div>
                  <Switch checked={useGlobalDefaults} onCheckedChange={setUseGlobalDefaults} />
                </div>
                <div className="space-y-2">
                  <Label>Allowed domains</Label>
                  <p className="text-xs text-muted-foreground">{ALLOWLIST_ENTRY_HINT}</p>
                  <p className="text-xs text-muted-foreground">{ALLOWLIST_RESIDUAL_RISK}</p>
                  <Textarea
                    value={customDomains}
                    onChange={handleDomainsChange}
                    disabled={useGlobalDefaults}
                    placeholder={"github.com\nregistry.npmjs.org\napi.anthropic.com"}
                    rows={8}
                    className={`font-mono text-sm ${domainErrors.length > 0 ? "border-failure/60" : ""} ${useGlobalDefaults ? "opacity-50" : ""}`}
                  />
                </div>
                {domainErrors.length > 0 && (
                  <div className="text-sm text-failure space-y-1">
                    {domainErrors.map((error, i) => (
                      <div key={i} className="flex items-center gap-1">
                        <XCircle className="h-3 w-3" />
                        {error}
                      </div>
                    ))}
                  </div>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleTestDomains}
                  disabled={isTesting || domainErrors.length > 0 || useGlobalDefaults}
                >
                  {isTesting ? (
                    <>
                      <Loader2 className="mr-2 h-3 w-3 animate-spin" />
                      Testing...
                    </>
                  ) : (
                    "Test DNS resolution"
                  )}
                </Button>
                {testResults && (
                  <div className="border border-zinc-700 rounded-md p-3 space-y-2 text-sm max-h-32 overflow-y-auto">
                    <div className="font-medium">DNS test results:</div>
                    {testResults.map((result, i) => (
                      <div key={i} className="flex items-start gap-2">
                        {result.resolvable ? (
                          <CheckCircle2 className="h-4 w-4 text-success mt-0.5 shrink-0" />
                        ) : result.valid ? (
                          <AlertCircle className="h-4 w-4 text-yellow-500 mt-0.5 shrink-0" />
                        ) : (
                          <XCircle className="h-4 w-4 text-failure mt-0.5 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <span className="font-mono text-xs break-all">{result.domain}</span>
                          {result.error && (
                            <span className="text-failure text-xs block">{result.error}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {environment.status === "running" && (
                  <p className="text-xs text-muted-foreground">
                    Changes will be applied to the running container immediately.
                  </p>
                )}
              </>
            )}
          </div>
        );
      case "container":
        return (
          <div className="space-y-4">
            {!environment.containerId ? (
              <p className="text-sm text-muted-foreground">
                This environment has no container yet. Start it to create one.
              </p>
            ) : null}
            {environment.containerId ? (
              <EnvironmentDeliveryPanel environmentId={environment.id} />
            ) : null}
            {environment.containerId && onRestart && (
              <EnvironmentRebuildSection
                environment={environment}
                dockerAvailable={dockerAvailable}
                onRestart={onRestart}
                beforeRebuild={async () => {
                  if (portMappingsChanged) {
                    await nodeBackend.updatePortMappings(environment.id, portMappings);
                  }
                }}
                onUpdate={onUpdate}
                onClose={() => onOpenChange(false)}
              />
            )}
            {environment.environmentType !== "local" && (
              <EnvironmentResourcesSection
                environmentId={environment.id}
                containerId={environment.containerId ?? null}
                dockerAvailable={dockerAvailable}
              />
            )}
            {environment.containerId && dockerAvailable ? (
              <div className="flex flex-col gap-2 rounded-md border p-3 text-sm">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-medium">Container log</p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-expanded={showContainerLog}
                    onClick={() => setShowContainerLog((value) => !value)}
                  >
                    {showContainerLog ? "Hide" : "Show"}
                  </Button>
                </div>
                {/* Mounted only while shown: hiding it releases the subscription. */}
                {showContainerLog ? (
                  <ContainerLogViewer containerId={environment.containerId} />
                ) : null}
              </div>
            ) : null}
            {environment.environmentType !== "local" && (
              <EnvironmentInputsSection
                environmentId={environment.id}
                dockerAvailable={dockerAvailable}
              />
            )}
            {environment.environmentType !== "local" && (
              <EnvironmentRecoveryCopies
                environment={environment}
                dockerAvailable={dockerAvailable}
                onUpdate={onUpdate}
                onClose={() => onOpenChange(false)}
              />
            )}
            {environment.containerId && onRestart && (
              <div className="flex flex-col gap-2 rounded-md border border-destructive/40 p-3">
                <p className="text-sm font-medium">Reset container</p>
                <p className="text-sm text-muted-foreground">
                  Starts over with a fresh clone in a new container. The current container and files
                  are kept as a recovery copy unless you choose to delete them.
                </p>
                <div>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={openResetConfirm}
                    disabled={!dockerAvailable || isResetting}
                    title={!dockerAvailable ? "Start Docker to reset this container" : undefined}
                  >
                    Reset container…
                  </Button>
                </div>
              </div>
            )}
          </div>
        );
      case "ports":
        return (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-xs text-muted-foreground">
                Expose container ports to the host machine. Changes require a container restart.
              </p>
              {!showAddPortForm && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowAddPortForm(true)}
                >
                  <Plus className="h-4 w-4 mr-1" />
                  Add port
                </Button>
              )}
            </div>
            {portMappings.length > 0 && (
              <div className="space-y-2">
                {portMappings.map((mapping, index) => (
                  <div
                    key={`port-${index}`}
                    className="flex items-center justify-between p-2 rounded-md bg-zinc-800/50 border border-zinc-700"
                  >
                    <span className="text-sm font-mono">
                      {mapping.containerPort}:
                      {mapping.hostPortMode === "auto" ? "auto" : mapping.hostPort}/
                      {mapping.protocol}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => handleRemovePortMapping(index)}
                      aria-label="Remove port mapping"
                      className="h-7 w-7"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
            {portError && (
              <div className="flex items-center gap-2 p-2 rounded-md bg-destructive/10 text-failure text-sm">
                <XCircle className="h-4 w-4 shrink-0" />
                <span>{portError}</span>
              </div>
            )}
            {portMappings.length === 0 && !showAddPortForm && (
              <p className="text-sm text-muted-foreground">
                No port mappings configured. Click "Add port" to expose a container port.
              </p>
            )}
            {portMappingsChanged && environment.containerId && (
              <div className="flex items-center gap-2 p-2 rounded-md bg-yellow-500/10 text-yellow-700 dark:text-yellow-400 text-sm">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>
                  Saved port changes apply when this container is rebuilt. The current container
                  keeps its ports until then.
                </span>
              </div>
            )}
            {showAddPortForm && (
              <div className="space-y-3 p-3 rounded-md border border-zinc-700">
                <p className="text-sm font-medium">Add port mapping</p>
                <div className="space-y-2">
                  <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                    <Input
                      type="number"
                      placeholder="Container"
                      value={newPortMapping.containerPort}
                      onChange={(e) =>
                        setNewPortMapping({
                          ...newPortMapping,
                          containerPort: parseInt(e.target.value) || 0,
                        })
                      }
                      className="text-sm"
                      min={1}
                      max={65535}
                    />
                    <span className="text-muted-foreground">:</span>
                    <Input
                      type="number"
                      placeholder="Host"
                      aria-label="Host port"
                      disabled={newPortMapping.hostPortMode === "auto"}
                      value={newPortMapping.hostPortMode === "auto" ? "" : newPortMapping.hostPort}
                      onChange={(e) =>
                        setNewPortMapping({
                          ...newPortMapping,
                          hostPort: parseInt(e.target.value) || 0,
                        })
                      }
                      className="text-sm"
                      min={1}
                      max={65535}
                    />
                  </div>
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={newPortMapping.hostPortMode === "auto"}
                      onChange={(event) =>
                        setNewPortMapping(
                          event.target.checked
                            ? { ...newPortMapping, hostPort: 0, hostPortMode: "auto" }
                            : {
                                containerPort: newPortMapping.containerPort,
                                hostPort: newPortMapping.containerPort,
                                protocol: newPortMapping.protocol,
                              },
                        )
                      }
                    />
                    Let Docker choose a free host port (environments never collide; preview tabs
                    follow it)
                  </label>
                  {environment.entryPort === newPortMapping.containerPort &&
                    newPortMapping.protocol === "tcp" && (
                      <p className="text-xs text-muted-foreground">
                        This is the entry port. An explicit mapping replaces its automatic
                        publication.
                      </p>
                    )}
                  <Select
                    value={newPortMapping.protocol}
                    onValueChange={(value: PortProtocol) =>
                      setNewPortMapping({ ...newPortMapping, protocol: value })
                    }
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="tcp">TCP</SelectItem>
                      <SelectItem value="udp">UDP</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowAddPortForm(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={handleAddPortMapping}
                    disabled={
                      newPortMapping.containerPort < 1 ||
                      (newPortMapping.hostPortMode !== "auto" && newPortMapping.hostPort < 1)
                    }
                  >
                    Add
                  </Button>
                </div>
              </div>
            )}
          </div>
        );
      case "previews":
        return (
          <EnvironmentPreviewServices
            environment={environment}
            onAddPortMapping={
              isLocalEnvironment
                ? undefined
                : (containerPort) => {
                    if (
                      portMappings.some(
                        (mapping) =>
                          mapping.containerPort === containerPort && mapping.protocol === "tcp",
                      )
                    )
                      return;
                    setPortMappings([
                      ...portMappings,
                      { containerPort, hostPort: 0, protocol: "tcp", hostPortMode: "auto" },
                    ]);
                    toast.info(
                      `Port ${containerPort} will be published when the container is next rebuilt.`,
                    );
                  }
            }
          />
        );
      case "extensions": {
        const activeCatalog =
          extensionCatalogs.find((catalog) => catalog.agent === activeExtensionAgent) ??
          extensionCatalogs[0];
        return (
          <div className="space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <SettingsSectionHeader title="Agent extensions">
                Effective MCP servers, plugins, and skills for this environment. Refreshing
                health-checks Claude&apos;s approved MCP servers, which starts each one.
              </SettingsSectionHeader>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadExtensions({ refresh: true })}
                disabled={isLoadingExtensions}
              >
                {isLoadingExtensions ? (
                  <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="mr-2 h-3.5 w-3.5" />
                )}
                Refresh
              </Button>
            </div>
            {extensionsError && (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-failure">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{extensionsError}</span>
              </div>
            )}
            <Tabs
              value={activeExtensionAgent}
              onValueChange={(value) => setActiveExtensionAgent(value as backend.AgentExtensionId)}
            >
              <TabsList
                variant="pill"
                aria-label="Agent extensions"
                className="w-full flex-wrap sm:w-fit"
              >
                {AGENT_ORDER.map((agent) => (
                  <TabsTrigger
                    key={agent}
                    value={agent}
                    className="min-w-0 gap-2 px-4 text-xs sm:min-w-32"
                  >
                    <AgentExtensionIcon agent={agent} className="h-4 w-4" />
                    {AGENT_EXTENSION_COPY[agent].label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            {!hasLoadedExtensions ? (
              <div className="flex items-center gap-2 rounded-lg border border-zinc-800 px-4 py-8 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Reading each agent's configuration…
              </div>
            ) : (
              <div>
                {activeCatalog && (
                  /* Keyed on the environment alone: keying on the agent too
                     would remount on every tab switch, discarding each
                     provider's scan and the skill the user had selected. */
                  <AgentExtensionSection
                    key={environment.id}
                    catalog={activeCatalog}
                    environmentId={environment.id}
                    canRevealSkills={isLocalEnvironment}
                    {...(!isLocalEnvironment && environment.containerId
                      ? { onRebuild: () => setSectionJump((count) => count + 1) }
                      : {})}
                  />
                )}
              </div>
            )}
          </div>
        );
      }
      default:
        return null;
    }
  };

  return (
    <>
      <FullscreenSettingsLayout
        open={open}
        onOpenChange={onOpenChange}
        title="Environment settings"
        menuItems={menuItems}
        defaultSection={sectionJump > 0 ? "container" : initialSection}
        sectionRequest={(sectionRequest ?? 0) + sectionJump}
        headerActions={
          <>
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button onClick={handleSave} disabled={isSaving || hasErrors}>
              {isSaving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                "Save changes"
              )}
            </Button>
          </>
        }
      >
        {(section) => (
          <SettingsPageLayout
            title={menuItems.find((item) => item.id === section)?.label}
            width={section === "defaults" || section === "extensions" ? "wide" : "default"}
          >
            {renderSection(section)}
          </SettingsPageLayout>
        )}
      </FullscreenSettingsLayout>

      {/* Explicit destructive reset confirmation */}
      <AlertDialog
        open={showResetConfirm}
        onOpenChange={(next) => {
          if (!isResetting) setShowResetConfirm(next);
        }}
      >
        <AlertDialogContent className={Z_FULLSCREEN_DIALOG} overlayClassName={Z_FULLSCREEN_DIALOG}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {keepResetCopy
                ? "Reset container and keep a recovery copy?"
                : "Reset container and delete its files?"}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                {keepResetCopy ? (
                  <p>
                    The current container and its files are stopped and kept as a recovery copy you
                    can restore or delete later from these settings.
                  </p>
                ) : (
                  <p>{LEGACY_CONTAINER_DISCARD_WARNING}</p>
                )}
                <p className="text-sm">
                  All running processes stop. A new container is created with the saved settings,
                  the repository is cloned again and setup runs from the start.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={keepResetCopy}
              onChange={(event) => setKeepResetCopy(event.target.checked)}
              disabled={isResetting}
            />
            <span>Keep the current container and files as a recovery copy.</span>
          </label>
          {!keepResetCopy ? (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={resetAcknowledged}
                onChange={(event) => setResetAcknowledged(event.target.checked)}
                disabled={isResetting}
              />
              <span>I understand this permanently deletes the container&apos;s local files.</span>
            </label>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isResetting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(event) => {
                event.preventDefault();
                void handleResetContainer();
              }}
              disabled={isResetting || !dockerAvailable || (!keepResetCopy && !resetAcknowledged)}
              title={!dockerAvailable ? "Start Docker to reset this container" : undefined}
            >
              {isResetting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Resetting...
                </>
              ) : keepResetCopy ? (
                "Reset and keep a copy"
              ) : (
                "Delete files and reset"
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
