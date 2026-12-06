import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { X, RefreshCw, GitPullRequest } from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useNodeScope } from "@/lib/node-scope/providers";
import { cn } from "@/lib/utils";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useFilesPanelStore } from "@/stores/filesPanelStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import type { FilesPanelTab } from "@/stores/filesPanelStore";
import { isFilesPanelFileTab } from "@/stores/filesPanelStore";
import { PullRequestStateIcon } from "@/components/pull-requests/PullRequestStateIcon";
import { useFilesPanelPullRequestTabs } from "./FilesPanelPullRequests";
import { useEnvironmentChangeProjection } from "@/hooks/useChangeProjection";
import { saveDiffBase } from "./DiffBaseDialog";

interface FilesPanelHeaderProps {
  onRefresh: () => void;
  /** Environment whose change projection counts the Changes tab. */
  changeEnvironmentId?: string | null;
  /** Panel target whose pull request tabs are shown. */
  targetId?: string | null;
  /** Opens the picker for the commit the Changes tab is measured from. */
  onChooseDiffBase?: () => void;
}

const TAB_TRIGGER_CLASS = "shrink-0 px-2.5 text-xs";

export function FilesPanelHeader({
  onRefresh,
  changeEnvironmentId,
  targetId = null,
  onChooseDiffBase,
}: FilesPanelHeaderProps) {
  const scope = useNodeScope();
  const hasDiffBaseOverride = useEnvironmentStore((state) =>
    changeEnvironmentId
      ? !!state.environments.find((environment) => environment.id === changeEnvironmentId)
          ?.diffBaseOverride
      : false,
  );
  const closePullRequest = useFilesPanelStore((state) => state.closePullRequest);
  const pullRequestTabs = useFilesPanelPullRequestTabs(targetId);
  const activeTab = useFilesPanelStore((state) => state.activeTab);
  const setActiveTab = useFilesPanelStore((state) => state.setActiveTab);
  const changes = useFilesPanelStore((state) => state.changes);
  const closePanel = useFilesPanelChromeStore((state) => state.closePanel);
  const isLoadingChanges = useFilesPanelStore((state) => state.isLoadingChanges);
  const isLoadingTree = useFilesPanelStore((state) => state.isLoadingTree);
  const changeProjection = useEnvironmentChangeProjection(changeEnvironmentId);
  // The backend's changed-file count when it measures the environment (an
  // unknown count shows "?", never 0); the legacy list's length otherwise.
  const changesCount: number | "?" | null = changeProjection
    ? (changeProjection.counters.changedFiles ?? (changeProjection.badge.visible ? "?" : null))
    : changes.length;
  const isLoading = activeTab === "changes" ? isLoadingChanges : isLoadingTree;
  // A pull request tab of another target falls back to this target's list.
  const shownTab: FilesPanelTab =
    activeTab.startsWith("pull-request:") &&
    !pullRequestTabs.some((tab) => activeTab === `pull-request:${tab.key}`)
      ? "pull-requests"
      : activeTab;

  return (
    <div className="flex h-12 items-center justify-between gap-2 border-b border-border/80 bg-chrome px-3">
      {/* Tab switcher */}
      <Tabs
        value={shownTab}
        onValueChange={(v) => setActiveTab(v as FilesPanelTab)}
        className="min-w-0"
      >
        <TabsList
          variant="pill"
          aria-label="Files panel views"
          className="max-w-full overflow-x-auto [scrollbar-width:none]"
        >
          {/* Right-click, or long-press on touch, picks the commit Changes are measured from. */}
          <ContextMenu>
            <ContextMenuTrigger asChild disabled={!changeEnvironmentId || !onChooseDiffBase}>
              <span className="inline-flex">
                <TabsTrigger value="changes" className={cn(TAB_TRIGGER_CLASS, "group/changes")}>
                  Changes
                  {changesCount !== null && (changesCount === "?" || changesCount > 0) && (
                    <span className="ml-1.5 rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-foreground group-data-[state=active]/changes:bg-black/20 group-data-[state=active]/changes:text-current">
                      {changesCount}
                    </span>
                  )}
                </TabsTrigger>
              </span>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem onSelect={() => onChooseDiffBase?.()}>
                Compare against…
              </ContextMenuItem>
              {hasDiffBaseOverride && changeEnvironmentId && (
                <ContextMenuItem
                  onSelect={() => void saveDiffBase(changeEnvironmentId, null, scope)}
                >
                  Use automatic base
                </ContextMenuItem>
              )}
            </ContextMenuContent>
          </ContextMenu>
          <TabsTrigger value="all-files" className={TAB_TRIGGER_CLASS}>
            All files
          </TabsTrigger>
          <TabsTrigger value="pull-requests" className={TAB_TRIGGER_CLASS} title="Pull requests">
            <GitPullRequest className="size-3.5" />
            PRs
          </TabsTrigger>
          {pullRequestTabs.map((tab) => {
            const label = `${tab.ref.owner}/${tab.ref.repo} #${tab.ref.number}${tab.title ? ` · ${tab.title}` : ""}`;
            const value = `pull-request:${tab.key}`;
            const selected = shownTab === value;
            return (
              <div key={tab.key} className="relative flex shrink-0 items-center">
                <TabsTrigger
                  value={value}
                  className={`${TAB_TRIGGER_CLASS} gap-1 pr-6`}
                  title={label}
                >
                  {tab.state ? (
                    <PullRequestStateIcon
                      state={tab.state}
                      isDraft={tab.isDraft ?? false}
                      className={cn("size-3.5", selected && "text-current")}
                    />
                  ) : (
                    <GitPullRequest className="size-3.5" />
                  )}
                  #{tab.ref.number}
                </TabsTrigger>
                <button
                  type="button"
                  aria-label={`Close ${label}`}
                  onClick={() => targetId && closePullRequest(targetId, tab.key)}
                  className={cn(
                    "focus-hairline absolute right-1 rounded p-0.5 hover:bg-white/10",
                    selected
                      ? "text-primary-foreground [--focus-hairline-color:currentColor]"
                      : "text-muted-foreground opacity-60 hover:text-foreground hover:opacity-100 focus-visible:opacity-100",
                  )}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
        </TabsList>
      </Tabs>

      {/* Action icons */}
      <div className="flex shrink-0 items-center gap-1">
        {isFilesPanelFileTab(shownTab) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={onRefresh}
                disabled={isLoading}
                aria-label="Refresh"
              >
                <RefreshCw className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Refresh</TooltipContent>
          </Tooltip>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={closePanel}
              aria-label="Close panel"
            >
              <X className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Close panel</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}
