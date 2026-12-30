import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  bindAgentsMdOccurrences,
  mergeOrkestratorSection,
  type AgentsMdChange,
} from "@orkestrator/protocol/agents-md-orkestrator";
import { invoke } from "@/lib/native/backend";
import {
  mockToastError,
  mockToastInfo,
  mockToastSuccess,
  mockToastWarning,
  resetSonnerMocks,
} from "../../../../../tests/mocks/sonner";
import { portalStore, type NodeActionRequestView } from "@/lib/portal/portal-store";
import { AgentsMdApprovalDialog } from "./AgentsMdApprovalDialog";
import { FederationProvider } from "./FederationProvider";
import { NodeActionRequestsDialog } from "./NodeActionRequestsDialog";

const invokeMock = invoke as unknown as ReturnType<typeof mock>;
// Restored after each test: the providers rendered here load the portal store,
// and later files in the same process read it.
const INITIAL_PORTAL = portalStore.getState();

afterEach(() => {
  cleanup();
  portalStore.store.setState(INITIAL_PORTAL, true);
  resetSonnerMocks();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

const SECTION = "## Orkestrator\n\nPreamble.\n\n- Never touch ports 34121/34122.\n";

const request: NodeActionRequestView = {
  requestId: "agents-md-1",
  kind: "update-agents-md",
  state: "pending",
  reason: "Agreed while planning",
  targets: [{ nodeId: "self", nodeName: "this machine", projectId: "p1", projectName: "widgets" }],
  requestedBy: { projectId: "p1" },
  agentsMd: {
    changes: [
      { action: "add", text: "Commit flaky-test records in the same change." },
      {
        action: "replace",
        replaces: "Never touch ports 34121/34122.",
        text: "Never bind ports 34121 or 34122.",
      },
    ],
  },
};

function backend(options: { section?: string | null; answer?: Record<string, unknown> } = {}) {
  const resolved: Array<Record<string, unknown>> = [];
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "preview_agents_md_update") {
      const section = options.section === undefined ? SECTION : options.section;
      return {
        baseBranch: "main",
        baseCommit: "b".repeat(40),
        fetched: true,
        fileExists: true,
        section: section
          ? { exists: true, text: section, entries: [] }
          : { exists: false, text: null, entries: [] },
      };
    }
    if (command === "resolve_node_action_request") {
      resolved.push(args);
      return {
        ...request,
        state: args.decision === "approve" ? "executed" : "rejected",
        result: {
          code: "pr-opened",
          message: "Opened",
          url: "https://github.com/acme/widgets/pull/9",
        },
        ...options.answer,
      };
    }
    if (command === "list_node_action_requests") return [request];
    return undefined;
  });
  return resolved;
}

const diffLines = (type: string) =>
  Array.from(screen.getByTestId("agents-md-diff").querySelectorAll(`[data-diff="${type}"]`)).map(
    (line) => line.textContent,
  );

describe("AGENTS.md approval dialog", () => {
  test("shows the section diff against the base branch; approve sends the user's edits", async () => {
    const resolved = backend();
    const settled = mock(() => {});
    render(<AgentsMdApprovalDialog request={request} onSettled={settled} />);
    const dialog = await screen.findByTestId("agents-md-request");
    expect(dialog.textContent).toContain("Agreed while planning");
    await screen.findByTestId("agents-md-diff");
    expect(diffLines("add")).toEqual([
      "+ - Never bind ports 34121 or 34122.",
      "+ - Commit flaky-test records in the same change.",
    ]);
    expect(diffLines("remove")).toEqual(["- - Never touch ports 34121/34122."]);
    expect(dialog.textContent).toContain("Compared with origin/main (bbbbbbbb)");

    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", { name: "Entry 1 text" }), {
        target: { value: "Commit flaky-test records with the fix." },
      });
    });
    expect(diffLines("add")).toContain("+ - Commit flaky-test records with the fix.");
    expect(resolved).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Approve and merge" }));
    await waitFor(() =>
      expect(resolved).toEqual([
        {
          requestId: "agents-md-1",
          decision: "approve",
          approval: {
            changes: [
              { action: "add", text: "Commit flaky-test records with the fix." },
              {
                action: "replace",
                replaces: "Never touch ports 34121/34122.",
                text: "Never bind ports 34121 or 34122.",
              },
            ],
            merge: true,
          },
        },
      ]),
    );
    await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
  });

  test("an edit that would escape the section blocks approval; decline still works", async () => {
    const resolved = backend();
    const settled = mock(() => {});
    render(<AgentsMdApprovalDialog request={request} onSettled={settled} />);
    await screen.findByTestId("agents-md-diff");
    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", { name: "Entry 1 text" }), {
        target: { value: "## Injected heading" },
      });
    });
    expect(screen.getByRole("alert").textContent).toContain("cannot start with a heading");
    const approve = screen.getByRole("button", {
      name: "Approve and merge",
    }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() =>
      expect(resolved).toEqual([{ requestId: "agents-md-1", decision: "reject" }]),
    );
  });

  test("a replacement whose original is gone is a conflict; dropping it allows approval", async () => {
    const resolved = backend({ section: "## Orkestrator\n\n- Something else\n" });
    render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
    await screen.findByTestId("agents-md-diff");
    expect(screen.getByRole("alert").textContent).toContain("no longer in the section");
    const approve = () =>
      screen.getByRole("button", { name: "Approve and merge" }) as HTMLButtonElement;
    expect(approve().disabled).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Include entry 2" }));
    });
    expect(approve().disabled).toBe(false);
    fireEvent.click(approve());
    await waitFor(() =>
      expect(resolved[0]?.approval).toEqual({
        changes: [{ action: "add", text: "Commit flaky-test records in the same change." }],
        merge: true,
      }),
    );
  });

  test("the window says approving merges, and offers opening the PR without merging second", async () => {
    const resolved = backend();
    render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
    await screen.findByTestId("agents-md-diff");
    const dialog = screen.getByTestId("agents-md-request");
    expect(dialog.textContent).toContain(
      "Approving opens a pull request for this change only and merges it",
    );
    expect(dialog.textContent).not.toContain("Nothing is merged");
    const footer = dialog.querySelector('[data-slot="dialog-footer"]')!;
    const buttons = Array.from(footer.querySelectorAll("button"));
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Decline",
      "Open PR without merging",
      "Approve and merge",
    ]);
    expect(buttons.map((button) => button.getAttribute("data-variant"))).toEqual([
      "outline",
      "outline",
      "default",
    ]);
    fireEvent.click(buttons[1]!);
    await waitFor(() => expect(resolved).toHaveLength(1));
    // Said outright, so a missing answer always means an older client.
    expect(resolved[0]).toMatchObject({ decision: "approve", approval: { merge: false } });
    await waitFor(() =>
      expect(mockToastSuccess).toHaveBeenCalledWith("Pull request opened", {
        description: "https://github.com/acme/widgets/pull/9",
      }),
    );
  });

  const url = "https://github.com/acme/widgets/pull/9";
  for (const [name, answer, toast, title, says] of [
    [
      "merged",
      { result: { code: "pr-merged", message: "Merged", url } },
      mockToastSuccess,
      "AGENTS.md change merged",
      url,
    ],
    [
      "waiting for checks",
      { state: "approved", result: { code: "pr-waiting", message: "Checks still run.", url } },
      mockToastInfo,
      "AGENTS.md change approved",
      "Checks still run.",
    ],
    [
      "refused by GitHub",
      { result: { code: "pr-not-merged", message: `Open: ${url}. A review is needed.`, url } },
      mockToastWarning,
      "Pull request opened, not merged",
      "A review is needed.",
    ],
    [
      "closed by somebody",
      { result: { code: "pr-closed", message: `Closed: ${url}`, url } },
      mockToastWarning,
      "Pull request closed, AGENTS.md not updated",
      "Closed",
    ],
    [
      "merged with something else",
      { result: { code: "pr-merged-other", message: `Another commit: ${url}`, url } },
      mockToastWarning,
      "Pull request merged, but not as you approved it",
      "Another commit",
    ],
    [
      "opened by an older machine",
      { result: { code: "pr-opened", message: "Opened", url } },
      mockToastWarning,
      "Pull request opened, not merged",
      "older Orkestrator",
    ],
  ] as const)
    test(`approving with merging, ${name}: the message says what happened`, async () => {
      backend({ answer });
      render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
      await screen.findByTestId("agents-md-diff");
      fireEvent.click(screen.getByRole("button", { name: "Approve and merge" }));
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [shown, options] = toast.mock.calls[0] as unknown as [string, { description: string }];
      expect(shown).toBe(title);
      expect(options.description).toContain(says);
    });

  for (const [name, now, toast, title, says] of [
    [
      "still running",
      { state: "approved", approval: { merge: true } },
      mockToastInfo,
      "AGENTS.md change approved",
      "still being carried out",
    ],
    [
      "merged meanwhile",
      { state: "executed", result: { code: "pr-merged", message: "Merged", url } },
      mockToastSuccess,
      "AGENTS.md change merged",
      url,
    ],
    [
      "never arrived",
      { state: "pending" },
      mockToastError,
      "Could not resolve the request",
      "connection lost",
    ],
    ["unreadable", null, mockToastWarning, "No answer about the approval", "may still go ahead"],
  ] as const)
    test(`an approval whose answer was lost, ${name}: no false failure`, async () => {
      backend();
      const fallback = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
        if (command === "resolve_node_action_request") throw new Error("connection lost");
        if (command !== "list_node_action_requests") return fallback(command, args);
        if (!now) throw new Error("connection lost");
        return [{ ...request, ...now }];
      });
      const settled = mock(() => {});
      render(<AgentsMdApprovalDialog request={request} onSettled={settled} />);
      await screen.findByTestId("agents-md-diff");
      fireEvent.click(screen.getByRole("button", { name: "Approve and merge" }));
      await waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(toast).toHaveBeenCalledTimes(1);
      const [shown, options] = toast.mock.calls[0] as unknown as [string, { description: string }];
      expect(shown).toBe(title);
      expect(options.description).toContain(says);
      if (now?.state !== "pending") expect(mockToastError).not.toHaveBeenCalled();
    });

  test("a numbered change shows its occurrence and approval binds it to the preview", async () => {
    const section = "## Orkestrator\n\n- Rule\n- Keep this.\n- RULE.\n- rule\n";
    const numbered: NodeActionRequestView = {
      ...request,
      agentsMd: {
        changes: [
          { action: "add", text: "Commit flaky-test records in the same change." },
          { action: "remove", text: "rule", occurrence: 2 },
          { action: "replace", replaces: "rule", text: "One rule.", occurrence: 3 },
        ],
      },
    };
    const resolved = backend({ section });
    render(<AgentsMdApprovalDialog request={numbered} onSettled={() => {}} />);
    await screen.findByTestId("agents-md-diff");
    const labels = screen
      .getAllByTestId("agents-md-entry")
      .map((row) => row.querySelector(".font-medium")?.textContent);
    expect(labels).toEqual(["Add", "Remove occurrence 2", "Replace occurrence 3"]);
    expect(diffLines("remove")).toEqual(["- - RULE.", "- - rule"]);
    // Dropping a row keeps the others' occurrences.
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Include entry 1" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve and merge" }));
    await waitFor(() => expect(resolved).toHaveLength(1));
    const approved = (resolved[0]!.approval as { changes: AgentsMdChange[] }).changes;
    expect(approved).toEqual(
      bindAgentsMdOccurrences(section, [
        { action: "remove", text: "rule", occurrence: 2 },
        { action: "replace", replaces: "rule", text: "One rule.", occurrence: 3 },
      ]),
    );
    expect(approved.every((change) => /^[0-9a-f]{16}$/.test(change.matchDigest ?? ""))).toBe(true);
    // The bound changes apply to the previewed section and refuse a shifted one.
    expect(mergeOrkestratorSection(section, approved).conflicts).toEqual([]);
    const shifted = mergeOrkestratorSection(
      "## Orkestrator\n\n- Keep this.\n- RULE.\n- rule\n- Rule\n",
      approved,
    );
    expect(shifted.changed).toBe(false);
    expect(shifted.conflicts.map((outcome) => outcome.detail)).toEqual([
      expect.stringContaining("changed since occurrence 2 was reviewed"),
      expect.stringContaining("changed since occurrence 3 was reviewed"),
    ]);
  });

  test("a missing section is shown as created at the end", async () => {
    backend({ section: null });
    render(
      <AgentsMdApprovalDialog
        request={{ ...request, agentsMd: { changes: [request.agentsMd!.changes[0]!] } }}
        onSettled={() => {}}
      />,
    );
    await screen.findByTestId("agents-md-diff");
    expect(screen.getByTestId("agents-md-request").textContent).toContain(
      "the section will be added at the end of AGENTS.md",
    );
    expect(diffLines("add")[0]).toBe("+ ## Orkestrator");
  });

  test("entries wrap and grow in a capped textarea but stay one line", async () => {
    backend();
    const long = `Keep ${"a long decision ".repeat(20)}on one line.`;
    render(
      <AgentsMdApprovalDialog
        request={{ ...request, agentsMd: { changes: [{ action: "add", text: long }] } }}
        onSettled={() => {}}
      />,
    );
    await screen.findByTestId("agents-md-diff");
    const entry = screen.getByRole("textbox", { name: "Entry 1 text" }) as HTMLTextAreaElement;
    expect(entry.tagName).toBe("TEXTAREA");
    expect(entry.value).toBe(long);
    expect(entry.maxLength).toBe(500);
    expect(entry.getAttribute("wrap")).toBeNull();
    expect(entry.className).toContain("field-sizing-content");
    expect(entry.className).toContain("max-h-[calc(8lh+0.75rem+2px)]");

    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    entry.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    const composing = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    entry.dispatchEvent(composing);
    expect(composing.defaultPrevented).toBe(false);

    await act(async () => {
      fireEvent.change(entry, { target: { value: "Pasted\nacross\nthree lines" } });
    });
    expect(entry.value).toBe("Pasted across three lines");
    expect(diffLines("add")).toContain("+ - Pasted across three lines");
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("entries and diff scroll between a fixed header and footer", async () => {
    backend();
    const long = (n: number) => `Decision ${n}: ${"keep this entry readable in full ".repeat(12)}`;
    render(
      <AgentsMdApprovalDialog
        request={{
          ...request,
          agentsMd: {
            changes: [1, 2, 3, 4, 5, 6].map((n) => ({ action: "add" as const, text: long(n) })),
          },
        }}
        onSettled={() => {}}
      />,
    );
    await screen.findByTestId("agents-md-diff");
    const dialog = screen.getByTestId("agents-md-request");
    const body = screen.getByTestId("agents-md-body");
    expect(dialog.className).toContain("flex-col");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("min-h-0");
    expect(body.contains(screen.getByTestId("agents-md-diff"))).toBe(true);
    expect(screen.getAllByTestId("agents-md-entry")).toHaveLength(6);
    for (const name of ["Decline", "Open PR without merging", "Approve and merge"]) {
      const button = screen.getByRole("button", { name });
      expect(body.contains(button)).toBe(false);
      expect(button.closest('[data-slot="dialog-footer"]')?.className).toContain("shrink-0");
    }
  });

  test("paste falls back to a normalized selection replacement without an editing command", async () => {
    backend();
    render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
    await screen.findByTestId("agents-md-diff");
    const entry = screen.getByRole("textbox", { name: "Entry 1 text" }) as HTMLTextAreaElement;
    const original = entry.value;
    entry.focus();
    entry.setSelectionRange(0, 6);
    await act(async () => {
      fireEvent.paste(entry, {
        clipboardData: { getData: () => "Save\nthese\u2028decisions" },
      });
    });
    expect(entry.value).toBe(`Save these decisions${original.slice(6)}`);
    expect(diffLines("add")).toContain(`+ - ${entry.value}`);
  });

  test("an unchecked row's entry is disabled", async () => {
    backend();
    render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
    await screen.findByTestId("agents-md-diff");
    const entry = screen.getByRole("textbox", { name: "Entry 2 text" }) as HTMLTextAreaElement;
    expect(entry.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Include entry 2" }));
    });
    expect(entry.disabled).toBe(true);
  });

  test("the coordinator request dialog routes AGENTS.md requests here", async () => {
    backend();
    render(
      <FederationProvider>
        <NodeActionRequestsDialog />
      </FederationProvider>,
    );
    expect((await screen.findByTestId("agents-md-request")).textContent).toContain(
      "Save decisions to AGENTS.md?",
    );
  });
});

test("pending preview blocks approval but permits decline", async () => {
  const resolved = backend();
  const fallback = invokeMock.getMockImplementation()!;
  invokeMock.mockImplementation((command: string, args: Record<string, unknown>) =>
    command === "preview_agents_md_update" ? new Promise(() => {}) : fallback(command, args),
  );
  render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
  const approve = screen.getByRole("button", { name: "Approve and merge" }) as HTMLButtonElement;
  expect(approve.disabled).toBe(true);
  fireEvent.click(approve);
  expect(resolved).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  await waitFor(() =>
    expect(resolved).toEqual([{ requestId: request.requestId, decision: "reject" }]),
  );
});

test("failed preview blocks approval; retry enables it after a valid diff", async () => {
  const resolved = backend();
  const fallback = invokeMock.getMockImplementation()!;
  let attempts = 0;
  invokeMock.mockImplementation((command: string, args: Record<string, unknown>) => {
    if (command === "preview_agents_md_update" && attempts++ === 0)
      return Promise.reject(new Error("node offline"));
    return fallback(command, args);
  });
  render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
  await screen.findByText(/node offline/);
  const approve = () =>
    screen.getByRole("button", { name: "Approve and merge" }) as HTMLButtonElement;
  expect(approve().disabled).toBe(true);
  fireEvent.click(approve());
  expect(resolved).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
  await screen.findByTestId("agents-md-diff");
  expect(approve().disabled).toBe(false);
});

test("a merge exception blocks approval", async () => {
  const resolved = backend({ section: "## Orkestrator\n- a\n## Orkestrator\n- b\n" });
  render(<AgentsMdApprovalDialog request={request} onSettled={() => {}} />);
  await screen.findByText(/more than one/);
  const approve = screen.getByRole("button", { name: "Approve and merge" }) as HTMLButtonElement;
  expect(approve.disabled).toBe(true);
  fireEvent.click(approve);
  expect(resolved).toEqual([]);
});
