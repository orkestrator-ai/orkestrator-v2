import { describe, expect, test } from "bun:test";
import { buildInitialPromptWithAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import {
  attachmentsSteerByPath,
  autoSteerNotice,
  queuedPromptSteerable,
  deliveredSteerMessage,
  directSteerNotice,
  recoveredSteerNotice,
  queuedSteerNote,
  shouldAutoSteer,
  steerRefusalNote,
  updateSteerRefusals,
  waitingInterruptNotice,
} from "./auto-steer";

const eligible = {
  enabled: true,
  steerAvailable: true,
  command: false,
  preparedPrompt: false,
  text: "Keep it small",
  attachments: [] as readonly unknown[],
  pendingHandoff: false,
};

const shotPath = "/workspace/.orkestrator/attachments/a/shot.png";
const shot = { type: "image", path: shotPath, filename: "shot.png" };
const withShotText = buildInitialPromptWithAttachmentReferences("See this", [
  { name: "shot.png", path: shotPath },
]);

describe("shouldAutoSteer", () => {
  test("steers a plain message while the setting is on and the turn can be steered", () => {
    expect(shouldAutoSteer(eligible)).toBe(true);
  });

  test("queues whenever the setting is off or the message cannot steer", () => {
    expect(shouldAutoSteer({ ...eligible, enabled: false })).toBe(false);
    expect(shouldAutoSteer({ ...eligible, steerAvailable: false })).toBe(false);
    expect(shouldAutoSteer({ ...eligible, command: true })).toBe(false);
    expect(shouldAutoSteer({ ...eligible, preparedPrompt: true })).toBe(false);
    expect(shouldAutoSteer({ ...eligible, attachments: [shot] })).toBe(false);
    expect(shouldAutoSteer({ ...eligible, pendingHandoff: true })).toBe(false);
  });

  test("steers attachments the text names by workspace path", () => {
    expect(shouldAutoSteer({ ...eligible, text: withShotText, attachments: [shot] })).toBe(true);
    // A second file the block does not name would be lost, so it queues.
    expect(
      shouldAutoSteer({
        ...eligible,
        text: withShotText,
        attachments: [shot, { type: "file", path: "/workspace/notes.md" }],
      }),
    ).toBe(false);
    // The rule never overrides the other blockers.
    expect(
      shouldAutoSteer({ ...eligible, text: withShotText, attachments: [shot], command: true }),
    ).toBe(false);
  });
});

describe("queued item steer eligibility", () => {
  test("a path-referenced attachment steers; an unreferenced one does not", () => {
    expect(attachmentsSteerByPath("anything", undefined)).toBe(true);
    expect(attachmentsSteerByPath("anything", [])).toBe(true);
    expect(attachmentsSteerByPath(withShotText, [shot])).toBe(true);
    expect(attachmentsSteerByPath("See this", [shot])).toBe(false);
    expect(attachmentsSteerByPath(withShotText, "not a list")).toBe(false);
    // Heading text the user could type is not the marked block.
    expect(
      attachmentsSteerByPath(
        "Attached files have been saved in the workspace. Use these paths as task context:\n" +
          `- shot.png: ${shotPath}`,
        [shot],
      ),
    ).toBe(false);
  });

  test("matches the backend's reservation rule", () => {
    expect(queuedPromptSteerable({ id: "plain", text: "Go" })).toBe(true);
    expect(
      queuedPromptSteerable({ id: "shot", text: withShotText, attachments: [shot] } as never),
    ).toBe(true);
    expect(
      queuedPromptSteerable({ id: "bare", text: "See this", attachments: [shot] } as never),
    ).toBe(false);
    // Commands, annotation requests and question answers never steer, even
    // when their attachments are named by path.
    expect(
      queuedPromptSteerable({
        id: "command",
        text: withShotText,
        attachments: [shot],
        command: { kind: "typed" },
      } as never),
    ).toBe(false);
    expect(
      queuedPromptSteerable({
        id: "annotation",
        text: withShotText,
        attachments: [shot],
        origin: { kind: "web-annotation", requestId: "req", bodyHash: "hash" },
      } as never),
    ).toBe(false);
    expect(queuedPromptSteerable({ id: "async-question:q", text: "Answer" })).toBe(false);
    expect(
      queuedPromptSteerable({ id: "a", text: "Answer", requestId: "async-question:q" } as never),
    ).toBe(false);
    // A queued Resolve keeps its own guarded Build turn.
    expect(
      queuedPromptSteerable({ id: "resolve", text: "Resolve", preventPlanMode: true } as never),
    ).toBe(false);
    expect(queuedPromptSteerable({ id: "text", text: "Go", preventPlanMode: false } as never)).toBe(
      true,
    );
  });
});

describe("autoSteerNotice", () => {
  test("confirms a delivered steer", () => {
    expect(autoSteerNotice({ outcome: "applied" }, "Codex")).toEqual({
      tone: "success",
      message: "Steered the active Codex turn",
    });
  });

  test("leaves an unconfirmed steer to the recovery card", () => {
    expect(autoSteerNotice({ outcome: "unknown", requestId: "r-1" }, "Codex")).toBeNull();
  });

  test("says the message stayed queued when the steer did not land", () => {
    expect(autoSteerNotice({ outcome: "idle" }, "Codex")?.message).toBe(
      "Codex finished the turn before it could be steered, so your message is queued.",
    );
    expect(autoSteerNotice({ outcome: "mismatch" }, "Codex")?.message).toMatch(/queued instead\.$/);
    const rejected = autoSteerNotice(
      {
        outcome: "rejected",
        reason: "steer-capacity-exceeded",
        requestId: "r-2",
        message: "Steering is full for this turn.",
      },
      "Codex",
    );
    expect(rejected).toEqual({
      tone: "info",
      message:
        "The last steer attempt was refused because steering was full at the time. Your message remains queued.",
    });
  });

  test("reports a message the queue already sent as the next turn", () => {
    expect(autoSteerNotice(null, "Codex")?.message).toBe(
      "Codex finished the turn first, so your message was sent as the next turn.",
    );
  });
});

describe("queuedSteerNote", () => {
  const steerable = {
    running: true,
    providerSteers: true,
    parked: false,
    steerable: true,
    attachmentCount: 0,
    attachmentsReferencedByPath: true,
    command: false,
    label: "Claude",
  };

  test("says nothing when the row can be steered or there is no turn to steer", () => {
    expect(queuedSteerNote(steerable)).toBeUndefined();
    expect(queuedSteerNote({ ...steerable, running: false, providerSteers: false })).toBe(
      undefined,
    );
  });

  test("names why a row waits for the turn to end", () => {
    expect(queuedSteerNote({ ...steerable, providerSteers: false })).toBe(
      "Claude cannot be steered here, so this is sent when the turn ends.",
    );
    expect(queuedSteerNote({ ...steerable, parked: true })).toContain("recovery controls");
    expect(
      queuedSteerNote({
        ...steerable,
        steerable: false,
        attachmentCount: 1,
        attachmentsReferencedByPath: false,
      }),
    ).toBe("Steering carries text only, so this is sent with its attachments when the turn ends.");
    expect(queuedSteerNote({ ...steerable, steerable: false, command: true })).toContain(
      "Commands run as their own turn",
    );
    expect(queuedSteerNote({ ...steerable, steerable: false, automatedBuild: true })).toBe(
      "This automated request runs as its own Build turn, so it starts when the turn ends.",
    );
  });

  test("a row whose attachments are named by path has no text-only blocker", () => {
    expect(queuedSteerNote({ ...steerable, attachmentCount: 1 })).toBe(
      "Steering sends the attachment as a workspace file path.",
    );
    expect(queuedSteerNote({ ...steerable, attachmentCount: 2 })).toBe(
      "Steering sends the attachments as workspace file paths.",
    );
    expect(queuedSteerNote({ ...steerable, attachmentCount: 1, running: false })).toBeUndefined();
    expect(
      queuedSteerNote({ ...steerable, attachmentCount: 1, refusal: "Steering is full." }),
    ).toBe("Steering is full.");
    // A command with named attachments still waits as a command.
    expect(
      queuedSteerNote({ ...steerable, steerable: false, attachmentCount: 1, command: true }),
    ).toContain("Commands run as their own turn");
  });

  test("recovery takes priority over a historical refusal even after the turn ends", () => {
    expect(
      queuedSteerNote({ ...steerable, running: false, parked: true, refusal: "Old refusal" }),
    ).toContain("recovery controls");
  });

  test("a refusal is historical context even when another steer is available", () => {
    expect(queuedSteerNote({ ...steerable, refusal: "Steering is full." })).toBe(
      "Steering is full.",
    );
  });
});

describe("steerRefusalNote", () => {
  test("only a steer that left the message queued leaves a note", () => {
    expect(steerRefusalNote({ outcome: "applied" }, "Claude")).toBeUndefined();
    expect(steerRefusalNote({ outcome: "unknown", requestId: "r" }, "Claude")).toBeUndefined();
    expect(steerRefusalNote(null, "Claude")).toBeUndefined();
    expect(steerRefusalNote({ outcome: "mismatch" }, "Claude")).toBe(
      "The last steer attempt missed the active turn. This message remains queued.",
    );
    expect(steerRefusalNote({ outcome: "idle" }, "Claude")).toBe(
      "Claude finished the turn before the last steer attempt. This message remains queued.",
    );
  });
});

for (const reason of [
  "steer-capacity-exceeded",
  "steer-history-unavailable",
  "steer-not-recorded",
] as const) {
  test(`queued rejection ${reason} never asks for another send`, () => {
    const outcome = { outcome: "rejected" as const, reason, requestId: "r" };
    expect(steerRefusalNote(outcome, "Claude")).toContain("remains queued");
    expect(steerRefusalNote(outcome, "Claude")).not.toMatch(/send.*again|sent when/i);
    expect(autoSteerNotice(outcome, "Claude")?.message).not.toMatch(/send.*again/i);
  });
}

test("current provider and item blockers override historical refusals", () => {
  const input = {
    running: true,
    providerSteers: false,
    parked: false,
    steerable: true,
    attachmentCount: 0,
    attachmentsReferencedByPath: true,
    command: false,
    label: "Claude",
    refusal: "Old refusal",
  };
  expect(queuedSteerNote(input)).toContain("cannot be steered");
  expect(
    queuedSteerNote({
      ...input,
      providerSteers: true,
      steerable: false,
      attachmentCount: 1,
      attachmentsReferencedByPath: false,
    }),
  ).toContain("attachments");
  expect(
    queuedSteerNote({ ...input, providerSteers: true, steerable: false, command: true }),
  ).toContain("Commands");
});

test("refusal history evicts the oldest and clears a successful retry without mutating snapshots", () => {
  let history: ReadonlyMap<string, string> = new Map();
  for (let i = 0; i < 32; i++) history = updateSteerRefusals(history, String(i), "refused");
  const snapshot = history;
  history = updateSteerRefusals(history, "0", "retried");
  history = updateSteerRefusals(history, "32", "refused");
  expect(history.size).toBe(32);
  expect(history.has("1")).toBe(false);
  expect(history.get("0")).toBe("retried");
  expect(snapshot.has("1")).toBe(true);
  history = updateSteerRefusals(history, "0", steerRefusalNote({ outcome: "applied" }, "Claude"));
  expect(history.has("0")).toBe(false);
  expect(updateSteerRefusals(history, "absent", undefined)).toBe(history);
});

describe("recoveredSteerNotice", () => {
  test("says when a Retry sent a steer that never arrived as a new turn or queued it", () => {
    expect(recoveredSteerNotice({ deliveredAs: "new-turn" }, "Codex")).toEqual({
      tone: "info",
      message:
        "The steering instruction never reached its turn, so Codex received it as a new turn.",
    });
    expect(recoveredSteerNotice({ deliveredAs: "queued" }, "Codex")).toEqual({
      tone: "info",
      message:
        "The steering instruction never reached its turn, so it was queued as the next turn.",
    });
  });

  test("adds nothing when the steer reached its own turn", () => {
    expect(recoveredSteerNotice({}, "Codex")).toBeNull();
  });
});

describe("directSteerNotice", () => {
  test("names the turn a steer reached", () => {
    expect(directSteerNotice({}, "Codex")).toEqual({
      tone: "success",
      message: "Sent to the active Codex turn",
    });
    expect(directSteerNotice({}, "Codex", "the active turn")).toEqual({
      tone: "success",
      message: "Sent to the active turn",
    });
  });

  test("says how a steer that missed its turn was delivered, never as an error", () => {
    expect(directSteerNotice({ deliveredAs: "new-turn" }, "Codex")).toEqual({
      tone: "info",
      message: "Codex finished the turn first, so your message was sent as a new turn.",
    });
    expect(directSteerNotice({ deliveredAs: "queued" }, "Codex")).toEqual({
      tone: "info",
      message: "Your message missed the active turn, so it was queued as the next turn.",
    });
  });
});

describe("a steer that waits for the current step", () => {
  const waiting = { outcome: "applied", reading: "waiting" } as const;

  test("is not reported as already read", () => {
    const message = "Claude will read your message after its current step";
    expect(autoSteerNotice(waiting, "Claude")).toEqual({ tone: "success", message });
    expect(directSteerNotice(waiting, "Claude")).toEqual({ tone: "success", message });
  });

  test("an interrupting one says the step was stopped once the provider confirmed it", () => {
    const message = "Interrupted Claude. It reads your message next.";
    const interrupted = { ...waiting, interrupted: true } as const;
    expect(autoSteerNotice(interrupted, "Claude")?.message).toBe(message);
    expect(directSteerNotice(interrupted, "Claude").message).toBe(message);
    expect(deliveredSteerMessage(interrupted, "Claude", "Sent")).toBe(message);
    expect(deliveredSteerMessage({}, "Claude", "Sent")).toBe("Sent");
  });

  test("an interrupting one that missed its turn says where it went", () => {
    expect(
      directSteerNotice({ deliveredAs: "queued", interrupted: true }, "Claude").message,
    ).toContain("queued as the next turn");
  });
});

describe("waitingInterruptNotice", () => {
  test("says Interrupted only when the agent confirmed that it stopped", () => {
    expect(
      waitingInterruptNotice(
        { outcome: "applied", reading: "waiting", interrupted: true },
        "Claude",
      ),
    ).toEqual({ tone: "success", message: "Interrupted Claude. It reads your message next." });
    for (const outcome of [
      null,
      { outcome: "applied" },
      { outcome: "applied", reading: "waiting" },
      { outcome: "idle" },
      { outcome: "mismatch" },
      { outcome: "unknown" },
    ] as const) {
      expect(JSON.stringify(waitingInterruptNotice(outcome, "Claude"))).not.toContain(
        "Interrupted",
      );
    }
  });

  test("leaves the reason on the row while the message is still waiting", () => {
    for (const outcome of [
      { outcome: "applied", reading: "waiting" },
      { outcome: "mismatch" },
      { outcome: "unknown" },
    ] as const) {
      expect(waitingInterruptNotice(outcome, "Claude")).toHaveProperty("problem");
    }
    // Read, or on its way to the queue: there is no row left to carry one.
    for (const outcome of [null, { outcome: "applied" }, { outcome: "idle" }] as const) {
      expect(waitingInterruptNotice(outcome, "Claude")).toMatchObject({ tone: "info" });
    }
    // The turn can still be running: the message was taken back for another one.
    expect(waitingInterruptNotice({ outcome: "idle" }, "Claude")).toEqual({
      tone: "info",
      message: "Claude did not read this message, so it goes back to the queue.",
    });
  });
});
