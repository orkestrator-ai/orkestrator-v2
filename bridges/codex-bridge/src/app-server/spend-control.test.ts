import { describe, expect, test } from "bun:test";
import { accountLimitStateFields, retainAccountLimitState } from "../app-server-runtime-base.js";
import { reduceNotification } from "./event-reducer.js";
import {
  allowlistSpendControl,
  mergeSpendControl,
  rateLimitReachedType,
  spendControlFromSnapshot,
} from "./spend-control.js";

const SNAPSHOT = {
  limitId: "codex",
  primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_790_000_000 },
  secondary: null,
  individualLimit: { limit: "50.00", used: "12.50", remainingPercent: 75, resetsAt: 1_790_000_000 },
  spendControlReached: false,
  rateLimitReachedType: "workspace_member_credits_depleted",
};

describe("spend control", () => {
  test("a snapshot's individual limit becomes limit, used, remaining and usedPercent", () => {
    expect(spendControlFromSnapshot(SNAPSHOT)).toEqual({
      limit: 50,
      used: 12.5,
      remaining: 37.5,
      usedPercent: 25,
      resetsAt: new Date(1_790_000_000_000).toISOString(),
      reached: false,
    });
    expect(rateLimitReachedType(SNAPSHOT)).toBe("workspace_member_credits_depleted");
    expect(spendControlFromSnapshot({ individualLimit: null, spendControlReached: null })).toBe(
      undefined,
    );
    expect(spendControlFromSnapshot({ individualLimit: { limit: "1e9", used: "-1" } })).toBe(
      undefined,
    );
    expect(rateLimitReachedType({ rateLimitReachedType: "x y" })).toBeUndefined();
  });

  test("the rolling update carries it beside the windows", () => {
    const [event] = reduceNotification(
      {
        kind: "notification",
        method: "account/rateLimits/updated",
        params: { rateLimits: SNAPSHOT },
      },
      1,
    ).events;
    expect(event).toMatchObject({
      kind: "account.rateLimits.updated",
      spendControl: { limit: 50, remaining: 37.5, reached: false },
      rateLimitReachedType: "workspace_member_credits_depleted",
    });
    const [sparse] = reduceNotification(
      {
        kind: "notification",
        method: "account/rateLimits/updated",
        params: { rateLimits: { primary: { usedPercent: 1 } } },
      },
      1,
    ).events;
    expect(sparse).not.toHaveProperty("spendControl");
    expect(sparse).not.toHaveProperty("rateLimitReachedType");
  });

  test("a sparse update keeps what it does not carry and recomputes remaining", () => {
    const retained = spendControlFromSnapshot(SNAPSHOT);
    expect(mergeSpendControl(retained, undefined)).toBe(retained);
    expect(mergeSpendControl(retained, { used: 49 })).toMatchObject({
      limit: 50,
      used: 49,
      remaining: 1,
      reached: false,
    });
  });

  test("the runtime shows the spend control as a shared rate-limit window, sparsely", () => {
    const ctx: Parameters<typeof retainAccountLimitState>[0] = {
      accountRateLimits: [{ slot: "primary", label: "Plus", usedPercent: 10 }],
      accountSpendControl: undefined,
      accountRateLimitReachedType: undefined,
    };
    expect(accountLimitStateFields(ctx)).toEqual({});
    retainAccountLimitState(ctx, {
      spendControl: spendControlFromSnapshot(SNAPSHOT),
      rateLimitReachedType: "rate_limit_reached",
    });
    // A later update carrying only part of it keeps the rest.
    retainAccountLimitState(ctx, { spendControl: { used: 40 } });
    retainAccountLimitState(ctx, {});
    expect(accountLimitStateFields(ctx)).toEqual({ rateLimitReachedType: "rate_limit_reached" });
    expect(ctx.accountRateLimits).toEqual([
      { slot: "primary", label: "Plus", usedPercent: 10 },
      {
        slot: "spend",
        label: "Spend limit",
        usedPercent: 25,
        resetsAt: new Date(1_790_000_000_000).toISOString(),
        limit: 50,
        remaining: 10,
      },
    ]);
  });

  test("the read allowlist keeps app-server's own names", () => {
    expect(
      allowlistSpendControl({
        ...SNAPSHOT,
        individualLimit: { ...SNAPSHOT.individualLimit, extra: 1 },
      }),
    ).toEqual({
      individualLimit: {
        limit: "50.00",
        used: "12.50",
        remainingPercent: 75,
        resetsAt: 1_790_000_000,
      },
      spendControlReached: false,
      rateLimitReachedType: "workspace_member_credits_depleted",
    });
    expect(allowlistSpendControl(null)).toEqual({});
  });
});
