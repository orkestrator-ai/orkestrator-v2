import { describe, expect, test } from "bun:test";
import { accountLimitStateFields, retainAccountLimitState } from "../app-server-runtime-base.js";
import { reduceNotification } from "./event-reducer.js";
import {
  allowlistSpendControl,
  mergeSpendControl,
  rateLimitReachedType,
  spendControlFromSnapshot,
  spendControlWindow,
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

  // Codex 0.177.1: a provider with no cap sends `limit: "unlimited"` and a
  // fixed `remainingPercent: 100`, which must not read as "0% used".
  const UNLIMITED = {
    ...SNAPSHOT,
    individualLimit: {
      unit: "usd",
      limit: "unlimited",
      used: "3.20",
      remainingPercent: 100,
      resetsAt: 1_790_000_000,
    },
  };

  test("an unlimited cap keeps what was used and shows no percentage or remaining amount", () => {
    expect(spendControlFromSnapshot(UNLIMITED)).toEqual({
      unlimited: true,
      used: 3.2,
      resetsAt: new Date(1_790_000_000_000).toISOString(),
      reached: false,
    });
    const capped = spendControlFromSnapshot(SNAPSHOT);
    const lifted = mergeSpendControl(capped, spendControlFromSnapshot(UNLIMITED));
    expect(lifted).not.toHaveProperty("limit");
    expect(lifted).not.toHaveProperty("remaining");
    expect(lifted).not.toHaveProperty("usedPercent");
    expect(lifted).toMatchObject({ unlimited: true, used: 3.2 });
    // A numeric cap set again replaces the unlimited one.
    expect(mergeSpendControl(lifted, capped)).toMatchObject({
      limit: 50,
      used: 12.5,
      remaining: 37.5,
      usedPercent: 25,
    });
    expect(mergeSpendControl(lifted, capped)).not.toHaveProperty("unlimited");
  });

  test("the runtime drops the spend window when the cap is lifted", () => {
    const ctx: Parameters<typeof retainAccountLimitState>[0] = {
      accountRateLimits: [{ slot: "primary", label: "Plus", usedPercent: 10 }],
      accountSpendControl: undefined,
      accountRateLimitReachedType: undefined,
    };
    retainAccountLimitState(ctx, { spendControl: spendControlFromSnapshot(SNAPSHOT) });
    expect(ctx.accountRateLimits?.map((window) => window.slot)).toEqual(["primary", "spend"]);
    retainAccountLimitState(ctx, { spendControl: spendControlFromSnapshot(UNLIMITED) });
    expect(ctx.accountRateLimits).toEqual([{ slot: "primary", label: "Plus", usedPercent: 10 }]);
    expect(spendControlWindow(ctx.accountSpendControl)).toBeUndefined();
  });

  test("the read allowlist passes an unlimited cap and the unit through", () => {
    expect(allowlistSpendControl(UNLIMITED)).toMatchObject({
      individualLimit: { unit: "usd", limit: "unlimited", used: "3.20" },
    });
    expect(
      allowlistSpendControl({ individualLimit: { unit: "yen", limit: "5", used: "1" } }),
    ).toEqual({ individualLimit: { limit: "5", used: "1" } });
  });
});
