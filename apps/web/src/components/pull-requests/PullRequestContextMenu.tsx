import { useRef, type ReactElement } from "react";
import { ExternalLink, SquareArrowOutUpRight, Wrench } from "lucide-react";
import type {
  GitHubPullRequestListItem,
  GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { usePullRequestCheckActions } from "@/hooks/usePullRequestCheckFix";
import { openExternalLink } from "./pull-request-shared";
import { MenuLabel, REASONED_ITEM_CLASS } from "./PullRequestChecksMenu";

/**
 * The menu of a pull request in the list: right-click, or press and hold on a
 * touch screen.
 */
export function PullRequestContextMenu({
  pullRequest,
  projectId,
  item,
  onOpen,
  children,
}: {
  pullRequest: GitHubPullRequestRef;
  projectId: string;
  item: GitHubPullRequestListItem;
  onOpen: () => void;
  /** The row; it must accept a ref and DOM props. */
  children: ReactElement;
}) {
  const { fix, fixBlockedReason } = usePullRequestCheckActions(pullRequest, projectId);
  const blocked = fixBlockedReason({
    state: item.state,
    checksState: item.checksState,
    isCrossRepository: item.isCrossRepository,
  });
  const openRef = useRef(false);
  return (
    <ContextMenu
      onOpenChange={(open) => {
        openRef.current = open;
      }}
    >
      <ContextMenuTrigger
        asChild
        // Lifting the finger after press and hold can still click the row.
        onClickCapture={(event) => {
          if (!openRef.current) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        // Important: index.css lets a phone's menus grow to the whole screen, but
        // this one opens under the finger and has only the space beside it.
        className="w-64 max-w-(--radix-context-menu-content-available-width)!"
        aria-label={`Actions for pull request #${item.number}`}
        data-testid="pull-request-context-menu"
      >
        <ContextMenuItem onSelect={onOpen}>
          <SquareArrowOutUpRight />
          Open
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => openExternalLink(item.htmlUrl)}>
          <ExternalLink />
          Open on GitHub
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          className={REASONED_ITEM_CLASS}
          disabled={blocked !== null}
          onSelect={() => void fix()}
        >
          <Wrench />
          <MenuLabel label="Fix with agent" reason={blocked} />
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
