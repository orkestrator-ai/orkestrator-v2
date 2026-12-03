import { describe, expect, test } from "bun:test";
import { type AgentInteractionRequest } from "@orkestrator/protocol/agent-interactions";
import {
  httpProvider,
  piConnection,
  declineResolution,
  answerResolution,
} from "./agent-provider-test-support.js";

describe("Pi interaction adapter", () => {
  test("Pi approvals map through the Codex shapes and answer with a decision", async () => {
    const requestedAt = Date.now();
    const expiresAt = requestedAt + 60_000;
    const hold = { available: true };
    // What `publicApprovals` in `bridges/pi-bridge/src/interactions.ts` serves.
    let approvals: Array<Record<string, unknown>> = [
      {
        approvalId: "pi-command",
        requestedAt,
        expiresAt,
        hold,
        reason: "Pi requested to run the bash tool.",
        kind: "command",
        command: "make release",
        cwd: "/workspace",
      },
      {
        approvalId: "pi-edit",
        requestedAt,
        expiresAt,
        hold,
        reason: "Pi requested to run the edit tool.",
        kind: "file-change",
        changes: [{ path: "src/a.ts", kind: "update" }],
      },
      {
        approvalId: "pi-write-no-path",
        requestedAt,
        expiresAt,
        hold,
        reason: "Pi requested to run the write tool.",
        kind: "file-change",
        changes: [],
        actionable: false,
      },
    ];
    const writes: Array<{ url: string; body: unknown }> = [];
    const { provider } = httpProvider((url, init) => {
      if (url.endsWith("/approvals")) return Response.json({ approvals, revision: 1 });
      if (url.endsWith("/interactions")) return Response.json({ interactions: [], revision: 1 });
      writes.push({ url, body: JSON.parse(String(init.body)) });
      approvals = approvals.filter((entry) => !url.endsWith(`/${String(entry.approvalId)}`));
      return Response.json({ resolved: true });
    }, piConnection);

    const { requests } = await provider.interactions!.listPendingInteractions("session-1");
    expect(requests.map(({ kind }) => kind)).toEqual([
      "command-approval",
      "file-approval",
      "file-approval",
    ]);
    const [command, edit, pathless] = requests as [
      AgentInteractionRequest,
      AgentInteractionRequest,
      AgentInteractionRequest,
    ];
    expect(command.presentation).toMatchObject({
      title: "Approve command",
      body: "Reason: Pi requested to run the bash tool.\nCommand: make release\nWorking directory: /workspace",
      confirmDisabled: false,
    });
    expect(edit.presentation).toMatchObject({
      title: "Approve file changes",
      body: "Reason: Pi requested to run the edit tool.\nChange: update: src/a.ts",
      confirmDisabled: false,
    });
    // Pi has no session-wide grant, so none is offered.
    expect(edit.presentation.approveForSessionLabel).toBeUndefined();
    expect(pathless.presentation.confirmDisabled).toBe(true);

    // A change nobody can name, and a session grant Pi cannot honour, are
    // refused before anything reaches the bridge.
    await expect(
      provider.interactions!.resolveInteraction(
        "session-1",
        pathless.id,
        answerResolution(pathless),
      ),
    ).resolves.toMatchObject({ result: "rejected" });
    await expect(
      provider.interactions!.resolveInteraction("session-1", edit.id, {
        ...answerResolution(edit),
        action: "approve-for-session",
        answer: undefined,
      }),
    ).resolves.toMatchObject({ result: "rejected" });
    expect(writes).toEqual([]);

    await expect(
      provider.interactions!.resolveInteraction("session-1", edit.id, answerResolution(edit)),
    ).resolves.toMatchObject({ result: "applied" });
    await expect(
      provider.interactions!.resolveInteraction(
        "session-1",
        command.id,
        declineResolution(command),
      ),
    ).resolves.toMatchObject({ result: "applied" });
    await expect(
      provider.interactions!.resolveInteraction(
        "session-1",
        pathless.id,
        declineResolution(pathless),
      ),
    ).resolves.toMatchObject({ result: "applied" });
    // The Pi bridge allows only an explicit `approve`; anything else denies.
    expect(writes).toEqual([
      { url: expect.stringContaining("/approvals/pi-edit"), body: { decision: "approve" } },
      { url: expect.stringContaining("/approvals/pi-command"), body: { decision: "deny" } },
      {
        url: expect.stringContaining("/approvals/pi-write-no-path"),
        body: { decision: "deny" },
      },
    ]);
  });

  test("an extension dialog maps by its blockedKind: permission approval, question, sign-in", async () => {
    const requestedAt = Date.now();
    const expiresAt = requestedAt + 60_000;
    const hold = { available: true };
    // What `publicApprovals` and `publicDialogs` in the Pi bridge serve for
    // `ctx.ui.confirm()` marked permission, `select()` and `input()` marked auth.
    let approvals: Array<Record<string, unknown>> = [
      {
        approvalId: "pi-dialog-permission",
        requestedAt,
        expiresAt,
        hold,
        kind: "permission",
        title: "Delete the release branch?",
        reason: "This cannot be undone.",
      },
    ];
    let interactions: Array<Record<string, unknown>> = [
      {
        interactionId: "pi-dialog-question",
        kind: "question",
        blockedKind: "question",
        requestedAt,
        expiresAt,
        hold,
        isBlocking: true,
        questions: [
          {
            id: "answer",
            question: "Which target?",
            options: [
              { label: "staging", value: "0" },
              { label: "production", value: "1" },
            ],
            isOther: false,
            isSecret: false,
          },
        ],
      },
      {
        interactionId: "pi-dialog-auth",
        kind: "question",
        blockedKind: "auth",
        requestedAt,
        expiresAt,
        hold,
        isBlocking: true,
        message: "Paste the API key",
        questions: [
          {
            id: "answer",
            question: "API key",
            header: "Sign-in requested",
            options: [],
            isOther: false,
            isSecret: true,
          },
        ],
      },
    ];
    const writes: Array<{ url: string; body: unknown }> = [];
    const { provider } = httpProvider((url, init) => {
      if (url.endsWith("/approvals")) return Response.json({ approvals, revision: 1 });
      if (url.endsWith("/interactions")) return Response.json({ interactions, revision: 1 });
      writes.push({ url, body: JSON.parse(String(init.body)) });
      approvals = approvals.filter((entry) => !url.endsWith(`/${String(entry.approvalId)}`));
      interactions = interactions.filter(
        (entry) => !url.endsWith(`/${String(entry.interactionId)}`),
      );
      return Response.json({ resolved: true });
    }, piConnection);

    const { requests } = await provider.interactions!.listPendingInteractions("session-1");
    expect(requests.map(({ kind }) => kind)).toEqual(["permission", "question", "question"]);
    const [permission, question, auth] = requests as [
      AgentInteractionRequest,
      AgentInteractionRequest,
      AgentInteractionRequest,
    ];
    expect(permission.presentation).toMatchObject({
      title: "Delete the release branch?",
      body: "Reason: This cannot be undone.",
      confirmDisabled: false,
    });
    expect(question.presentation.title).toBe("Pi needs input");
    expect(question.presentation.questions[0]?.options.map((option) => option.label)).toEqual([
      "staging",
      "production",
    ]);
    expect(auth.presentation).toMatchObject({ title: "Pi needs you to sign in" });
    expect(auth.presentation.questions[0]).toMatchObject({ secret: true, allowFreeText: true });

    for (const request of [permission, question, auth]) {
      await expect(
        provider.interactions!.resolveInteraction(
          "session-1",
          request.id,
          answerResolution(request),
        ),
      ).resolves.toMatchObject({ result: "applied" });
    }
    expect(writes).toEqual([
      {
        url: expect.stringContaining("/approvals/pi-dialog-permission"),
        body: { decision: "approve" },
      },
      {
        url: expect.stringContaining("/interactions/pi-dialog-question"),
        body: { action: "accept", answers: { answer: ["0"] } },
      },
      {
        url: expect.stringContaining("/interactions/pi-dialog-auth"),
        body: { action: "accept", answers: { answer: ["safe answer"] } },
      },
    ]);
  });
});
