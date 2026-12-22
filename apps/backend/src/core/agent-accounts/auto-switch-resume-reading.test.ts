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
    expect(await h.switcher.nextTurnLimit("claude", "env-1")).toEqual({ status: "room" });
    expect(await h.switcher.nextTurnLimit("claude", "env-1")).toEqual({ status: "room" });
    expect(h.reads).toHaveLength(3);
    expect(h.reads.every((read) => read.force)).toBe(true);
  });

  test("is unreadable rather than room when the read fails", async () => {
    const h = harness(onFirst);
    h.state.fails = true;
    expect(await h.switcher.nextTurnLimit("claude", "env-1")).toEqual({ status: "unreadable" });
  });
});
