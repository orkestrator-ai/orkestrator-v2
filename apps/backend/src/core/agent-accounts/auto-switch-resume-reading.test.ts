/** What the auto-switcher tells a pending "Resume at reset" about an account's room. */
import { describe, expect, test } from "bun:test";
import type {
  AgentAccountSummary,
  AgentSessionAccount,
} from "@orkestrator/protocol/agent-accounts";
import type { PlanUsageSnapshot } from "@orkestrator/protocol/plan-usage";
import { AgentAccountAutoSwitcher } from "./auto-switch.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const HOUR = 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function account(id: string): AgentAccountSummary {
  return {
    id,
    platform: "claude",
    label: `${id}@example.com`,
    isDefault: false,
    isActive: false,
    signedIn: true,
    identity: { email: `${id}@example.com` },
  };
}

function harness(session: AgentSessionAccount | null) {
  const state = {
    now: NOW,
    usedPercent: 100,
    fails: false,
    session,
  };
  const reads: Array<{ accountId: string; force: boolean }> = [];
  const accounts = [account("first"), account("second")];
  const switcher = new AgentAccountAutoSwitcher({
    settings: async () => ({ claude: { enabled: false, excludedEmails: [] } }),
    snapshot: async () => ({
      accounts,
      active: { claude: "first", codex: "default" },
      autoSwitch: { claude: { mode: "off", includedAccountIds: [] } },
    }),
    readUsage: async (_platform, accountId, { force }) => {
      reads.push({ accountId, force });
      if (state.fails) throw new Error("offline");
      return {
        platform: "claude",
        status: "ok",
        windows: [
          { window: "seven_day", usedPercent: state.usedPercent, resetsAt: iso(NOW + 9 * HOUR) },
        ],
        fetchedAt: iso(state.now),
      } as PlanUsageSnapshot;
    },
    switchAccount: async () => false,
    sessionAccount: async () => state.session,
    bridgeBusy: async () => false,
    notify: () => undefined,
    noteKept: () => undefined,
    now: () => state.now,
  });
  return { switcher, state, reads };
}

const onFirst: AgentSessionAccount = {
  platform: "claude",
  source: "account",
  account: account("first"),
  running: true,
};
const stopped = { platform: "claude", environmentId: "env-1" } as const;

describe("the limit that stopped a turn", () => {
  test("names the reset of the account it ran on, with switching off", async () => {
    const h = harness(onFirst);
    expect(await h.switcher.stoppedTurnLimit(stopped)).toEqual({
      status: "limited",
      resetsAt: NOW + 9 * HOUR,
    });
    expect(h.reads).toEqual([{ accountId: "first", force: true }]);
  });

  test("is read once for tabs that stopped together", async () => {
    const h = harness(onFirst);
    await h.switcher.stoppedTurnLimit(stopped);
    await h.switcher.stoppedTurnLimit(stopped);
    expect(h.reads).toHaveLength(1);
  });

  test("is not explained by room read just before the turn stopped", async () => {
    const h = harness(onFirst);
    h.state.usedPercent = 97;
    expect(await h.switcher.nextTurnLimit("claude", "env-1")).toMatchObject({ status: "room" });
    h.state.now += 60_000;
    h.state.usedPercent = 100;
    expect(await h.switcher.stoppedTurnLimit(stopped)).toEqual({
      status: "limited",
      resetsAt: NOW + 9 * HOUR,
    });
    expect(h.reads).toHaveLength(2);
  });

  test("is unknown when usage cannot be read, and on a container's own sign-in", async () => {
    const h = harness(onFirst);
    h.state.fails = true;
    expect(await h.switcher.stoppedTurnLimit(stopped)).toEqual({ status: "unreadable" });
    h.state.session = { platform: "claude", source: "container", running: true } as never;
    expect(await h.switcher.stoppedTurnLimit(stopped)).toEqual({ status: "own-login" });
  });
});

describe("the room of the next turn", () => {
  test("is always read afresh, even right after another reading", async () => {
    const h = harness(onFirst);
    await h.switcher.stoppedTurnLimit(stopped);
    h.state.usedPercent = 5;
    expect(await h.switcher.nextTurnLimit("claude", "env-1")).toMatchObject({ status: "room" });
    expect(await h.switcher.nextTurnLimit("claude", "env-1")).toMatchObject({ status: "room" });
    expect(h.reads).toHaveLength(3);
    expect(h.reads.every((read) => read.force)).toBe(true);
  });

  test("is unreadable rather than room when the read fails", async () => {
    const h = harness(onFirst);
    h.state.fails = true;
    expect(await h.switcher.nextTurnLimit("claude", "env-1")).toMatchObject({
      status: "unreadable",
    });
  });

  test("names the login it was read on, which a switch during the read does not change", async () => {
    const h = harness(onFirst);
    h.state.usedPercent = 5;
    const read = h.switcher.nextTurnLimit("claude", "env-1");
    // The bridge has been replaced by the time the reading is in.
    h.state.session = { ...onFirst, account: account("second") };
    const { login } = await read;
    expect(login).toBeString();
    expect(await h.switcher.sendingLogin("claude", "env-1")).not.toBe(login);
    h.state.session = onFirst;
    expect(await h.switcher.sendingLogin("claude", "env-1")).toBe(login);
  });

  test("a bridge still up on the account left sends on that one", async () => {
    const h = harness({ ...onFirst, pendingActive: account("second") });
    h.state.usedPercent = 5;
    // The next turn is expected on the new account, but this bridge was not replaced.
    const { login } = await h.switcher.nextTurnLimit("claude", "env-1");
    expect(h.reads.map((entry) => entry.accountId)).toEqual(["second"]);
    expect(await h.switcher.sendingLogin("claude", "env-1")).not.toBe(login);
    h.state.session = { ...onFirst, running: false, pendingActive: account("second") };
    expect(await h.switcher.sendingLogin("claude", "env-1")).toBe(login);
  });

  test("a login that cannot be told is no login", async () => {
    const h = harness(null);
    expect(await h.switcher.sendingLogin("claude", "env-1")).toBeUndefined();
    h.state.session = { platform: "claude", source: "container", running: true } as never;
    expect(await h.switcher.sendingLogin("claude", "env-1")).toBeUndefined();
  });
});
