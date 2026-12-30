import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  agentMailboxId,
  nodeMailReplyHint,
  type AgentMailMessage,
  type AgentMailMailboxSnapshot,
  type AgentMailSummaryEntry,
} from "@orkestrator/protocol/agent-mail";
import { coordinatorRuntimeId, type CoordinatorSnapshot } from "@orkestrator/protocol/coordinator";
import * as backend from "@/lib/backend";
import { appCommandStore } from "@/test/app-command-store";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { agentMailStore } from "@/stores/agentMailStore";
import { CoordinatorWorkerPrompts } from "./CoordinatorWorkerPrompts";

const conversation = { id: "main", tabId: "tab-main", role: "main", title: "Main" };
const environmentId = coordinatorRuntimeId("workspace", conversation.id);
const mailboxId = agentMailboxId(environmentId, conversation.tabId);
const snapshot = {
  workspace: { id: "workspace", projectId: "project", conversations: [conversation] },
  workflows: [],
} as unknown as CoordinatorSnapshot;

function message(id: string, overrides: Partial<AgentMailMessage> = {}): AgentMailMessage {
  return {
    version: 1,
    id,
    threadId: id,
    requestId: id,
    createdAt: `2026-12-29T12:00:0${id.length}.000Z`,
    from: {
      kind: "tab",
      projectId: "project",
      environmentId: "env-1",
      tabId: "tab-1",
      incarnationId: "i",
      agent: "claude",
      title: "Claude 1",
    },
    toEnvironmentId: environmentId,
    toTabId: conversation.tabId,
    toIncarnationId: "i",
    body: `Approve it: https://example.invalid/${id}`,
    bodyBytes: 1,
    trust: "same-project",
    injectDepth: 0,
    threadDepth: 0,
    placement: "inject-held",
    placementReason: "delegation-running",
    needsUser: true,
    revision: 1,
    ...overrides,
  };
}

let stored: AgentMailMessage[];
let mailboxReads: number;
let revision: number;
const spies: Array<{ mockRestore(): void }> = [];

/** The mailbox as the backend holds it now, announced as a change of the summary. */
function announce(messages: AgentMailMessage[]) {
  stored = messages;
  act(() =>
    appCommandStore(agentMailStore).setState({
      summary: new Map([
        [
          mailboxId,
          {
            mailboxId,
            environmentId,
            tabId: conversation.tabId,
            revision,
            attentionCount: messages.filter((item) => item.needsUser && !item.userSeenAt).length,
          } as AgentMailSummaryEntry,
        ],
      ]),
    }),
  );
}
const mailbox = () =>
  ({
    descriptor: { mailboxId, environmentId, tabId: conversation.tabId },
    messages: stored.map(({ body: _body, ...summary }) => summary),
    total: stored.length,
    offset: 0,
    limit: 100,
    revision,
  }) as unknown as AgentMailMailboxSnapshot;

beforeEach(() => {
  mailboxReads = 0;
  revision = 1;
  spies.push(
    spyOn(backend, "getAgentMailMailboxes").mockImplementation(async () => {
      mailboxReads += 1;
      return { mailboxes: [mailbox()] } as never;
    }),
    spyOn(backend, "getAgentMailMailbox").mockImplementation(async () => mailbox()),
    spyOn(backend, "getAgentMailMessage").mockImplementation(async (_environment, _tab, id) =>
      stored.find((item) => item.id === id)!,
    ),
  );
});
afterEach(() => {
  cleanup();
  for (const spy of spies.splice(0)) spy.mockRestore();
  act(() => {
    appCommandStore(agentMailStore).getState().clear();
  });
});

describe("messages a worker marked for the user", () => {
  test("show their text and a link nobody opens for the user, while still held", async () => {
    const open = spyOn(backend, "openInBrowser").mockResolvedValue(undefined as never);
    spies.push(open);
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce([
      message("a", { subject: "Approve the publish" }),
      message("bb", { needsUser: undefined }),
    ]);

    const link = await screen.findByRole("link", { name: "https://example.invalid/a" });
    expect(screen.getByText("Approve the publish")).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(link);
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://example.invalid/a"));
  });

  test("one that arrives while the mailbox is first read shows without another event", async () => {
    let answer!: () => void;
    const read = spyOn(backend, "getAgentMailMailboxes").mockImplementationOnce(() => {
      const older = mailbox();
      return new Promise<never>((resolve) => {
        answer = () => resolve({ mailboxes: [older] } as never);
      });
    });
    spies.push(read);
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce([message("a")]);
    await waitFor(() => expect(answer).toBeDefined());
    revision = 2;
    announce([message("a"), message("bb")]);
    await act(async () => answer());
    expect(await screen.findByRole("link", { name: "https://example.invalid/bb" })).toBeTruthy();
    expect(screen.getAllByRole("article")).toHaveLength(2);
  });

  test("an ordinary mailbox is not even read", async () => {
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce([message("a", { needsUser: undefined })]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mailboxReads).toBe(0);
    expect(screen.queryByLabelText("Waiting for you") === null).toBe(true);
  });

  test("a link says where it goes when its words do not, and no image is fetched", async () => {
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce([
      message("a", {
        body: "[https://good.invalid](https://other.invalid/x) ![pic](https://other.invalid/p.png)",
      }),
    ]);
    expect(await screen.findByText("(https://other.invalid/x)")).toBeTruthy();
    expect(document.querySelector("img") === null).toBe(true);
  });

  test("an address is not repeated beside a link that already shows it, however it is styled", async () => {
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    const address = "https://example.invalid/x";
    announce([
      message("a", {
        body: `[\`${address}\`](${address}) and [**${address}**](${address}), or [**Approve**](${address}/y)`,
      }),
    ]);
    expect(await screen.findByText(`(${address}/y)`)).toBeTruthy();
    expect(screen.queryByText(`(${address})`) === null).toBe(true);
  });

  test("a worker on another machine is named with it, without the coordinator's framing", async () => {
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce([
      message("a", {
        from: {
          kind: "node",
          role: "agent",
          projectId: "project",
          nodeId: "bk_leaf",
          nodeName: "Leaf",
          environmentId: "leaf-env",
          environmentName: "worker",
          tabId: "tab-1",
          title: "Claude 1",
        },
        body: `From worker. ${nodeMailReplyHint("bk_leaf")}Sign in please`,
      }),
    ]);
    expect(await screen.findByText("Sign in please")).toBeTruthy();
    expect(screen.getByRole("article").getAttribute("aria-label")).toContain("on Leaf");
    expect(screen.queryByText(/send_message/) === null).toBe(true);
    // This window does not know that machine, so there is no tab to open.
    expect(screen.queryByRole("button", { name: /^Open/ }) === null).toBe(true);
  });

  test("Dismiss is recorded and removes it", async () => {
    const seen = spyOn(backend, "markAgentMailSeen").mockImplementation(async () => {
      stored = stored.map((item) => ({ ...item, userSeenAt: "now" }));
      return stored[0]!;
    });
    spies.push(seen);
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce([message("a")]);
    fireEvent.click(await screen.findByRole("button", { name: /^Dismiss the message/ }));
    await waitFor(() => expect(screen.queryByRole("article") === null).toBe(true));
    expect(seen).toHaveBeenCalledWith(environmentId, conversation.tabId, "a");
  });

  test("a body that cannot be read says so and can be tried again", async () => {
    const read = spyOn(backend, "getAgentMailMessage").mockRejectedValueOnce(new Error("offline"));
    spies.push(read);
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce([message("a")]);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: "https://example.invalid/a" })).toBeTruthy();
  });

  test("many are bounded, newest first, and the rest are counted", async () => {
    renderInAppCommandScope(<CoordinatorWorkerPrompts snapshot={snapshot} />);
    announce(Array.from({ length: 7 }, (_, index) => message("x".repeat(index + 1))));
    expect(await screen.findAllByRole("article")).toHaveLength(5);
    expect(screen.getAllByRole("article")[0]!.getAttribute("data-user-message")).toBe("xxxxxxx");
    expect(screen.getByText("2 older messages after these")).toBeTruthy();
  });
});
