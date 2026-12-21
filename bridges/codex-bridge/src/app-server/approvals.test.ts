/**
 * Covers the descriptor built from raw params and the per-method response mapping.
 *
 * The shapes here are checked against the pinned bindings under
 * `generated/typescript/`, not against memory: the v2 and legacy methods disagree
 * about nearly every field name, and getting one wrong means either a hung turn or
 * an action authorised that the user declined.
 */
import { describe, expect, test } from "bun:test";
import {
  APPROVAL_DECISIONS,
  buildApprovalResponse,
  describeApproval,
  describeApprovalOutcome,
  isApprovalDecision,
  isInteractiveApprovalMethod,
  type ApprovalDecision,
  type ApprovalRequest,
} from "./approvals.js";

function describeWith(method: Parameters<typeof describeApproval>[0]["method"], params: unknown) {
  return describeApproval({
    approvalId: "apr-1-1",
    method,
    params,
    generation: 1,
    requestedAt: 1_000,
    expiresAt: 301_000,
  });
}

describe("isInteractiveApprovalMethod", () => {
  test("accepts the approval methods and rejects the rest", () => {
    expect(isInteractiveApprovalMethod("item/commandExecution/requestApproval")).toBe(true);
    expect(isInteractiveApprovalMethod("item/fileChange/requestApproval")).toBe(true);
    expect(isInteractiveApprovalMethod("item/permissions/requestApproval")).toBe(true);
    expect(isInteractiveApprovalMethod("execCommandApproval")).toBe(true);
    expect(isInteractiveApprovalMethod("applyPatchApproval")).toBe(true);

    // Not approvals: these need form UI or are ours to execute, so they keep the
    // existing automatic handling.
    expect(isInteractiveApprovalMethod("item/tool/requestUserInput")).toBe(false);
    expect(isInteractiveApprovalMethod("mcpServer/elicitation/request")).toBe(false);
    expect(isInteractiveApprovalMethod("item/tool/call")).toBe(false);
    expect(isInteractiveApprovalMethod("attestation/generate")).toBe(false);
  });
});

describe("describeApproval", () => {
  test("reads the v2 command approval shape", () => {
    const approval = describeWith("item/commandExecution/requestApproval", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      startedAtMs: 5,
      command: "rm -rf build",
      cwd: "/workspace",
      reason: "needs write access outside the sandbox",
      networkApprovalContext: { host: "registry.npmjs.org", protocol: "https" },
    });

    expect(approval.kind).toBe("command");
    expect(approval.threadId).toBe("thread-1");
    expect(approval.turnId).toBe("turn-1");
    expect(approval.itemId).toBe("item-1");
    expect(approval.command).toBe("rm -rf build");
    expect(approval.cwd).toBe("/workspace");
    expect(approval.reason).toBe("needs write access outside the sandbox");
    expect(approval.networkHost).toBe("registry.npmjs.org");
    expect(approval.supportsApproveForSession).toBe(true);
    expect(approval.actionable).toBe(true);
    // Timestamps come from our clock, not app-server's `startedAtMs`, so the UI
    // countdown cannot be skewed by a clock difference in the child.
    expect(approval.requestedAt).toBe(1_000);
    expect(approval.expiresAt).toBe(301_000);
  });

  test("a managed-network approval, which has no command, can be approved", () => {
    // The params real Codex 0.166.0 sent for a blocked host (#1325).
    const params = {
      kind: "command",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "network#local#http#probe-host.example.test#80#0c70e7ad",
      startedAtMs: 5,
      environmentId: "local",
      reason: "Network access to probe-host.example.test requires approval",
      networkApprovalContext: { host: "probe-host.example.test", protocol: "http" },
      proposedNetworkPolicyAmendments: [
        { host: "probe-host.example.test", action: "allow" },
        { host: "probe-host.example.test", action: "deny" },
      ],
      availableDecisions: [
        "accept",
        "acceptForSession",
        {
          applyNetworkPolicyAmendment: {
            network_policy_amendment: { host: "probe-host.example.test", action: "allow" },
          },
        },
        "cancel",
      ],
    };
    const approval = describeWith("item/commandExecution/requestApproval", params);

    expect(approval.command).toBeUndefined();
    expect(approval.networkHost).toBe("probe-host.example.test");
    expect(approval.actionable).toBe(true);
    expect(approval.ruleEligible).toBe(true);
    expect(approval).not.toHaveProperty("amendments");
    expect(
      buildApprovalResponse("item/commandExecution/requestApproval", "approve", params).result,
    ).toEqual({ decision: "accept" });
    expect(describeApprovalOutcome(approval, "deny", "answered")).toBe(
      "You declined permission to reach `probe-host.example.test`.",
    );
  });

  test("a network approval with only a display command stays ineligible for a rule", () => {
    const approval = describeWith("item/commandExecution/requestApproval", {
      commandActions: [{ type: "unknown", command: "curl one.example" }],
      networkApprovalContext: { host: "one.example", protocol: "https" },
    });
    expect(approval.actionable).toBe(true);
    expect(approval.ruleEligible).toBeUndefined();
    expect(
      describeWith("execCommandApproval", {
        networkApprovalContext: { host: "one.example", protocol: "https" },
      }).ruleEligible,
    ).toBeUndefined();
  });

  test("never offers the policy amendments app-server proposes", () => {
    // Accepting one saves a rule in the user's Codex home that Orkestrator
    // can list read-only but cannot revoke (#1325), so the descriptor
    // carries none.
    const approval = describeWith("item/commandExecution/requestApproval", {
      threadId: "thread-1",
      command: "curl https://one.example",
      proposedExecpolicyAmendment: ["allow curl"],
      proposedNetworkPolicyAmendments: [
        { host: "one.example", action: "allow" },
        { host: "two.example", action: "deny" },
      ],
    });

    expect(approval).not.toHaveProperty("amendments");
    expect(JSON.stringify(approval)).not.toContain("two.example");
    // The command prefix survives only as a hint for an Orkestrator rule
    // (todo 0723 (retired)); no answer can send it back as an amendment.
    expect(approval.proposedCommandPrefix).toEqual(["allow curl"]);
    expect(approval.actionable).toBe(true);
  });

  test("marks only exactly-known operations as rule-eligible", () => {
    const command = describeWith("item/commandExecution/requestApproval", {
      threadId: "thread-1",
      kind: "command",
      command: "/bin/zsh -lc 'npm test'",
    });
    expect(command.ruleEligible).toBe(true);
    // Older servers omit `kind`; it defaults to `command`.
    expect(
      describeWith("item/commandExecution/requestApproval", { command: "npm test" }).ruleEligible,
    ).toBe(true);
    // Input to a running terminal is never a command a rule may answer.
    expect(
      describeWith("item/commandExecution/requestApproval", {
        kind: "writeStdin",
        command: "npm test",
      }),
    ).not.toHaveProperty("ruleEligible");
    // A command rebuilt from commandActions, or a lossy legacy argv join.
    expect(
      describeWith("item/commandExecution/requestApproval", {
        commandActions: [{ type: "unknown", command: "npm test" }],
      }),
    ).not.toHaveProperty("ruleEligible");
    expect(
      describeWith("execCommandApproval", { command: ["bash", "-lc", "npm test"] }),
    ).not.toHaveProperty("ruleEligible");
    // A file change asking for a write root widens the sandbox.
    expect(describeWith("item/fileChange/requestApproval", { grantRoot: "/" })).not.toHaveProperty(
      "ruleEligible",
    );
    expect(describeWith("item/fileChange/requestApproval", {}).ruleEligible).toBe(true);
    expect(
      describeWith("item/permissions/requestApproval", { permissions: { network: {} } }),
    ).not.toHaveProperty("ruleEligible");
  });

  test("a sandbox retry with the same item needs a separate one-time answer", () => {
    const method = "item/commandExecution/requestApproval";
    const initial = { itemId: "id", kind: "command", command: "echo ok", approvalId: null };
    expect(describeWith(method, initial).ruleEligible).toBe(true);
    const retry = { ...initial, approvalId: "retry" };
    const approval = describeWith(method, retry);
    expect(approval.humanRequired).toBe(true);
    expect(approval.ruleEligible).toBeUndefined();
    expect(approval.supportsApproveForSession).toBe(false);
    expect(buildApprovalResponse(method, "approve-for-session", retry).result).toEqual({
      decision: "accept",
    });
  });

  test("a humanCommand is a person's to answer: never rule-eligible, one-time only", () => {
    // Synthetic 0.167.0 payload: app-server sends this kind only to a client
    // that declares `experimentalApi` and `requiredHumanApproval`, which this
    // bridge does not yet do.
    const described = describeWith("item/commandExecution/requestApproval", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      kind: "humanCommand",
      command: "/bin/zsh -lc 'git push --force'",
      cwd: "/w",
      reason: "A managed rule requires a person to approve this command.",
      proposedExecpolicyAmendment: ["git", "push"],
    });
    expect(described).toMatchObject({
      kind: "command",
      command: "/bin/zsh -lc 'git push --force'",
      actionable: true,
      humanRequired: true,
      supportsApproveForSession: false,
    });
    expect(described).not.toHaveProperty("ruleEligible");
    expect(described).not.toHaveProperty("proposedCommandPrefix");
    // Every other command kind keeps the session-wide answer and no marker.
    for (const kind of ["command", "writeStdin", undefined]) {
      const other = describeWith("item/commandExecution/requestApproval", {
        kind,
        command: "npm test",
      });
      expect(other).not.toHaveProperty("humanRequired");
      expect(other.supportsApproveForSession).toBe(true);
    }
    // The marker belongs to the v2 command method only.
    expect(
      describeWith("execCommandApproval", { kind: "humanCommand", command: ["ls"] }),
    ).not.toHaveProperty("humanRequired");
  });

  test("drops an oversized or malformed prefix proposal", () => {
    for (const proposal of [
      [],
      [""],
      Array.from({ length: 17 }, () => "a"),
      ["x".repeat(257)],
      "npm",
    ]) {
      expect(
        describeWith("item/commandExecution/requestApproval", {
          command: "npm test",
          proposedExecpolicyAmendment: proposal,
        }),
      ).not.toHaveProperty("proposedCommandPrefix");
    }
  });

  test("uses commandActions when the top-level command is absent", () => {
    const approval = describeWith("item/commandExecution/requestApproval", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      commandActions: [
        {
          type: "read",
          command: "cat package.json",
          name: "package.json",
          path: "package.json",
        },
      ],
    });

    expect(approval.command).toBe("cat package.json");
    expect(approval.actionable).toBe(true);
  });

  test("joins legacy argv into a displayable command", () => {
    const approval = describeWith("execCommandApproval", {
      conversationId: "thread-legacy",
      callId: "call-9",
      command: ["bash", "-lc", "ls -1"],
      cwd: "/workspace",
    });

    // The legacy method sends argv and spells the thread `conversationId`.
    expect(approval.threadId).toBe("thread-legacy");
    expect(approval.itemId).toBe("call-9");
    expect(approval.command).toBe("bash -lc ls -1");
  });

  test("reads the legacy patch approval's fileChanges map", () => {
    const approval = describeWith("applyPatchApproval", {
      conversationId: "thread-1",
      callId: "call-1",
      fileChanges: {
        "/workspace/a.ts": { type: "update", unified_diff: "…", move_path: null },
        "/workspace/b.ts": { type: "add", content: "new" },
      },
      grantRoot: "/workspace",
    });

    expect(approval.kind).toBe("file-change");
    expect(approval.changes).toEqual([
      { path: "/workspace/a.ts", kind: "update" },
      { path: "/workspace/b.ts", kind: "add" },
    ]);
    expect(approval.grantRoot).toBe("/workspace");
  });

  test("the v2 file-change descriptor is non-actionable until runtime adds its item", () => {
    // Its params are ids plus a reason; the changes live on the fileChange item
    // the UI already holds. An empty `changes` is correct, not a parse failure.
    const approval = describeWith("item/fileChange/requestApproval", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      startedAtMs: 5,
      reason: "write outside the workspace",
    });

    expect(approval.kind).toBe("file-change");
    expect(approval.changes).toBeUndefined();
    expect(approval.reason).toBe("write outside the workspace");
    expect(approval.actionable).toBe(false);
  });

  test("reads a permission escalation request", () => {
    const approval = describeWith("item/permissions/requestApproval", {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      cwd: "/workspace",
      reason: "needs network access",
      permissions: { network: { allowAll: true }, fileSystem: null },
    });

    expect(approval.kind).toBe("permissions");
    // Only whether each class was requested — never the profile itself, which the
    // UI has no way to render meaningfully.
    expect(approval.permissions).toEqual({ network: true, fileSystem: false });
    expect(approval.actionable).toBe(true);
  });

  test("survives entirely absent params", () => {
    // Every field is optional in the protocol; a malformed request must still
    // produce a usable prompt rather than throwing in the read-loop handoff.
    const approval = describeWith("item/commandExecution/requestApproval", undefined);
    expect(approval.kind).toBe("command");
    expect(approval.threadId).toBeNull();
    expect(approval.command).toBeUndefined();
    expect(approval.actionable).toBe(false);
  });

  test("ignores malformed change entries rather than emitting empty paths", () => {
    const approval = describeWith("applyPatchApproval", {
      conversationId: "t",
      fileChanges: { "/ok.ts": { type: "delete", content: "" } },
    });
    expect(approval.changes).toEqual([{ path: "/ok.ts", kind: "delete" }]);
  });
});

describe("buildApprovalResponse", () => {
  test("maps v2 command decisions onto the protocol enum", () => {
    const method = "item/commandExecution/requestApproval" as const;
    expect(buildApprovalResponse(method, "approve", {}).result).toEqual({ decision: "accept" });
    expect(buildApprovalResponse(method, "approve-for-session", {}).result).toEqual({
      decision: "acceptForSession",
    });
    expect(buildApprovalResponse(method, "deny", {}).result).toEqual({ decision: "decline" });
    expect(buildApprovalResponse(method, "cancel", {}).result).toEqual({ decision: "cancel" });
  });

  test("a humanCommand answers with a one-time decision only", () => {
    const method = "item/commandExecution/requestApproval" as const;
    const params = { kind: "humanCommand", command: "git push --force" };
    expect(buildApprovalResponse(method, "approve", params).result).toEqual({
      decision: "accept",
    });
    // A stale client asking to stop being asked still gets only this once.
    expect(buildApprovalResponse(method, "approve-for-session", params).result).toEqual({
      decision: "accept",
    });
    expect(buildApprovalResponse(method, "deny", params).result).toEqual({ decision: "decline" });
    expect(buildApprovalResponse(method, "cancel", params).result).toEqual({ decision: "cancel" });
  });

  test("maps v2 file-change decisions the same way", () => {
    const method = "item/fileChange/requestApproval" as const;
    expect(buildApprovalResponse(method, "approve", {}).result).toEqual({ decision: "accept" });
    expect(buildApprovalResponse(method, "deny", {}).result).toEqual({ decision: "decline" });
  });

  test("never answers with a policy amendment, even when one was proposed", () => {
    const params = {
      proposedExecpolicyAmendment: ["allow bun test"],
      proposedNetworkPolicyAmendments: [{ host: "one.example", action: "allow" }],
    };
    for (const method of [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
    ] as const) {
      for (const decision of APPROVAL_DECISIONS) {
        const wire = JSON.stringify(buildApprovalResponse(method, decision, params).result);
        expect(wire).not.toContain("acceptWithExecpolicyAmendment");
        expect(wire).not.toContain("applyNetworkPolicyAmendment");
      }
    }
    expect(
      buildApprovalResponse("item/commandExecution/requestApproval", "approve", params).result,
    ).toEqual({ decision: "accept" });
  });

  test("rejects the retired amendment decisions", () => {
    // An older backend or a hand-made request must not reach a granting arm.
    expect(isApprovalDecision("approve-with-execpolicy-amendment")).toBe(false);
    expect(isApprovalDecision("approve-with-network-amendment")).toBe(false);
  });

  test("maps legacy decisions onto ReviewDecision", () => {
    const method = "execCommandApproval" as const;
    expect(buildApprovalResponse(method, "approve", {}).result).toEqual({ decision: "approved" });
    expect(buildApprovalResponse(method, "approve-for-session", {}).result).toEqual({
      decision: "approved_for_session",
    });
    // `ReviewDecision` has a real `abort`, which is a better cancel than a denial.
    expect(buildApprovalResponse(method, "cancel", {}).result).toEqual({ decision: "abort" });
    expect(buildApprovalResponse(method, "deny", {}).result).toEqual({
      decision: { denied: { rejection: "The user declined this action" } },
    });
  });

  test("granting permissions echoes back exactly what was requested", () => {
    const params = {
      permissions: { network: { allowAll: true }, fileSystem: { writeRoots: ["/tmp"] } },
    };
    const granted = buildApprovalResponse("item/permissions/requestApproval", "approve", params)
      .result as { permissions: Record<string, unknown>; scope: string };

    expect(granted.permissions).toEqual(params.permissions);
    expect(granted.scope).toBe("turn");
  });

  test("granting for the session widens only the scope, never the profile", () => {
    const params = { permissions: { network: { allowAll: true }, fileSystem: null } };
    const granted = buildApprovalResponse(
      "item/permissions/requestApproval",
      "approve-for-session",
      params,
    ).result as { permissions: Record<string, unknown>; scope: string };

    expect(granted.scope).toBe("session");
    // fileSystem was not requested, so it must not appear in the grant.
    expect(granted.permissions).toEqual({ network: { allowAll: true } });
  });

  test("denying permissions grants an empty profile rather than erroring", () => {
    // An empty grant is protocol-valid and lets the turn continue sandboxed; a
    // JSON-RPC error would fail the turn outright.
    const denied = buildApprovalResponse("item/permissions/requestApproval", "deny", {
      permissions: { network: { allowAll: true }, fileSystem: null },
    }).result as { permissions: Record<string, unknown>; scope: string };

    expect(denied.permissions).toEqual({});
    expect(denied.scope).toBe("turn");
  });

  test("an unknown future decision fails closed for permission grants", () => {
    const result = buildApprovalResponse(
      "item/permissions/requestApproval",
      "future-decision" as ApprovalDecision,
      { permissions: { network: { allowAll: true } } },
    ).result as { permissions: Record<string, unknown> };
    expect(result.permissions).toEqual({});
  });
});

describe("describeApprovalOutcome", () => {
  const base: ApprovalRequest = {
    approvalId: "apr-1-1",
    kind: "command",
    method: "item/commandExecution/requestApproval",
    threadId: "t",
    turnId: "u",
    itemId: "i",
    generation: 1,
    requestedAt: 0,
    expiresAt: 1,
    command: "rm -rf /",
    supportsApproveForSession: true,
    actionable: true,
  };

  test("says nothing when the user approved", () => {
    // An approval needs no transcript note; the command itself is the evidence.
    expect(describeApprovalOutcome(base, "approve", "answered")).toBeNull();
    expect(describeApprovalOutcome(base, "approve-for-session", "answered")).toBeNull();
    expect(describeApprovalOutcome(base, "withdrawn", "withdrawn")).toBeNull();
  });

  test("explains each non-approval outcome and names the command", () => {
    expect(describeApprovalOutcome(base, "deny", "answered")).toContain("You declined");
    expect(describeApprovalOutcome(base, "deny", "answered")).toContain("rm -rf /");
    expect(describeApprovalOutcome(base, "cancel", "answered")).toContain("cancelled the turn");
    expect(describeApprovalOutcome(base, "deny", "timed-out")).toContain("expired");
    expect(describeApprovalOutcome(base, "deny", "engine-restarted")).toContain("restarted");
    expect(describeApprovalOutcome(base, "deny", "session-closed")).toContain("session closed");
    expect(describeApprovalOutcome(base, "deny", "auto-declined")).toContain(
      "interactive approval is not available",
    );
  });

  test("reads correctly for file changes and permissions", () => {
    const patch: ApprovalRequest = {
      ...base,
      kind: "file-change",
      command: undefined,
      changes: [
        { path: "/a", kind: "update" },
        { path: "/b", kind: "add" },
      ],
    };
    expect(describeApprovalOutcome(patch, "deny", "answered")).toContain("change 2 file(s)");

    const permissions: ApprovalRequest = { ...base, kind: "permissions", command: undefined };
    expect(describeApprovalOutcome(permissions, "deny", "timed-out")).toContain(
      "additional permissions",
    );
  });
});

describe("isApprovalDecision", () => {
  test("accepts the six decisions and nothing else", () => {
    for (const decision of APPROVAL_DECISIONS) expect(isApprovalDecision(decision)).toBe(true);
    for (const input of ["accept", "yes", "", null, undefined, 1, {}]) {
      expect(isApprovalDecision(input)).toBe(false);
    }
  });
});

test.each(["/outside/target", "/workspace/.env", "src/renamed.ts"])(
  "legacy patch retains rename destination %s",
  (destination) => {
    const request = describeWith("applyPatchApproval", {
      fileChanges: {
        "src/allowed.ts": { type: "update", move_path: destination, unified_diff: "" },
      },
    });
    expect(request.changes).toEqual([
      { path: "src/allowed.ts", kind: "update", movePath: destination },
    ]);
  },
);
