import { useMemo } from "react";
import { useStore } from "zustand";
import { Box } from "lucide-react";
import {
  gitHubPullRequestKey,
  type GitHubPullRequestDetail,
  type GitHubPullRequestRef,
  type GitHubPullRequestViewTab,
} from "@orkestrator/protocol/github-pull-requests";
import { useFederationScope, usePortalNodes } from "@/components/federation/FederationProvider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { useNodeScope, useWindowScope } from "@/lib/node-scope/providers";
import { openEnvironmentLink } from "@/lib/open-environment-link";
import {
  UNAVAILABLE_LABELS,
  closedReason,
  pullRequestEnvironments,
  type PullRequestEnvironment,
} from "@/lib/pull-request-environments";
import { cn } from "@/lib/utils";
import { environmentStore } from "@/stores/environmentStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { filesPanelStore, pullRequestFilesPanelTab } from "@/stores/filesPanelStore";
import { showsProjectBoard, useUIStore } from "@/stores/uiStore";
import { useWindowSelection } from "@/stores/windowSelectionStore";

/** How many a wide header names before the rest go behind the count; a narrow one names one. */
const WIDE_COUNT = 3;

/** The environments that recorded `pullRequest`, from what the window already holds. */
function usePullRequestEnvironments(pullRequest: GitHubPullRequestRef): PullRequestEnvironment[] {
  // The window's own machine, also from inside another machine's workspace.
  const command = useWindowScope().commandScope();
  const store = command.store(environmentStore);
  const environments = useStore(store, (state) => state.environments);
  const authoritativeProjectIds = useStore(store, (state) => state.authoritativeProjectIds);
  const deletingEnvironments = useStore(store, (state) => state.deletingEnvironments);
  const { bound, boundMachine, enabled } = useFederationScope();
  const nodes = usePortalNodes();
  const ownId = bound?.backendId ?? null;
  const ownName = enabled ? (boundMachine?.name ?? null) : null;
  return useMemo(
    () =>
      pullRequestEnvironments(pullRequest, {
        own: {
          nodeId: command.nodeId,
          machine: ownName,
          environments,
          authoritativeProjectIds,
          deletingEnvironments,
        },
        nodes: nodes.filter((node) => node.nodeId !== ownId),
      }),
    [
      pullRequest,
      command.nodeId,
      ownName,
      environments,
      authoritativeProjectIds,
      deletingEnvironments,
      nodes,
      ownId,
    ],
  );
}

/** Whether the window already shows this environment's workspace. */
function useIsShown(): (environment: PullRequestEnvironment) => boolean {
  const windowScope = useWindowScope();
  const selection = useWindowSelection();
  // The header is on screen only in the workspace of the machine on show.
  const boardTab = useUIStore((state) => state.projectBoardTab);
  return (environment) =>
    selection !== null &&
    selection.environmentId === environment.environmentId &&
    windowScope.get(selection.nodeId) === windowScope.get(environment.nodeId) &&
    !showsProjectBoard(selection.projectId, environment, boardTab);
}

/** Name, machine and, when it cannot be opened, a word or two of why. */
function EnvironmentLabel({ environment }: { environment: PullRequestEnvironment }) {
  return (
    <>
      <Box className="size-3.5 shrink-0" aria-hidden />
      <span className="sr-only">Environment </span>
      <bdi className="min-w-0 truncate font-medium">{environment.name}</bdi>
      {environment.machine && (
        <>
          <span className="sr-only"> on </span>
          <span className="shrink-0 text-muted-foreground" aria-hidden>
            ·
          </span>
          <bdi className="min-w-0 truncate text-muted-foreground">{environment.machine}</bdi>
        </>
      )}
      {environment.unavailable && (
        <span className="shrink-0 text-muted-foreground italic" aria-hidden>
          {UNAVAILABLE_LABELS[environment.unavailable]}
        </span>
      )}
    </>
  );
}

function EnvironmentEntry({
  environment,
  shown,
  onOpen,
}: {
  environment: PullRequestEnvironment;
  shown: boolean;
  onOpen: () => void;
}) {
  const reason = closedReason(environment, shown);
  const className = "focus-hairline flex min-w-0 max-w-full items-center gap-1.5 rounded-sm";
  const label = <EnvironmentLabel environment={environment} />;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {shown ? (
          // Focusable, so the keyboard reaches a name that is cut short.
          <span tabIndex={0} aria-current="true" className={cn(className, "text-foreground")}>
            {label}
            <span className="sr-only">. {reason}</span>
          </span>
        ) : reason ? (
          <span
            role="link"
            aria-disabled="true"
            tabIndex={0}
            className={cn(className, "cursor-not-allowed text-muted-foreground")}
          >
            {label}
            <span className="sr-only">. {reason}</span>
          </span>
        ) : (
          <button
            type="button"
            role="link"
            onClick={onOpen}
            className={cn(
              className,
              "cursor-pointer text-foreground underline-offset-2 hover:underline",
            )}
          >
            {label}
          </button>
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-[min(24rem,calc(100vw-1rem))] break-words">
        <bdi className="block font-medium">{environment.name}</bdi>
        {environment.machine && (
          <span className="block text-muted-foreground">
            on <bdi>{environment.machine}</bdi>
          </span>
        )}
        <span className="block text-muted-foreground">{reason ?? "Go to this environment"}</span>
      </TooltipContent>
    </Tooltip>
  );
}

/** The count of environments not named in the line, which opens a list of them. */
function MoreEnvironments({
  environments,
  isShown,
  onOpen,
  className,
}: {
  environments: PullRequestEnvironment[];
  isShown: (environment: PullRequestEnvironment) => boolean;
  onOpen: (environment: PullRequestEnvironment) => void;
  className: string;
}) {
  const count = environments.length;
  return (
    <li className={cn("shrink-0", className)}>
      <DropdownMenu>
        <DropdownMenuTrigger
          className="focus-hairline rounded-sm px-1 text-muted-foreground hover:text-foreground"
          aria-label={`${count} more ${count === 1 ? "environment" : "environments"}`}
        >
          +{count}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          collisionPadding={8}
          className="w-max max-w-[min(24rem,var(--radix-dropdown-menu-content-available-width))]"
        >
          {environments.map((environment) => {
            const reason = closedReason(environment, isShown(environment));
            return (
              <DropdownMenuItem
                key={environment.key}
                // Not Radix's `disabled`, which the arrow keys skip with its reason unread.
                aria-disabled={reason ? true : undefined}
                className={cn("items-start text-xs", reason && "cursor-not-allowed")}
                onSelect={(event) => {
                  if (reason) event.preventDefault();
                  else onOpen(environment);
                }}
              >
                <Box aria-hidden />
                <span className="min-w-0 break-words">
                  <bdi>{environment.name}</bdi>
                  {environment.machine && (
                    <span className="text-muted-foreground">
                      {" · "}
                      <bdi>{environment.machine}</bdi>
                    </span>
                  )}
                  {reason && <span className="block text-muted-foreground">{reason}</span>}
                </span>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

/**
 * The header's line naming each environment that recorded the pull request,
 * newest activity first. Nothing is drawn while there is none. A click only
 * navigates (`openEnvironmentLink`): it never starts the environment.
 */
export function PullRequestEnvironments({
  pullRequest,
  detail,
  layout,
  view,
}: {
  pullRequest: GitHubPullRequestRef;
  detail: GitHubPullRequestDetail | undefined;
  layout: "sidebar" | "page";
  view: GitHubPullRequestViewTab;
}) {
  const environments = usePullRequestEnvironments(pullRequest);
  const isShown = useIsShown();
  const windowScope = useWindowScope();
  const scope = useNodeScope();
  const phone = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  if (environments.length === 0) return null;

  /** What the right panel does once the environment is on show, never before. */
  const settlePanel = ({ nodeId, environmentId }: PullRequestEnvironment) => {
    // On a phone the panel covers the environment.
    if (phone) return useFilesPanelChromeStore.getState().closePanel();
    // Each machine's workspace has its own panel, with its own pull request
    // tabs and GitHub credential, so only this machine's panel keeps it.
    if (windowScope.get(nodeId) !== scope) return;
    const panel = scope.store(filesPanelStore).getState();
    const key = gitHubPullRequestKey(pullRequest);
    if (panel.pullRequestTabs[environmentId]?.some((tab) => tab.key === key)) {
      panel.setActiveTab(pullRequestFilesPanelTab(pullRequest));
      return;
    }
    panel.openPullRequest(environmentId, pullRequest, view);
    if (detail) {
      const { title, state, isDraft } = detail;
      panel.updatePullRequestTab(environmentId, key, { title, state, isDraft });
    }
  };
  const open = (environment: PullRequestEnvironment) => {
    const { nodeId, environmentId } = environment;
    openEnvironmentLink(
      { nodeId, environmentId },
      layout === "sidebar" ? () => settlePanel(environment) : undefined,
    );
  };

  return (
    <div className="@container" data-testid="pull-request-environments">
      <ul
        aria-label="Environments of this pull request"
        className="flex min-w-0 items-center gap-x-3 gap-y-1 text-xs @lg:flex-wrap"
      >
        {environments.slice(0, WIDE_COUNT).map((environment, index) => (
          <li
            key={environment.key}
            className={cn("min-w-0 max-w-full", index === 0 ? "flex" : "hidden @lg:flex")}
          >
            <EnvironmentEntry
              environment={environment}
              shown={isShown(environment)}
              onOpen={() => open(environment)}
            />
          </li>
        ))}
        {environments.length > 1 && (
          <MoreEnvironments
            environments={environments.slice(1)}
            isShown={isShown}
            onOpen={open}
            className="@lg:hidden"
          />
        )}
        {environments.length > WIDE_COUNT && (
          <MoreEnvironments
            environments={environments.slice(WIDE_COUNT)}
            isShown={isShown}
            onOpen={open}
            className="hidden @lg:block"
          />
        )}
      </ul>
    </div>
  );
}
