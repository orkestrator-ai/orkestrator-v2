import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ProjectFolders } from "./ProjectFolders";
import { AgentDefaultsPane } from "./agent/AgentDefaultsPane";
import { AgentPlatformPane } from "./agent/AgentPlatformPane";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import { ProjectCapabilitiesSection } from "./capabilities/ProjectCapabilitiesSection";
import { SlidersHorizontal } from "lucide-react";
import { agentSettingsTiers, editableAgentSettings } from "@/lib/agent-settings";
import {
  isTmuxModeEnabled,
  normalizeAgentSettings,
  type AgentSettingsTier,
} from "@orkestrator/protocol/agent-settings";
import { normalizeAgentPlatforms } from "@orkestrator/protocol/agent-platforms";
import { isGitRemoteUrl, withoutUrlCredentials } from "@orkestrator/protocol/git-remote-url";
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useConfigStore } from "@/stores";
import { useProjectModelCatalog } from "@/hooks/useBuildLaunchOptions";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import { getGitHubRepositoryUrl } from "@/lib/gitUrl";
import {
  Loader2,
  Network,
  Plus,
  Trash2,
  FolderOpen,
  ExternalLink,
  Eye,
  FileText,
  House,
  ImageUp,
  Settings2,
  Bot,
  Sparkles,
  GitBranch,
  RefreshCw,
} from "lucide-react";
import { FullscreenSettingsLayout, type SettingsMenuItem } from "./FullscreenSettingsLayout";
import { usePickHostPath } from "@/lib/host-path-picker";
import { fileFromHostImage, projectIconFromFile } from "@/lib/project-icon-image";
import { ProjectIconImage } from "@/components/federation/MachineDot";
import type { Project, RepositoryConfig, PortMapping, PortProtocol } from "@/types";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import { SettingsPageLayout } from "./SettingsPageLayout";
import { PipelineTestOrderSetting } from "./PipelineTestOrderSetting";
import { resolvePipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import { ProjectReviewTestCoverageSetting } from "./ReviewTestCoverageSetting";
import { settingChange, useSettingsSave } from "./useSettingsSave";
import { reviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { isSettingBranchName } from "@orkestrator/protocol/public-api-resources";
import { repositorySettingsPatch } from "./repository-settings-patch";
import { COORDINATOR_OTHER_ENVIRONMENTS_SETTING_LABEL } from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.settings");
/** Fields saved on the project record; every other setting is repository configuration. */
const PROJECT_FIELDS = new Set(["name", "gitUrl", "localPath", "icon"]);

interface RepositorySettingsProps {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdateProject?: (project: Project) => Promise<Project | void>;
}

const DEFAULT_CONFIG: RepositoryConfig = {
  defaultBranch: "main",
  prBaseBranch: "main",
};

/** `path` relative to the project folder when it is inside it, else unchanged. */
function relativeToRoot(path: string, root: string): string {
  const base = root.replace(/[\\/]+$/, "");
  return path.startsWith(base) && /[\\/]/.test(path.charAt(base.length))
    ? path.slice(base.length + 1)
    : path;
}

export function RepositorySettings({
  project,
  open,
  onOpenChange,
  onUpdateProject,
}: RepositorySettingsProps) {
  // The project's own node: the picker browses its host, and every file read,
  // Git read and save below goes to the same node, never the command node.
  const pickHostPath = usePickHostPath();
  const nodeBackend = useScopeBackend();
  const getRepositoryConfig = useConfigStore((state) => state.getRepositoryConfig);
  const setRepositoryConfig = useConfigStore((state) => state.setRepositoryConfig);
  const config = useConfigStore((state) => state.config);
  const enabledPlatforms = useMemo(
    () => normalizeAgentPlatforms(config.global.enabledAgentPlatforms),
    [config.global.enabledAgentPlatforms],
  );

  // Pull cached models from stores
  const projectModelCatalog = useProjectModelCatalog(project.id, open);

  const existingConfig = getRepositoryConfig(project.id);
  const initialConfig = existingConfig ?? DEFAULT_CONFIG;

  // Project fields
  const [projectName, setProjectName] = useState(project.name);
  const [gitUrl, setGitUrl] = useState(project.gitUrl);
  const [localPath, setLocalPath] = useState(project.localPath || "");
  const [icon, setIcon] = useState<string | null>(project.icon ?? null);
  const iconConversionGeneration = useRef(0);
  const [isConvertingIcon, setIsConvertingIcon] = useState(false);
  const [projectNameError, setProjectNameError] = useState<string | null>(null);
  const [isReadingRemote, setIsReadingRemote] = useState(false);
  const remoteReadGeneration = useRef(0);

  // Repository config fields
  const [defaultBranch, setDefaultBranch] = useState(initialConfig.defaultBranch);
  const [prBaseBranch, setPrBaseBranch] = useState(initialConfig.prBaseBranch);
  const [portMappings, setPortMappings] = useState<PortMapping[]>(
    initialConfig.defaultPortMappings ?? [],
  );
  const [filesToCopy, setFilesToCopy] = useState<string[]>(initialConfig.filesToCopy ?? []);
  // One block, same shape as the app and environment tiers. Every field
  // absent means "inherit from the app".
  const [agentSettings, setAgentSettings] = useState<AgentSettingsTier>(() =>
    editableAgentSettings(initialConfig.agentSettings, config.global.enabledAgentPlatforms),
  );
  const [entryPort, setEntryPort] = useState(
    initialConfig.entryPort != null ? String(initialConfig.entryPort) : "",
  );
  const [authorizedMerge, setAuthorizedMerge] = useState(initialConfig.authorizedMerge ?? "off");
  const [coordinatorOtherEnvironments, setCoordinatorOtherEnvironments] = useState(
    initialConfig.coordinatorOtherEnvironments === true,
  );
  const [reviewTestCoverage, setReviewTestCoverage] = useState(initialConfig.reviewTestCoverage);
  const [pipelineTestOrder, setPipelineTestOrder] = useState(() =>
    resolvePipelineTestOrder(initialConfig),
  );
  // The record the form was loaded from: a save sends only what differs from it.
  const [baselineProject, setBaselineProject] = useState(project);
  const [baselineConfig, setBaselineConfig] = useState<RepositoryConfig>(initialConfig);
  const tiers = useMemo(
    () => ({ ...agentSettingsTiers(config, project.id), repository: agentSettings }),
    [config, project.id, agentSettings],
  );
  const [isSaving, setIsSaving] = useState(false);

  // Reset form when project changes or dialog opens
  const formResetKey = open ? project.id : null;
  const [formFor, setFormFor] = useState(formResetKey);
  // A completed folder move is already saved. Adopt it without resetting other edits.
  if (
    open &&
    formFor === formResetKey &&
    baselineProject.localPath !== project.localPath &&
    localPath === (baselineProject.localPath ?? "")
  ) {
    setLocalPath(project.localPath ?? "");
    const localRemote =
      baselineProject.gitUrl === baselineProject.localPath && project.gitUrl === project.localPath;
    if (localRemote && gitUrl === baselineProject.gitUrl) setGitUrl(project.gitUrl);
    setBaselineProject({
      ...baselineProject,
      localPath: project.localPath,
      ...(localRemote ? { gitUrl: project.gitUrl } : {}),
    });
  }
  // A remote icon replacement invalidates a pending conversion. Keep edits
  // to this and every other field anchored to their original values.
  if (
    formFor === formResetKey &&
    open &&
    baselineProject.icon !== project.icon &&
    icon === (baselineProject.icon ?? null)
  ) {
    setBaselineProject({ ...baselineProject, icon: project.icon });
    setIcon(project.icon ?? null);
    setIsConvertingIcon(false);
  }
  // Any remote icon change invalidates the conversion in flight (the layout
  // effect below fences it), so it must also release the busy state, even
  // when a local icon choice is kept.
  const [seenIcon, setSeenIcon] = useState(project.icon);
  if (seenIcon !== project.icon) {
    setSeenIcon(project.icon);
    setIsConvertingIcon(false);
  }
  if (formFor !== formResetKey) {
    setFormFor(formResetKey);
    setIsConvertingIcon(false);
    if (formResetKey !== null) {
      setIsReadingRemote(false);
      // Reset project fields
      setBaselineProject(project);
      setProjectName(project.name);
      setGitUrl(project.gitUrl);
      setLocalPath(project.localPath || "");
      setIcon(project.icon ?? null);
      setProjectNameError(null);

      // Reset repo config fields
      const repoConfig = getRepositoryConfig(project.id) ?? DEFAULT_CONFIG;
      setBaselineConfig(repoConfig);
      setDefaultBranch(repoConfig.defaultBranch);
      setPrBaseBranch(repoConfig.prBaseBranch);
      setPortMappings(repoConfig.defaultPortMappings ?? []);
      setFilesToCopy(repoConfig.filesToCopy ?? []);
      setAgentSettings(
        editableAgentSettings(repoConfig.agentSettings, config.global.enabledAgentPlatforms),
      );
      setEntryPort(repoConfig.entryPort != null ? String(repoConfig.entryPort) : "");
      setAuthorizedMerge(repoConfig.authorizedMerge ?? "off");
      setCoordinatorOtherEnvironments(repoConfig.coordinatorOtherEnvironments === true);
      setReviewTestCoverage(repoConfig.reviewTestCoverage);
      setPipelineTestOrder(resolvePipelineTestOrder(repoConfig));
    }
  }
  // A reset (or close) abandons any remote read still in flight.
  useEffect(() => {
    return () => {
      remoteReadGeneration.current += 1;
    };
  }, [open, project.id, project.name, project.gitUrl, project.localPath]);

  // Fence resets and unmounts before another image callback can run.
  useLayoutEffect(
    () => () => {
      iconConversionGeneration.current += 1;
    },
    [formResetKey, project.icon],
  );

  const abandonIconConversion = () => {
    iconConversionGeneration.current += 1;
    setIsConvertingIcon(false);
  };

  // Validate project name
  const validateProjectName = (value: string): boolean => {
    const trimmed = value.trim();
    if (!trimmed) {
      setProjectNameError("Name cannot be empty");
      return false;
    }
    if (trimmed.length > 100) {
      setProjectNameError("Name cannot exceed 100 characters");
      return false;
    }
    setProjectNameError(null);
    return true;
  };

  // Handle project name change
  const handleProjectNameChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    setProjectName(value);
    validateProjectName(value);
  };

  const gitUrlError = useMemo(() => {
    if (gitUrl.trim() === project.gitUrl) return null;
    if (!gitUrl.trim()) return "Git URL cannot be empty";
    if (!isGitRemoteUrl(gitUrl)) return "Enter an HTTPS, SSH, or git@ remote URL";
    return null;
  }, [gitUrl, project.gitUrl]);

  // Fill the Git URL from the local clone's origin, the usual source of truth
  // once a repository has been moved or renamed.
  const handleUseLocalRemote = async () => {
    const path = localPath.trim();
    if (!path) return;
    const generation = ++remoteReadGeneration.current;
    setIsReadingRemote(true);
    try {
      const remoteUrl = await nodeBackend.getGitRemoteUrl(path);
      if (generation !== remoteReadGeneration.current) return;
      if (remoteUrl) {
        setGitUrl(remoteUrl);
      } else {
        toast.error("No origin remote found", {
          description: "The local clone does not have an origin remote configured.",
        });
      }
    } catch (err) {
      if (generation !== remoteReadGeneration.current) return;
      const message = err instanceof Error ? err.message : "Failed to read the Git remote";
      toast.error("Could not read the local remote", { description: message });
    } finally {
      if (generation === remoteReadGeneration.current) setIsReadingRemote(false);
    }
  };

  /** Scales one image to the icon; false when it could not be used. */
  const tryIconFile = async (file: File, generation: number, reportFailure: boolean) => {
    try {
      const converted = await projectIconFromFile(file);
      if (generation === iconConversionGeneration.current) setIcon(converted);
      return true;
    } catch (err) {
      if (reportFailure && generation === iconConversionGeneration.current) {
        const message = err instanceof Error ? err.message : "The image could not be used";
        toast.error("Could not use that image", { description: message });
      }
      return false;
    }
  };

  // Without an icon, look where projects usually keep one (favicons, app
  // icons, logos) before browsing; browsing starts in the project's folder.
  const handleChooseIcon = async () => {
    const root = localPath.trim();
    const generation = ++iconConversionGeneration.current;
    setIsConvertingIcon(true);
    try {
      if (!icon && root) {
        const found = await nodeBackend.findProjectIcons(root).catch(() => [] as string[]);
        for (const candidate of found) {
          if (generation !== iconConversionGeneration.current) return;
          const image = await nodeBackend.readHostImageFile(candidate).catch(() => null);
          if (!image || generation !== iconConversionGeneration.current) continue;
          if (await tryIconFile(fileFromHostImage(image), generation, false)) {
            if (generation === iconConversionGeneration.current) {
              toast.success("Found the project's icon", {
                description: `${relativeToRoot(image.path, root)}. Use Change image to browse for another.`,
              });
            }
            return;
          }
        }
        if (generation !== iconConversionGeneration.current) return;
      }
      setIsConvertingIcon(false);
      const selected = await pickHostPath({
        mode: "file",
        title: "Select icon image",
        defaultPath: root || undefined,
      });
      if (!selected || generation !== iconConversionGeneration.current) return;
      setIsConvertingIcon(true);
      const image = await nodeBackend.readHostImageFile(selected);
      if (generation !== iconConversionGeneration.current) return;
      await tryIconFile(fileFromHostImage(image), generation, true);
    } catch (err) {
      if (generation !== iconConversionGeneration.current) return;
      const message = err instanceof Error ? err.message : "The image could not be used";
      toast.error("Could not use that image", { description: message });
    } finally {
      if (generation === iconConversionGeneration.current) setIsConvertingIcon(false);
    }
  };

  // Browse for local directory
  const handleBrowse = async () => {
    try {
      const selected = await pickHostPath({
        mode: "directory",
        title: "Select repository directory",
        defaultPath: localPath || undefined,
      });

      if (selected) {
        setLocalPath(selected);
      }
    } catch (err) {
      log.error("directory-picker.failed", { error: formatLogError(err) });
    }
  };

  const addPortMapping = useCallback(() => {
    setPortMappings((prev) => [
      ...prev,
      { containerPort: 3000, hostPort: 3000, protocol: "tcp" as PortProtocol },
    ]);
  }, []);

  const removePortMapping = useCallback((index: number) => {
    setPortMappings((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const updatePortMapping = useCallback((index: number, updates: Partial<PortMapping>) => {
    setPortMappings((prev) => prev.map((m, i) => (i === index ? { ...m, ...updates } : m)));
  }, []);

  // File to copy management
  const addFileToCopy = useCallback(() => {
    setFilesToCopy((prev) => [...prev, ""]);
  }, []);

  const removeFileToCopy = useCallback((index: number) => {
    setFilesToCopy((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const updateFileToCopy = useCallback((index: number, value: string) => {
    setFilesToCopy((prev) => prev.map((f, i) => (i === index ? value : f)));
  }, []);

  // Browse for file to copy (relative to project local path)
  const handleBrowseFile = async (index: number) => {
    if (!localPath) {
      toast.error("Set a local path first", {
        description: "You need to set the local path before browsing for files.",
      });
      return;
    }

    try {
      const selected = await pickHostPath({
        mode: "file",
        title: "Select file to copy",
        defaultPath: localPath,
      });

      if (selected) {
        // Convert absolute path to relative path
        if (selected.startsWith(localPath)) {
          let relativePath = selected.slice(localPath.length);
          // Remove leading slash if present
          if (relativePath.startsWith("/")) {
            relativePath = relativePath.slice(1);
          }
          updateFileToCopy(index, relativePath);
        } else {
          toast.error("Invalid file location", {
            description: "The file must be inside the project's local path.",
          });
        }
      }
    } catch (err) {
      log.error("file-picker.failed", { error: formatLogError(err) });
    }
  };

  // Validate files to copy - returns { valid: boolean, error?: string }
  const validateFilesToCopy = useCallback((): { valid: boolean; error?: string } => {
    for (const file of filesToCopy) {
      const trimmed = file.trim();
      if (trimmed === "") continue; // Empty entries are removed on save
      if (trimmed.startsWith("/")) {
        return { valid: false, error: "Paths must be relative (cannot start with /)" };
      }
      if (trimmed.includes("..")) {
        return { valid: false, error: "Paths cannot contain .." };
      }
    }
    // Check for duplicates (excluding empty entries)
    // Use case-insensitive comparison for macOS filesystem compatibility
    const nonEmpty = filesToCopy.filter((f) => f.trim() !== "");
    const normalized = nonEmpty.map((f) => f.toLowerCase());
    const hasDuplicates = new Set(normalized).size !== normalized.length;
    if (hasDuplicates) {
      return { valid: false, error: "Duplicate file paths are not allowed" };
    }
    return { valid: true };
  }, [filesToCopy]);

  // Validate port mappings - returns { valid: boolean, error?: string }
  const validatePortMappings = useCallback((): { valid: boolean; error?: string } => {
    for (const mapping of portMappings) {
      if (mapping.containerPort < 1 || mapping.containerPort > 65535) {
        return { valid: false, error: "Port numbers must be between 1 and 65535" };
      }
      if (mapping.hostPort < 1 || mapping.hostPort > 65535) {
        return { valid: false, error: "Port numbers must be between 1 and 65535" };
      }
    }
    // Check for duplicate host ports
    const hostPorts = portMappings.map((m) => m.hostPort);
    const hasDuplicates = new Set(hostPorts).size !== hostPorts.length;
    if (hasDuplicates) {
      return { valid: false, error: "Each host port can only be used once" };
    }
    return { valid: true };
  }, [portMappings]);

  const settings = useSettingsSave(
    "project",
    project.id,
    open,
    JSON.stringify([
      projectName,
      gitUrl,
      localPath,
      icon,
      defaultBranch,
      prBaseBranch,
      portMappings,
      filesToCopy,
      entryPort,
      agentSettings,
      authorizedMerge,
      coordinatorOtherEnvironments,
      reviewTestCoverage,
      pipelineTestOrder,
    ]),
    // Advance only fields a settled receipt proves were written, whichever
    // path observed it; a partial project save may prove only the settings.
    (committed) => {
      const project = committed.filter((c) => PROJECT_FIELDS.has(c.field));
      const repository = committed.filter((c) => !PROJECT_FIELDS.has(c.field));
      if (project.length)
        setBaselineProject((current) => ({
          ...current,
          ...Object.fromEntries(project.map((c) => [c.field, c.after])),
        }));
      if (repository.length)
        setBaselineConfig((current) => ({
          ...current,
          ...Object.fromEntries(repository.map((c) => [c.field, c.after ?? undefined])),
        }));
    },
  );
  const handleSave = async () => {
    if (isReadingRemote || isConvertingIcon) return;
    // Validate project name
    if (!validateProjectName(projectName)) {
      return;
    }

    if (gitUrlError) {
      toast.error("Invalid Git URL", { description: gitUrlError });
      return;
    }

    // Validate port mappings
    const portValidation = validatePortMappings();
    if (!portValidation.valid) {
      toast.error("Invalid port mappings", {
        description: portValidation.error,
      });
      return;
    }

    // The backend refuses these too; saying so here keeps the request local.
    for (const [key, value, label] of [
      ["defaultBranch", defaultBranch, "default branch"],
      ["prBaseBranch", prBaseBranch, "PR base branch"],
    ] as const) {
      if (value !== baselineConfig[key] && !isSettingBranchName(value)) {
        toast.error(`Invalid ${label}`, {
          description: value.trim()
            ? `"${value}" is not a valid branch name.`
            : "The branch name cannot be empty.",
        });
        return;
      }
    }

    // Validate files to copy
    const filesValidation = validateFilesToCopy();
    if (!filesValidation.valid) {
      toast.error("Invalid files to copy", {
        description: filesValidation.error,
      });
      return;
    }

    setIsSaving(true);
    try {
      // Update project if name, Git URL, localPath or icon changed
      const trimmedName = projectName.trim();
      const trimmedGitUrl = gitUrl.trim();
      const trimmedPath = localPath.trim() || null;
      const metadata = { name: trimmedName, gitUrl: trimmedGitUrl, localPath: trimmedPath, icon };
      const fields = (Object.keys(metadata) as (keyof typeof metadata)[]).filter(
        (key) => metadata[key] !== (baselineProject[key] ?? null),
      );

      // Update repository config - filter out empty file paths
      const cleanedFilesToCopy = filesToCopy.filter((f) => f.trim() !== "");
      const parsedEntryPort = entryPort.trim() ? Number(entryPort.trim()) : undefined;
      if (
        parsedEntryPort !== undefined &&
        (!Number.isInteger(parsedEntryPort) || parsedEntryPort < 1 || parsedEntryPort > 65535)
      ) {
        toast.error("Entry port must be between 1 and 65535");
        return;
      }
      const repoConfig: RepositoryConfig = {
        defaultBranch,
        prBaseBranch,
        defaultPortMappings: portMappings.length > 0 ? portMappings : undefined,
        filesToCopy: cleanedFilesToCopy.length > 0 ? cleanedFilesToCopy : undefined,
        entryPort:
          parsedEntryPort && parsedEntryPort >= 1 && parsedEntryPort <= 65535
            ? parsedEntryPort
            : undefined,
        agentSettings: normalizeAgentSettings(agentSettings),
        authorizedMerge,
        coordinatorOtherEnvironments: coordinatorOtherEnvironments ? true : undefined,
        reviewTestCoverage,
        pipelineTestOrder,
      };

      // Only the edited fields travel; the backend merges them onto its own
      // record, so another window's change to a different field is kept.
      const { updates, unset } = repositorySettingsPatch(repoConfig, baselineConfig);
      const keys = [...(Object.keys(updates) as (keyof RepositoryConfig)[]), ...unset];
      const ok = await settings.save([
        ...fields.map((key) => settingChange(key, baselineProject[key], metadata[key])),
        ...keys.map((key) => settingChange(key, baselineConfig[key], updates[key])),
      ]);
      if (!ok || !ok.complete || !ok.current()) return;
      if (fields.length) await onUpdateProject?.({ ...baselineProject, ...metadata });
      if (!ok.current()) return;
      if (keys.length) {
        const latest = await nodeBackend.getRepositoryConfig(project.id);
        if (!ok.current()) return;
        setRepositoryConfig(project.id, latest);
      }

      toast.success("Settings saved");
      onOpenChange(false);
    } catch (err) {
      log.error("repository.save-failed", { error: formatLogError(err) });
      const message = err instanceof Error ? err.message : "Failed to save settings";
      toast.error("Failed to save settings", { description: message });
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    abandonIconConversion();
    remoteReadGeneration.current += 1;
    setIsReadingRemote(false);
    // Reset project fields
    setProjectName(project.name);
    setGitUrl(project.gitUrl);
    setLocalPath(project.localPath || "");
    setIcon(project.icon ?? null);
    setProjectNameError(null);

    // Reset repo config fields
    const repoConfig = getRepositoryConfig(project.id) ?? DEFAULT_CONFIG;
    setDefaultBranch(repoConfig.defaultBranch);
    setPrBaseBranch(repoConfig.prBaseBranch);
    setPortMappings(repoConfig.defaultPortMappings ?? []);
    setFilesToCopy(repoConfig.filesToCopy ?? []);
    setAgentSettings(
      editableAgentSettings(repoConfig.agentSettings, config.global.enabledAgentPlatforms),
    );
    setEntryPort(repoConfig.entryPort != null ? String(repoConfig.entryPort) : "");
    setAuthorizedMerge(repoConfig.authorizedMerge ?? "off");
    setReviewTestCoverage(repoConfig.reviewTestCoverage);
    setPipelineTestOrder(resolvePipelineTestOrder(repoConfig));
    onOpenChange(false);
  };

  // Memoize validation results to avoid recalculating on every render
  const portValidationResult = useMemo(() => validatePortMappings(), [validatePortMappings]);
  const filesValidationResult = useMemo(() => validateFilesToCopy(), [validateFilesToCopy]);

  const hasErrors =
    projectNameError !== null ||
    gitUrlError !== null ||
    !portValidationResult.valid ||
    !filesValidationResult.valid;

  const repoMenuItems: SettingsMenuItem[] = [
    { id: "general", label: "General", icon: <Settings2 className="h-4 w-4" /> },
    { id: "branches", label: "Branches", icon: <GitBranch className="h-4 w-4" /> },
    { id: "defaults", label: "Defaults", icon: <SlidersHorizontal className="h-4 w-4" /> },
    // One tab per enabled platform, exactly as the app and environment dialogs
    // show. A platform the user disabled has nothing to configure.
    ...enabledPlatforms.map((platform) => ({
      id: platform,
      label: AGENT_PLATFORM_LABELS[platform],
      icon: <AgentPlatformIcon platform={platform} accent className="h-4 w-4" />,
    })),
    { id: "review", label: "Review & tests", icon: <Eye className="h-4 w-4" /> },
    { id: "ports", label: "Ports", icon: <Network className="h-4 w-4" /> },
    { id: "files", label: "Files", icon: <FileText className="h-4 w-4" /> },
    { id: "coordinator", label: "Coordinator", icon: <Bot className="h-4 w-4" /> },
    { id: "capabilities", label: "Capabilities", icon: <Sparkles className="h-4 w-4" /> },
  ];

  const renderRepoSection = (section: string) => {
    switch (section) {
      case "general":
        return (
          <div className="space-y-6">
            <div className="grid gap-2">
              <Label htmlFor="projectName">Name</Label>
              <Input
                id="projectName"
                value={projectName}
                onChange={handleProjectNameChange}
                placeholder="Project name"
                disabled={isSaving}
              />
              {projectNameError && <p className="text-sm text-failure">{projectNameError}</p>}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="projectIcon">Icon</Label>
              <div className="flex items-center gap-3">
                <span
                  data-testid="project-icon-preview"
                  className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-white/[0.04]"
                >
                  {icon ? (
                    <ProjectIconImage src={icon} className="size-8 rounded-md" />
                  ) : (
                    <House className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                  )}
                </span>
                <Button
                  id="projectIcon"
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleChooseIcon()}
                  disabled={isSaving || isConvertingIcon}
                >
                  {isConvertingIcon ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <ImageUp className="mr-2 h-4 w-4" />
                  )}
                  {icon ? "Change image…" : "Choose image…"}
                </Button>
                {(icon || isConvertingIcon) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      abandonIconConversion();
                      setIcon(null);
                    }}
                    disabled={isSaving}
                  >
                    Remove
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Any image or favicon, shown beside the project name in the sidebar whichever way it
                is grouped. Choosing first looks for the project&apos;s own favicon or logo, then
                browses from its folder. Without one, the sidebar shows a home in the machine&apos;s
                color.
              </p>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="gitUrl">Git URL</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="gitUrl"
                  value={gitUrl}
                  onChange={(e) => setGitUrl(e.target.value)}
                  placeholder="git@github.com:owner/repo.git"
                  className="flex-1"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  disabled={isSaving || isReadingRemote}
                />
                {localPath.trim() && (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={handleUseLocalRemote}
                    disabled={isSaving || isReadingRemote}
                    title="Use the local clone's origin remote"
                    aria-label="Use the local clone's origin remote"
                  >
                    {isReadingRemote ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4" />
                    )}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() =>
                    window.open(
                      getGitHubRepositoryUrl(gitUrl) ?? withoutUrlCredentials(gitUrl.trim()),
                      "_blank",
                    )
                  }
                  disabled={gitUrlError !== null}
                  title="Open in browser"
                  aria-label="Open in browser"
                >
                  <ExternalLink className="h-4 w-4" />
                </Button>
              </div>
              {gitUrlError ? (
                <p className="text-sm text-failure">{gitUrlError}</p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Update this if the repository has moved. New environments clone from this URL.
                </p>
              )}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="localPath">Local path</Label>
              <div className="flex gap-2">
                <Input
                  id="localPath"
                  value={localPath}
                  onChange={(e) => setLocalPath(e.target.value)}
                  placeholder="/path/to/repository"
                  className="flex-1"
                  disabled={isSaving || isReadingRemote}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={handleBrowse}
                  disabled={isSaving || isReadingRemote}
                  title="Browse for local path"
                  aria-label="Browse for local path"
                >
                  <FolderOpen className="h-4 w-4" />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Select an existing checkout on this machine. Changing this path leaves files in
                place.
              </p>
            </div>
            <ProjectFolders
              project={project}
              disabled={isSaving || isReadingRemote || localPath !== (project.localPath ?? "")}
            />
          </div>
        );
      case "branches":
        return (
          <div className="space-y-6">
            <div className="grid gap-2">
              <Label htmlFor="defaultBranch">Default branch</Label>
              <Input
                id="defaultBranch"
                value={defaultBranch}
                onChange={(e) => setDefaultBranch(e.target.value)}
                placeholder="main"
              />
              <p className="text-xs text-muted-foreground">
                The branch to clone when creating new environments
              </p>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="prBaseBranch">PR base branch</Label>
              <Input
                id="prBaseBranch"
                value={prBaseBranch}
                onChange={(e) => setPrBaseBranch(e.target.value)}
                placeholder="main"
              />
              <p className="text-xs text-muted-foreground">The target branch for pull requests</p>
            </div>
          </div>
        );
      case "claude":
      case "codex":
      case "cursor":
      case "grok":
      case "antigravity":
      case "opencode":
        return (
          <AgentPlatformPane
            platform={section}
            tier={agentSettings}
            onChange={setAgentSettings}
            tiers={tiers}
            canInherit
            tmuxModeEnabled={isTmuxModeEnabled(config.global)}
            catalog={projectModelCatalog}
            disabled={isSaving}
          />
        );
      case "defaults":
        return (
          <AgentDefaultsPane
            tier={agentSettings}
            onChange={setAgentSettings}
            tiers={tiers}
            canInherit
            enabledPlatforms={enabledPlatforms}
            catalog={projectModelCatalog}
            disabled={isSaving}
            scopeLabel="this repository"
          />
        );
      case "review":
        return (
          <div className="space-y-8">
            <PipelineTestOrderSetting
              value={pipelineTestOrder}
              onChange={setPipelineTestOrder}
              disabled={isSaving}
            />
            <ProjectReviewTestCoverageSetting
              value={reviewTestCoverage}
              appDefault={reviewTestCoverageMode(config.global.reviewTestCoverage)}
              onChange={setReviewTestCoverage}
              disabled={isSaving}
            />
          </div>
        );
      case "capabilities":
        return <ProjectCapabilitiesSection projectId={project.id} />;
      case "coordinator":
        return (
          <div className="space-y-6">
            <fieldset className="space-y-3" disabled={isSaving}>
              <legend className="text-sm font-medium">Authorized merge</legend>
              <p className="text-xs text-muted-foreground">
                Applies to this project on this machine. GitHub must report the pull request ready
                to merge.
              </p>
              {(
                [
                  ["off", "Off", "Only you can merge from Orkestrator."],
                  [
                    "on-request",
                    "On request",
                    "Ask the coordinator to merge, for example “Merge PR #42”, “Merge PR #7, #8 and #9” or “Merge them all” for every one it reported ready. One message is enough: when tests have to run first, your request stands for up to 24 hours unless someone changes the pull request.",
                  ],
                  [
                    "autonomous",
                    "Autonomous",
                    "The coordinator merges ready pull requests it or a build pipeline opened for this project without asking.",
                  ],
                ] as const
              ).map(([value, label, help]) => (
                <label key={value} className="flex cursor-pointer items-start gap-3">
                  <input
                    className="mt-1 accent-primary"
                    type="radio"
                    name="authorizedMerge"
                    aria-label={label}
                    aria-describedby={`merge-${value}`}
                    checked={authorizedMerge === value}
                    onChange={() => setAuthorizedMerge(value)}
                  />
                  <span className="grid gap-1 text-sm font-medium">
                    {label}
                    <span
                      id={`merge-${value}`}
                      className="text-xs font-normal text-muted-foreground"
                    >
                      {help}
                    </span>
                  </span>
                </label>
              ))}
            </fieldset>
            <div className="flex items-start justify-between gap-4">
              <div className="grid gap-1">
                <Label htmlFor="coordinatorOtherEnvironments">
                  {COORDINATOR_OTHER_ENVIRONMENTS_SETTING_LABEL}
                </Label>
                <p className="text-xs text-muted-foreground">
                  Off: this project&apos;s Coordinator sends work only to environments it launched,
                  so a compromised worker cannot use it to reach an environment you made by hand.
                  On: it can also message, prompt, start and stop your other environments here,
                  which then run that work under their own permissions.
                </p>
              </div>
              <Switch
                id="coordinatorOtherEnvironments"
                checked={coordinatorOtherEnvironments}
                onCheckedChange={setCoordinatorOtherEnvironments}
                disabled={isSaving}
              />
            </div>
          </div>
        );
      case "ports":
        return (
          <div className="space-y-6">
            <div className="space-y-2">
              <Label htmlFor="entryPort">Container entry port</Label>
              <Input
                id="entryPort"
                type="number"
                value={entryPort}
                onChange={(e) => setEntryPort(e.target.value)}
                placeholder="e.g. 3000"
                className="max-w-[200px]"
                min={1}
                max={65535}
                disabled={isSaving}
              />
              <p className="text-xs text-muted-foreground">
                If your application runs a server inside the container (e.g. on port 3000), set it
                here. New containers will automatically find an available host port and map it to
                this port, so you can access the service from your machine.
              </p>
            </div>

            <div className="border-t border-border pt-4 space-y-4">
              <Label>Additional port mappings</Label>
              <p className="text-xs text-muted-foreground">
                These port mappings will be pre-filled when creating new environments for this
                repository.
              </p>
              {portMappings.map((mapping, index) => (
                <div key={index} className="flex items-center gap-2">
                  <div className="flex-1 grid grid-cols-[1fr_auto_1fr_auto_auto] items-center gap-2">
                    <Input
                      type="number"
                      placeholder="Container"
                      value={mapping.containerPort}
                      onChange={(e) =>
                        updatePortMapping(index, { containerPort: parseInt(e.target.value) || 0 })
                      }
                      className="text-sm"
                      min={1}
                      max={65535}
                      disabled={isSaving}
                    />
                    <span className="text-muted-foreground">:</span>
                    <Input
                      type="number"
                      placeholder="Host"
                      value={mapping.hostPort}
                      onChange={(e) =>
                        updatePortMapping(index, { hostPort: parseInt(e.target.value) || 0 })
                      }
                      className="text-sm"
                      min={1}
                      max={65535}
                      disabled={isSaving}
                    />
                    <Select
                      value={mapping.protocol}
                      onValueChange={(value: PortProtocol) =>
                        updatePortMapping(index, { protocol: value })
                      }
                      disabled={isSaving}
                    >
                      <SelectTrigger className="w-20">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="tcp">TCP</SelectItem>
                        <SelectItem value="udp">UDP</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => removePortMapping(index)}
                      disabled={isSaving}
                      aria-label="Remove port mapping"
                      className="h-8 w-8"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={addPortMapping}
                disabled={isSaving}
                className="w-full"
              >
                <Plus className="h-4 w-4 mr-2" />
                Add port mapping
              </Button>
            </div>
          </div>
        );
      case "files":
        return (
          <div className="space-y-4">
            <p className="text-xs text-muted-foreground">
              Files from your project folder to copy into every new environment. Use relative paths
              from the project root.
            </p>
            <p className="text-xs text-muted-foreground">
              This list is for files that are not in Git, such as local configuration and secrets.
              If a listed file is in Git, the environment keeps the version from its own commit. It
              gets your copy only when you have changed the file in the project folder and not
              committed it.
            </p>
            {filesToCopy.map((filePath, index) => (
              <div key={index} className="flex items-center gap-2">
                <Input
                  value={filePath}
                  onChange={(e) => updateFileToCopy(index, e.target.value)}
                  placeholder="config/settings.json"
                  className="flex-1 text-sm"
                  disabled={isSaving}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => handleBrowseFile(index)}
                  disabled={isSaving || !localPath}
                  title={localPath ? "Browse for file" : "Set local path first"}
                  className="h-8 w-8"
                >
                  <FolderOpen className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => removeFileToCopy(index)}
                  disabled={isSaving}
                  aria-label="Remove file to copy"
                  className="h-8 w-8"
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={addFileToCopy}
              disabled={isSaving}
              className="w-full"
            >
              <Plus className="h-4 w-4 mr-2" />
              Add file
            </Button>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <FullscreenSettingsLayout
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) abandonIconConversion();
        onOpenChange(nextOpen);
      }}
      title="Repository settings"
      menuItems={repoMenuItems}
      headerActions={
        <>
          <Button variant="outline" onClick={handleCancel}>
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={isSaving || isReadingRemote || isConvertingIcon || hasErrors}
          >
            {isSaving ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Saving...
              </>
            ) : (
              "Save"
            )}
          </Button>
        </>
      }
    >
      {(section) => (
        <SettingsPageLayout
          title={repoMenuItems.find((item) => item.id === section)?.label}
          width={section === "defaults" ? "wide" : "default"}
        >
          {settings.notice}
          {renderRepoSection(section)}
        </SettingsPageLayout>
      )}
    </FullscreenSettingsLayout>
  );
}
