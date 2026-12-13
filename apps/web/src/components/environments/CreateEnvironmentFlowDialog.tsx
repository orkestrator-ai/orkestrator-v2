import {
  effectiveClaudeNativeBackend,
  isTmuxModeEnabled,
  type AgentSettingsTier,
} from "@orkestrator/protocol/agent-settings";
import { resolveStartupLaunchFromSettings } from "@orkestrator/protocol/startup-launch";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { GitHubCredentialStatus } from "@/lib/backend";
import type { CreateFeatureBuildInput } from "@orkestrator/protocol/feature-build";
import { resolveAgentModeSettings } from "@/lib/build-pipeline-agent";
import { agentSettingsTiers } from "@/lib/agent-settings";
import { activateFeatureBuildEnvironment } from "@/lib/feature-build-activation";
import { armStartupAgentTabActivation } from "@/lib/pane-layout-authoritative";
import { useClaudeOptionsStore, useConfigStore, useProjectStore, useUIStore } from "@/stores";
import type { AppConfig, Environment, EnvironmentType } from "@/types";
import { CreateEnvironmentDialog, type ClaudeOptions } from "./CreateEnvironmentDialog";
import { preloadLaunchViews } from "@/components/native-agent/LazyLaunchPromptPending";
import {
  useCreateEnvironmentMachines,
  type CreateEnvironmentMachine,
} from "./create-environment-machines";
import {
  DockerAvailabilityProvider,
  useDockerAvailability,
  useDockerAvailabilityReady,
  useDockerCheckFailed,
  useDockerNotReadyState,
} from "@/contexts/DockerAvailabilityContext";
import { useCreateEnvironmentTarget } from "./useCreateEnvironmentTarget";
import { useEnvironmentActions } from "@/hooks";
import { useLocalEnvironmentAvailable } from "@/hooks/useLocalEnvironmentAvailable";
import { createLogger, formatLogError } from "@/lib/logger";
import { startEnvironmentInBackground } from "./start-environment-in-background";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import {
  useStartupActionsAllowed,
  warnStartupActionsBlocked,
} from "@/contexts/StartupStatusContext";
import { dockerReadinessHint, warnDockerNotReady } from "@/lib/docker-readiness";
import {
  NodeScopeProvider,
  useScopesWithCommandFallback,
  WindowScopeProvider,
} from "@/lib/node-scope/providers";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { noteNodeSelectionRecents } from "@/stores/windowSelectionStore";
import { sameNodeSelection } from "@/lib/node-scope/window-scope";
import { holdInTreeScope } from "@/lib/federation/in-tree-scopes";
import { useAppDialogStore } from "@/stores/appDialogStore";
import {
  addPendingEnvironmentCreate,
  recordFailedEnvironmentCreate,
  removePendingEnvironmentCreate,
  noteEnvironmentCreateConfiguring,
  setEnvironmentCreateNotice,
  useEnvironmentCreateStore,
  type EnvironmentCreateNotice,
} from "@/stores/environmentCreateStore";
import type {
  BackgroundCreate,
  CreateEnvironmentDraft,
  SubmittedEnvironmentDraft,
} from "./create-environment-background";

const log = createLogger("web.environment");

interface CreateEnvironmentFlowDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  projectName?: string;
}

/**
 * A create that is waiting for the user to answer the GitHub credential warning.
 *
 * It carries the work rather than the form it came from, because two different
 * forms reach it now: creating a plain environment, and starting a feature
 * build. Both clone the repository, so both deserve the same warning.
 */
interface PendingGitHubCredentialWarning {
  target: CredentialTarget;
  environmentType: EnvironmentType;
  create: () => Promise<boolean>;
  status: GitHubCredentialStatus | null;
  resolve: (created: boolean) => void;
  settled: boolean;
  creating: boolean;
}

interface CredentialTarget {
  scope: NodeScope;
  projectId: string | null;
}

interface PendingGitHubCredentialPreflight {
  target: CredentialTarget;
  cancel: () => void;
}

const PREFLIGHT_CANCELLED = Symbol("preflight-cancelled");

export { startEnvironmentInBackground };

export function resolveEnvironmentCreateRequest(options: ClaudeOptions) {
  const initialPromptForNaming = options.initialPrompt.trim();
  return {
    name: options.environmentName || undefined,
    networkAccessMode: options.networkAccessMode,
    initialPrompt: options.initialPrompt || undefined,
    portMappings: options.portMappings.length > 0 ? options.portMappings : undefined,
    environmentType: options.environmentType,
    namingPrompt:
      !options.environmentName.trim() && initialPromptForNaming
        ? initialPromptForNaming
        : undefined,
    worktreeBaseDir:
      options.environmentType === "local" ? options.worktreeBaseDir || undefined : undefined,
    // Only a local worktree is pinned: a container clones from the remote, so
    // its base is still resolved inside the container.
    launchBase: options.environmentType === "local" ? options.launchBase : undefined,
  };
}

/**
 * Unlike a build pipeline, the create dialog forwards the modes the user picked
 * instead of forcing native. Cursor is the exception: the shared helper always
 * pins it to its sole supported SDK mode.
 */
export function resolveEnvironmentAgentSettings(options: ClaudeOptions): AgentSettingsTier {
  return resolveAgentModeSettings(options.agentType, options);
}

export function resolveEnvironmentAgentLaunchSettings(options: ClaudeOptions) {
  return {
    pendingAgentLaunch: options.launchAgent,
    initialAgentModel: options.launchAgent ? options.model : undefined,
    initialReasoningEffort: options.launchAgent ? options.reasoningEffort : undefined,
    initialFastMode: options.launchAgent ? options.fastMode : undefined,
    initialPromptAttachments: options.launchAgent ? options.initialPromptAttachments : undefined,
    // A deferred native turn reads the mode when it sends its first request.
    interactionMode: options.interactionMode,
  };
}

/**
 * What a container without GitHub access is told: in the "Create anyway"
 * warning of a feature build, and on the row of an environment created
 * without it (ui-performance 2006, FB-6).
 */
export function githubCredentialWarning(
  status: GitHubCredentialStatus | null,
): EnvironmentCreateNotice {
  const source = status?.source;
  return {
    title:
      source === "none"
        ? "This container will have no GitHub access"
        : source === "host-cli"
          ? "No GitHub CLI credentials found"
          : source === "pat"
            ? "No GitHub token configured"
            : "GitHub credentials could not be verified",
    description:
      source === "none"
        ? "Containers get no GitHub credential unless you choose one, so private repositories will not clone, and the agent cannot push or open pull requests. Choose one under GitHub access for containers in Settings → Version control."
        : source === "host-cli"
          ? "Orkestrator could not read an active GitHub CLI login from the host running Orkestrator. Private repositories will not clone until you sign in to GitHub or choose a personal access token under GitHub access for containers in Settings → Version control."
          : source === "pat"
            ? "Containers are set to use a personal access token, but no token is stored. Private repositories will not clone until you add a token in Settings → Version control."
            : "Orkestrator could not confirm that GitHub credentials are available. Private repositories may fail to clone.",
  };
}

/**
 * A create that failed before its environment existed: the form reopens on
 * the same machine and project with what was submitted and the error. When a
 * form or another dialog is already open, the failure waits for the next form
 * on that project instead of replacing it; the create's own toast reports it.
 */
function reopenAfterFailedCreate(
  nodeId: NodeScope["nodeId"],
  projectId: string,
  draft: CreateEnvironmentDraft,
  error: string,
): void {
  recordFailedEnvironmentCreate({ nodeId, projectId, draft, error });
  const dialogs = useAppDialogStore.getState();
  if (useEnvironmentCreateStore.getState().openDialogs > 0 || dialogs.request !== null) return;
  dialogs.open({ kind: "create-environment", nodeId, projectId });
}

export function usesNativeStartupAgentTab(
  config: Pick<AppConfig, "global" | "repositories">,
  projectId: string,
  agentSettings: AgentSettingsTier,
): boolean {
  const launch = resolveStartupLaunchFromSettings(
    agentSettingsTiers(config, projectId, { agentSettings }),
  );
  const backend = effectiveClaudeNativeBackend(
    launch.claudeNativeBackend,
    isTmuxModeEnabled(config.global),
  );
  return launch.mode === "native" && !(launch.agent === "claude" && backend === "tmux");
}

/**
 * The New Environment dialog: one window-level dialog that stays mounted while
 * the header's machine dropdown changes the machine it creates on.
 *
 * It opens aimed at the node scope it renders in (the origin: the command
 * node's, or the machine a caller aimed it at, see `AppDialogHost`). Another
 * machine is prepared in the background (`useCreateEnvironmentTarget`) while
 * the form stays as it is; then only the scope under the form changes, so the
 * create, its settings and its start go to that machine. Nothing is selected
 * or shown until the environment exists.
 */
export function CreateEnvironmentFlowDialog({
  open,
  onOpenChange,
  projectId,
  projectName,
}: CreateEnvironmentFlowDialogProps) {
  const { windowScope, scope: origin } = useScopesWithCommandFallback();
  const originDockerAvailable = useDockerAvailability();
  const originDockerReady = useDockerAvailabilityReady();
  const originDockerCheckFailed = useDockerCheckFailed();
  const machines = useCreateEnvironmentMachines(open ? projectId : null);
  const { target, originAvailable, dockerAvailable, selectedKey, switchingTo, select } =
    useCreateEnvironmentTarget({
      open,
      machines,
    });

  // Keep the draft mounted even if its opening scope closes. Until the user
  // picks a replacement, no project can be submitted on the presentation scope.
  const targetScope = target?.scope ?? (originAvailable ? origin : windowScope.commandScope());
  const targetProjectId = target?.projectId ?? (originAvailable ? projectId : null);
  // The same tree for every target: a different one would remount the form.
  return (
    <WindowScopeProvider windowScope={windowScope}>
      <NodeScopeProvider scope={targetScope}>
        <DockerAvailabilityProvider
          available={target ? dockerAvailable : originAvailable && originDockerAvailable}
          ready={target ? true : originDockerReady}
          checkFailed={!target && originDockerCheckFailed}
        >
          <CreateEnvironmentFlow
            open={open}
            onOpenChange={onOpenChange}
            projectId={targetProjectId}
            projectName={target ? undefined : projectName}
            origin={origin}
            originProjectId={projectId}
            machines={originAvailable ? machines : machines.filter((machine) => !machine.current)}
            selectedMachineKey={selectedKey}
            switchingTo={switchingTo}
            onSelectMachine={select}
          />
        </DockerAvailabilityProvider>
      </NodeScopeProvider>
    </WindowScopeProvider>
  );
}

interface CreateEnvironmentFlowProps extends CreateEnvironmentFlowDialogProps {
  origin: NodeScope;
  originProjectId: string | null;
  machines: readonly CreateEnvironmentMachine[];
  selectedMachineKey: string | null;
  switchingTo: string | null;
  onSelectMachine: (machine: CreateEnvironmentMachine) => void;
}

/**
 * Brings the window's central region to another machine that is about to show
 * what was created there; its selection follows on that machine's scope.
 */
function holdCreatedOn(scope: NodeScope): void {
  if (scope.role === "leaf") useRemoteWorkspaceStore.getState().hold(scope.nodeId);
}

/**
 * The shared create/configure/start workflow on the machine of the node scope
 * it renders in, the same for every project entry point.
 */
function CreateEnvironmentFlow({
  open,
  onOpenChange,
  projectId,
  projectName: providedProjectName,
  origin,
  originProjectId,
  machines,
  selectedMachineKey,
  switchingTo,
  onSelectMachine,
}: CreateEnvironmentFlowProps) {
  const nodeBackend = useScopeBackend();
  // The node the environment is created on: its activation and selection
  // belong to that node, never to the window's command node.
  const { scope, windowScope } = useScopesWithCommandFallback();
  const { createEnvironment, updateEnvironment, startEnvironment } = useEnvironmentActions({
    listenForRenameEvents: false,
  });
  const dockerAvailable = useDockerAvailability();
  const dockerState = useDockerNotReadyState();
  const startupActionsAllowed = useStartupActionsAllowed();
  const [isCreating, setIsCreating] = useState(false);
  // What the busy button is doing, so a slow step reads as a named step.
  const [createStage, setCreateStage] = useState<string | null>(null);
  const [pendingCredentialWarning, setPendingCredentialWarning] =
    useState<PendingGitHubCredentialWarning | null>(null);
  const mountedRef = useRef(true);
  const dockerStateRef = useRef(dockerState);
  const startupActionsAllowedRef = useRef(startupActionsAllowed);
  const currentCredentialTarget = useRef<CredentialTarget | null>(null);
  const activePreflightRef = useRef<PendingGitHubCredentialPreflight | null>(null);
  const pendingCredentialWarningRef = useRef<PendingGitHubCredentialWarning | null>(null);
  const setOptions = useClaudeOptionsStore((state) => state.setOptions);
  const config = useConfigStore((state) => state.config);
  const storedProjectName = useProjectStore((state) =>
    projectId ? state.projects.find((project) => project.id === projectId)?.name : undefined,
  );
  const hasLocalCheckout = useLocalEnvironmentAvailable(projectId);
  const localEnvironmentAvailable = projectId === null ? false : hasLocalCheckout;
  const localEnvironmentAvailableRef = useRef(localEnvironmentAvailable);
  // Read after the credential preflight's await, so they track the latest commit.
  useLayoutEffect(() => {
    dockerStateRef.current = dockerState;
    startupActionsAllowedRef.current = startupActionsAllowed;
    localEnvironmentAvailableRef.current = localEnvironmentAvailable;
  }, [dockerState, startupActionsAllowed, localEnvironmentAvailable]);
  const projectName = providedProjectName ?? storedProjectName;
  const setProjectCollapsed = useUIStore((state) => state.setProjectCollapsed);
  const selectProjectAndEnvironment = useUIStore((state) => state.selectProjectAndEnvironment);

  const settleCredentialWarning = useCallback(
    (pending: PendingGitHubCredentialWarning, result: { created: boolean }) => {
      if (pending.settled) return;
      pending.settled = true;
      if (pendingCredentialWarningRef.current === pending) {
        pendingCredentialWarningRef.current = null;
        if (mountedRef.current) setPendingCredentialWarning(null);
      }
      pending.resolve(result.created);
    },
    [],
  );

  const cancelPendingCredentialFlow = useCallback(() => {
    const preflight = activePreflightRef.current;
    activePreflightRef.current = null;
    preflight?.cancel();

    const warning = pendingCredentialWarningRef.current;
    const cancellableWarning = warning && !warning.creating ? warning : null;
    if (cancellableWarning) {
      settleCredentialWarning(cancellableWarning, { created: false });
    }

    if (mountedRef.current && (preflight || cancellableWarning)) {
      setIsCreating(false);
      setCreateStage(null);
    }
  }, [settleCredentialWarning]);

  const canCreateEnvironment = useCallback((environmentType: EnvironmentType): boolean => {
    const dockerState = environmentType === "containerized" ? dockerStateRef.current : null;
    if (dockerState) {
      warnDockerNotReady(dockerState, "Choose a local worktree environment or start Docker.");
      return false;
    }
    if (environmentType === "local" && !startupActionsAllowedRef.current) {
      warnStartupActionsBlocked();
      return false;
    }
    if (environmentType === "local" && !localEnvironmentAvailableRef.current) {
      toast.warning("Local worktrees are unavailable", {
        description: "Add a local checkout for this project before creating a local environment.",
      });
      return false;
    }
    return true;
  }, []);

  useEffect(() => {
    if (!open) cancelPendingCredentialFlow();
  }, [cancelPendingCredentialFlow, open]);

  // The views the launch shows next, so the prompt is drawn without a loading step.
  useEffect(() => {
    if (open) preloadLaunchViews();
  }, [open]);

  useEffect(() => {
    if (!dockerAvailable) cancelPendingCredentialFlow();
  }, [cancelPendingCredentialFlow, dockerAvailable]);

  useLayoutEffect(() => {
    const target = open ? { scope, projectId } : null;
    currentCredentialTarget.current = target;
    return () => {
      currentCredentialTarget.current = null;
      cancelPendingCredentialFlow();
    };
  }, [cancelPendingCredentialFlow, open, projectId, scope]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelPendingCredentialFlow();
    };
  }, [cancelPendingCredentialFlow]);

  /**
   * Creates the environment after the form has closed (ui-performance 2006,
   * FB-6). A "Creating…" row stands in for it until the backend answers; the
   * real row replaces it on success. A failure before the environment exists
   * reopens the form with the draft and the error. Settles true only once the
   * environment exists and is configured; never rejects.
   *
   * The GitHub credential check runs beside the create instead of holding the
   * form: a container without access still works for a public repository, so
   * the warning is shown on the new environment's row.
   */
  const createInBackground = async (
    options: ClaudeOptions,
    projectId: string,
    promptDraft?: SubmittedEnvironmentDraft,
  ): Promise<boolean> => {
    const createScope = scope;
    const selectionAtSubmit = windowScope.selection.get();
    // The form's own pin on another machine ends when it closes; this keeps
    // that machine's scope open until the create has settled.
    const hold =
      createScope.role === "leaf"
        ? holdInTreeScope(createScope.nodeId, { windowScope, pin: true })
        : null;
    const request = resolveEnvironmentCreateRequest(options);
    const agentSettings = resolveEnvironmentAgentSettings(options);
    const launchSettings = resolveEnvironmentAgentLaunchSettings(options);
    const attachments = launchSettings.initialPromptAttachments;
    const hasAttachments = Boolean(attachments?.length);
    const started = performance.now();
    const placeholderId = addPendingEnvironmentCreate({
      nodeId: createScope.nodeId,
      projectId,
      name: options.environmentName.trim(),
      environmentType: options.environmentType,
    });
    setProjectCollapsed(projectId, false);
    const credentialCheck =
      options.environmentType === "containerized"
        ? nodeBackend.getContainerGitHubCredentialStatus().then(
            (status) => ({ status }),
            (error: unknown) => ({ status: null, error }),
          )
        : null;
    let environment: Environment;
    try {
      // Agent settings and the launch go with the create (one round trip).
      environment = await createEnvironment(
        projectId,
        request.name,
        request.networkAccessMode,
        request.initialPrompt,
        request.portMappings,
        request.environmentType,
        request.namingPrompt,
        undefined,
        request.worktreeBaseDir,
        request.launchBase,
        {
          agentSettings,
          interactionMode: hasAttachments ? undefined : launchSettings.interactionMode,
          pendingAgentLaunch: hasAttachments ? false : launchSettings.pendingAgentLaunch,
          initialAgentModel: launchSettings.initialAgentModel,
          initialReasoningEffort: launchSettings.initialReasoningEffort,
          initialFastMode: launchSettings.initialFastMode,
        },
      );
    } catch (error) {
      removePendingEnvironmentCreate(placeholderId);
      hold?.release();
      log.error("create.failed", { error: formatLogError(error) });
      reopenAfterFailedCreate(
        createScope.nodeId,
        projectId,
        { options, promptDraft },
        error instanceof Error ? error.message : String(error),
      );
      return false;
    }
    const createdAt = performance.now();
    if (credentialCheck) {
      void credentialCheck.then((result) => {
        if ("error" in result) {
          log.error("github-credential.check-failed", { error: formatLogError(result.error) });
        }
        if (!result.status?.available) {
          setEnvironmentCreateNotice(environment.id, githubCredentialWarning(result.status));
        }
      });
    }

    try {
      let configuredEnvironment = environment;
      let setupMs = 0;
      // Older nodes ignore promptLaunch and return a stopped environment with
      // no mode. Complete that same create, without ever resending it.
      if (hasAttachments || (launchSettings.interactionMode && !environment.interactionMode)) {
        noteEnvironmentCreateConfiguring(placeholderId, environment.id);
        // Install the launch intent with its attachments and mode in one write.
        // A rejected setup write leaves the persisted launch disarmed.
        const setupStarted = performance.now();
        configuredEnvironment = await nodeBackend.updateEnvironmentAgentSettings(
          environment.id,
          undefined,
          launchSettings.pendingAgentLaunch || undefined,
          launchSettings.initialAgentModel,
          launchSettings.initialReasoningEffort,
          attachments?.length ? attachments : undefined,
          launchSettings.initialFastMode,
          launchSettings.interactionMode,
        );
        setupMs = Math.round(performance.now() - setupStarted);
        updateEnvironment(environment.id, configuredEnvironment);
      }
      if (
        launchSettings.interactionMode &&
        configuredEnvironment.interactionMode !== launchSettings.interactionMode
      ) {
        throw new Error(
          "This node could not save the selected interaction mode. The environment was created and left stopped. Update the node before creating a Task or Interactive environment.",
        );
      }
      if (
        launchSettings.pendingAgentLaunch &&
        usesNativeStartupAgentTab(config, projectId, agentSettings)
      ) {
        armStartupAgentTabActivation(configuredEnvironment.id, createScope);
      }

      setOptions(configuredEnvironment.id, {
        launchAgent: options.launchAgent,
        agentType: options.agentType,
        initialPrompt: options.initialPrompt,
        initialPromptAttachments: options.initialPromptAttachments,
        // Mirror the backend write above: a one-shot model only means anything
        // for a launch, and storing it when `launchAgent` is false would leave a
        // stale model in the transient options store for the next reader.
        model: options.launchAgent ? options.model : undefined,
        reasoningEffort: options.launchAgent ? options.reasoningEffort : undefined,
        fastMode: options.launchAgent ? options.fastMode : undefined,
      });

      // Moving to the new environment is only right while the user is still
      // where they submitted from; going elsewhere meanwhile wins.
      if (sameNodeSelection(windowScope.selection.get(), selectionAtSubmit)) {
        holdCreatedOn(createScope);
        selectProjectAndEnvironment(projectId, configuredEnvironment.id);
        if (createScope.role === "leaf") {
          noteNodeSelectionRecents({
            nodeId: createScope.nodeId,
            projectId,
            environmentId: configuredEnvironment.id,
          });
        }
      }

      removePendingEnvironmentCreate(placeholderId);
      log.info("create.completed", {
        environmentId: environment.id,
        createMs: Math.round(createdAt - started),
        setupMs,
        durationMs: Math.round(performance.now() - started),
      });
      startEnvironmentInBackground(
        startEnvironment,
        configuredEnvironment.id,
        options.initialPrompt,
      );

      return true;
    } catch (error) {
      // The environment exists, so the form is not reopened: a retry would
      // create a second one. It stays stopped for the user to fix or delete.
      log.error("create.failed", { error: formatLogError(error) });
      toast.error("The environment was created but not set up", {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      removePendingEnvironmentCreate(placeholderId);
      hold?.release();
    }
  };

  /**
   * Runs the create behind the GitHub credential check.
   *
   * Local worktrees skip it: they reuse the host checkout rather than cloning,
   * so a missing credential cannot stop them. A container clones, and a private
   * repository that fails to clone leaves a broken environment behind, so the
   * warning happens before any of it is created.
   */
  const withGitHubCredentialPreflight = async (
    environmentType: EnvironmentType,
    create: () => Promise<boolean>,
  ): Promise<boolean> => {
    const target = currentCredentialTarget.current;
    if (!target || !projectId || scope.disposed || !canCreateEnvironment(environmentType))
      return false;
    if (environmentType === "local") return create();

    cancelPendingCredentialFlow();
    let cancelPreflight!: () => void;
    const cancelled = new Promise<typeof PREFLIGHT_CANCELLED>((resolve) => {
      cancelPreflight = () => resolve(PREFLIGHT_CANCELLED);
    });
    const preflight: PendingGitHubCredentialPreflight = {
      target,
      cancel: cancelPreflight,
    };
    activePreflightRef.current = preflight;
    setIsCreating(true);
    setCreateStage("Checking GitHub access…");
    const result = await Promise.race([
      nodeBackend.getContainerGitHubCredentialStatus().then(
        (status) => ({ status }),
        (error: unknown) => ({ error }),
      ),
      cancelled,
    ]);

    if (activePreflightRef.current !== preflight) return false;
    activePreflightRef.current = null;
    // Every way out that does not enter `create()` hands the button back,
    // unless a newer preflight has already taken it over.
    const releaseBusy = () => {
      if (!mountedRef.current || activePreflightRef.current !== null) return;
      setIsCreating(false);
      setCreateStage(null);
    };
    if (result === PREFLIGHT_CANCELLED) {
      releaseBusy();
      return false;
    }
    if (
      !mountedRef.current ||
      scope.disposed ||
      currentCredentialTarget.current !== preflight.target
    ) {
      releaseBusy();
      return false;
    }
    releaseBusy();
    if (!canCreateEnvironment(environmentType)) return false;

    const status = "status" in result ? result.status : null;
    if ("error" in result) {
      log.error("github-credential.check-failed", { error: formatLogError(result.error) });
    }

    if (status?.available) return create();

    return new Promise<boolean>((resolve) => {
      const pending: PendingGitHubCredentialWarning = {
        target,
        environmentType,
        create,
        status,
        resolve,
        settled: false,
        creating: false,
      };
      pendingCredentialWarningRef.current = pending;
      setPendingCredentialWarning(pending);
    });
  };

  /** Closes the form at once; the create carries on behind a "Creating…" row. */
  const handleCreate = async (options: ClaudeOptions): Promise<boolean | BackgroundCreate> => {
    if (!projectId || scope.disposed || !canCreateEnvironment(options.environmentType)) {
      return false;
    }
    cancelPendingCredentialFlow();
    return { start: (promptDraft) => createInBackground(options, projectId, promptDraft) };
  };

  /**
   * Starts a feature build.
   *
   * One backend call does all of it — ticket, environment, pipeline — and the
   * backend also publishes the build tab, so there is nothing for this dialog
   * to open or poll afterwards. Selecting the project is the only local step,
   * and it is presentation.
   */
  const performFeatureBuild = async (input: CreateFeatureBuildInput): Promise<boolean> => {
    if (!projectId) return false;
    setIsCreating(true);
    setCreateStage("Starting build…");
    try {
      const result = await nodeBackend.createFeatureBuild(input);
      // Selecting the environment is what mounts its terminal surface. An
      // idempotent retry may return before its concurrent winner has attached
      // the environment, so the one-shot activation follows the authoritative
      // pipeline snapshot in that case and survives this dialog closing.
      holdCreatedOn(scope);
      activateFeatureBuildEnvironment(projectId, result, scope);
      toast.success("Build started", {
        description: "The ticket was added and its environment is being created.",
      });
      return true;
    } catch (error) {
      log.error("feature-build.start-failed", { error: formatLogError(error) });
      toast.error("Could not start the build", {
        description: error instanceof Error ? error.message : "An unexpected error occurred.",
      });
      return false;
    } finally {
      setIsCreating(false);
      setCreateStage(null);
    }
  };

  const handleCreateFeatureBuild = (input: CreateFeatureBuildInput): Promise<boolean> =>
    withGitHubCredentialPreflight(input.environmentType, () => performFeatureBuild(input));

  const dismissCredentialWarning = () => {
    if (isCreating) return;
    const pending = pendingCredentialWarningRef.current;
    if (pending) settleCredentialWarning(pending, { created: false });
  };

  const createWithoutGitHubCredential = async () => {
    const pending = pendingCredentialWarningRef.current;
    if (!pending || pending.creating) return;
    if (
      pending.target.scope.disposed ||
      pending.target !== currentCredentialTarget.current ||
      !canCreateEnvironment(pending.environmentType)
    ) {
      settleCredentialWarning(pending, { created: false });
      return;
    }
    pending.creating = true;

    try {
      const created = await pending.create();
      settleCredentialWarning(pending, { created });
    } catch (error) {
      log.error("create.failed", { error: formatLogError(error) });
      settleCredentialWarning(pending, { created: false });
    }
  };

  const { title: warningTitle, description: warningDescription } = githubCredentialWarning(
    pendingCredentialWarning?.status ?? null,
  );

  return (
    <>
      <CreateEnvironmentDialog
        open={open}
        onOpenChange={onOpenChange}
        onCreate={handleCreate}
        onCreateFeatureBuild={handleCreateFeatureBuild}
        isLoading={isCreating}
        loadingLabel={createStage ?? undefined}
        projectId={projectId}
        projectName={projectName}
        localEnvironmentAvailable={localEnvironmentAvailable}
        draftScope={origin}
        draftProjectId={originProjectId}
        machines={machines}
        selectedMachineKey={selectedMachineKey}
        switchingTo={switchingTo}
        onSelectMachine={onSelectMachine}
        defaultPortMappings={
          projectId ? config.repositories[projectId]?.defaultPortMappings : undefined
        }
      />

      <AlertDialog
        open={pendingCredentialWarning !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) dismissCredentialWarning();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-full bg-amber-500/10 p-2 text-amber-600 dark:text-amber-400">
                <AlertTriangle className="h-4 w-4" aria-hidden />
              </div>
              <div className="min-w-0 space-y-2">
                <AlertDialogTitle>{warningTitle}</AlertDialogTitle>
                <AlertDialogDescription>{warningDescription}</AlertDialogDescription>
              </div>
            </div>
          </AlertDialogHeader>
          <div className="rounded-md border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-sm text-muted-foreground">
            Public repositories can still be created without GitHub credentials.
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isCreating}>Go back</AlertDialogCancel>
            <Button
              type="button"
              onClick={() => void createWithoutGitHubCredential()}
              disabled={isCreating || !dockerAvailable}
              title={dockerReadinessHint(
                dockerState,
                "Start Docker to create a container environment",
              )}
            >
              {isCreating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Create anyway
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
