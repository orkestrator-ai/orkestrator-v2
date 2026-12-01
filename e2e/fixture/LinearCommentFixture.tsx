import { LinearTicketsViewContent } from "@/components/linear/LinearTicketsView";
import type { LinearBoardLink, LinearIssueComment, LinearIssueDetail } from "@/types/linear";

const issue: LinearIssueDetail = {
  id: "issue-1",
  identifier: "ENG-123",
  title: "Update the help page",
  status: "Todo",
  updatedAt: "2026-12-01T10:00:00Z",
  createdAt: "2026-12-01T10:00:00Z",
  description: "",
  labels: [],
  comments: [],
};
const link: LinearBoardLink = {
  key: "repo:github.com/example/help",
  teamId: "team-1",
  teamKey: "ENG",
  teamName: "Engineering",
  updatedAt: issue.updatedAt,
};
const savedCommentKey = "linear-comment-fixture:posted";

export function installLinearCommentFixture() {
  const reply = async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    switch (command) {
      case "get_linear_connection":
        return { connected: true, hasToken: true };
      case "get_linear_board_link":
        return { link };
      case "get_linear_issues":
        return [issue];
      case "get_linear_board_options":
        return { teamId: link.teamId, states: [] };
      case "get_linear_issue": {
        const saved = sessionStorage.getItem(savedCommentKey);
        return saved ? { ...issue, comments: [JSON.parse(saved)] } : issue;
      }
      case "get_linear_issue_files":
        return [];
      case "save_compose_draft":
        return { ...args, revision: 1, updatedAt: issue.updatedAt };
      case "post_linear_issue_comment": {
        // Playwright holds the response until it has checked the in-flight state.
        const response = await fetch("/fixture/linear-comment-post", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(args),
        });
        if (!response.ok) throw new Error(await response.text());
        const comment: LinearIssueComment = {
          id: "comment-1",
          body: String(args?.body),
          authorName: "Ada",
          createdAt: issue.updatedAt,
        };
        sessionStorage.setItem(savedCommentKey, JSON.stringify(comment));
        return comment;
      }
      default:
        return null;
    }
  };
  window.orkestrator = {
    ...window.orkestrator!,
    invoke: async <T,>(command: string, args?: Record<string, unknown>) =>
      (await reply(command, args)) as T,
    listen: () => () => undefined,
  };
}

export function LinearCommentFixture() {
  return (
    <main className="h-screen bg-background text-foreground">
      <LinearTicketsViewContent
        projectId="project-1"
        buildPipeline={{
          startBuildFromLinearIssue: async () => undefined,
          navigateToPipeline: async () => undefined,
        }}
      />
    </main>
  );
}
