import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useEffect, useRef, type ReactNode } from "react";
import { X, RefreshCw, GitPullRequest, FolderTree, TriangleAlert } from "lucide-react";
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
import { revealInStrip } from "./reveal-in-strip";

interface FilesPanelHeaderProps {
  onRefresh: () => void;
  /** Environment whose change projection counts the Changes tab. */
  changeEnvironmentId?: string | null;
  /** Panel target whose pull request tabs are shown. */
  targetId?: string | null;
  /** Opens the picker for the commit the Changes tab is measured from. */
  onChooseDiffBase?: () => void;
}

function PanelTab({
  value,
  label,
  children,
  className,
}: {
  value: FilesPanelTab;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Tooltip>
      {/* Radix tooltips and tabs both own data-state. Keep the trigger on its own element. */}
      <TooltipTrigger asChild>
        <span className="inline-flex shrink-0">
          <TabsTrigger value={value} className={cn("shrink-0 px-2 text-xs", className)}>
            <span className="sr-only">{label}</span>
            {children}
          </TabsTrigger>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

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
  const selectedPullRequest = pullRequestTabs.find((tab) => shownTab === `pull-request:${tab.key}`);
  const selectedPullRequestKey = selectedPullRequest?.key ?? null;
  const selectedOpenRequest = selectedPullRequest?.openRequest ?? null;
  const tabListRef = useRef<HTMLDivElement>(null);

  // Opening a pull request (from the list, a link or the store) selects its
  // tab, which may sit past the strip's hidden-scrollbar edge. Bring the whole
  // tab, number and close button included, into view without moving focus.
  useEffect(() => {
    const strip = tabListRef.current;
    if (!strip || selectedPullRequestKey === null) return;
    const item = Array.from(strip.querySelectorAll<HTMLElement>("[data-pull-request-tab]")).find(
      (element) => element.dataset.pullRequestTab === selectedPullRequestKey,
    );
    if (item) revealInStrip(strip, item);
  }, [selectedPullRequestKey, selectedOpenRequest, pullRequestTabs.length]);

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
          ref={tabListRef}
          aria-label="Files panel views"
          className="max-w-full overflow-x-auto [scrollbar-width:none]"
        >
          {/* Right-click, or long-press on touch, picks the commit Changes are measured from. */}
          <ContextMenu>
            <ContextMenuTrigger asChild disabled={!changeEnvironmentId || !onChooseDiffBase}>
              <span className="inline-flex">
                <PanelTab value="changes" label="Changes" className="group/changes">
                  <svg
                    aria-hidden
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="size-4"
                  >
                    <path d="M12 3 2.5 20h19Z" />
                  </svg>
                  {changesCount !== null && (changesCount === "?" || changesCount > 0) && (
                    <span className="rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-foreground group-data-[state=active]/changes:bg-black/20 group-data-[state=active]/changes:text-current">
                      {changesCount}
                    </span>
                  )}
                </PanelTab>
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
          <PanelTab value="all-files" label="All files">
            <FolderTree aria-hidden />
          </PanelTab>
          <PanelTab value="pull-requests" label="Pull requests">
            <GitPullRequest aria-hidden />
          </PanelTab>
          <PanelTab value="alerts" label="Alerts">
            <TriangleAlert aria-hidden />
          </PanelTab>
          {pullRequestTabs.map((tab) => {
            const label = `${tab.ref.owner}/${tab.ref.repo} #${tab.ref.number}${tab.title ? ` · ${tab.title}` : ""}`;
            const value = `pull-request:${tab.key}` as const;
            const selected = shownTab === value;
            return (
              <div
                key={tab.key}
                data-pull-request-tab={tab.key}
                className="relative flex shrink-0 items-center"
              >
                <PanelTab value={value} className="pr-6" label={label}>
                  {tab.state ? (
                    <PullRequestStateIcon
                      state={tab.state}
                      isDraft={tab.isDraft ?? false}
                      className={cn("size-3.5", selected && "text-current")}
                    />
                  ) : (
                    <GitPullRequest className="size-3.5" />
                  )}
                  <span aria-hidden>#{tab.ref.number}</span>
                </PanelTab>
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
