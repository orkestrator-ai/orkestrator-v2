import { describe, expect, test } from "bun:test";
import {
  usageLimitReading,
  rankAutoSwitchAccounts,
} from "@orkestrator/protocol/agent-account-auto-switch";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PINNED_TOOL_VERSIONS } from "@orkestrator/toolchain/manifest";
import type { CommandContext } from "../commands/context.js";
import { claudePlanResets, codexResetItems } from "./resets.js";
import { ERROR_CACHE_TTL_MS, contextUsageWithPlanUsage } from "./cache.js";
import { AgentAccountsRuntime } from "../agent-accounts/runtime.js";
import {
  claudePaidOverage,
  codexPaidOverage,
  CLAUDE_USAGE_URL,
  CODEX_USAGE_URL,
  CURSOR_API_BASE,
  claudePlanWindows,
  CODEX_RESET_CREDITS_URL,
  codexPlanWindows,
  createPlanUsageReader,
  normalizeAccountWindows,
  OPENCODE_USAGE_URL,
  openCodePlanWindows,
  RATE_LIMIT_BACKOFF_MS,
} from "./reader.js";

/** Storage for a runtime with no added agent accounts: reads use the host login. */
const NO_AGENT_ACCOUNTS = {
  agentAccounts: {
    loadAgentAccounts: async () => ({ version: 1, accounts: [], active: {} }),
    agentAccountsDirectory: () => "/tmp/orkestrator-plan-usage/agent-accounts",
  },
};

function contextWithGlobal(
  global: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): CommandContext {
  return {
    storage: {
      loadConfig: async () => ({ global }),
      getDataDir: () => "/tmp/orkestrator-plan-usage",
      ...NO_AGENT_ACCOUNTS,
    },
    runtime: { accounts: new AgentAccountsRuntime() },
    ...extra,
  } as unknown as CommandContext;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A JWT whose only meaningful claim is the expiry this test needs. */
function tokenExpiringAt(epochSeconds: number, claims: Record<string, unknown> = {}): string {
  const payload = Buffer.from(JSON.stringify({ exp: epochSeconds, ...claims })).toString(
    "base64url",
  );
  return `header.${payload}.signature`;
}

describe("openCodePlanWindows", () => {
  test("maps each status-ok window to a used-percent account window", () => {
    const windows = openCodePlanWindows({
      usage: {
        rolling: { status: "ok", percent: 9, resetsAt: "2026-09-11T18:32:00.000Z" },
        weekly: { status: "ok", percent: 12, resetsAt: "2026-09-15T00:00:00.000Z" },
        monthly: { status: "ok", percent: 6, resetsAt: "2026-10-01T00:00:00.000Z" },
      },
    });
    expect(windows.map((window) => window.window)).toEqual(["rolling", "weekly", "monthly"]);
    expect(windows[0]?.usedPercent).toBe(9);
    expect(windows[0]?.label).toBe("Rolling");
    expect(windows[1]?.resetsAt).toBe("2026-09-15T00:00:00.000Z");
  });

  test("omits a window the provider did not report as ok", () => {
    const windows = openCodePlanWindows({
      usage: {
        rolling: { status: "error", percent: 9, resetsAt: "2026-09-11T18:32:00.000Z" },
        weekly: { status: "ok", percent: 12 },
      },
    });
    expect(windows.map((window) => window.window)).toEqual(["weekly"]);
  });

  test("returns nothing for a malformed payload", () => {
    expect(openCodePlanWindows(undefined)).toEqual([]);
    expect(openCodePlanWindows({ usage: null })).toEqual([]);
    expect(openCodePlanWindows({ usage: "nope" })).toEqual([]);
  });
});

describe("claudePlanWindows", () => {
  test("labels the known windows and keeps their period length", () => {
    const windows = claudePlanWindows({
      five_hour: { utilization: 37.2, resets_at: "2026-09-11T22:00:00.000Z" },
      seven_day: { utilization: 61.8, resets_at: "2026-09-15T00:00:00.000Z" },
      account_uuid: "3f0b",
      extra_usage: { enabled: true },
    });
    expect(windows).toEqual([
      {
        window: "five_hour",
        label: "5-hour limit",
        usedPercent: 37.2,
        resetsAt: "2026-09-11T22:00:00.000Z",
        windowMinutes: 300,
      },
      {
        window: "seven_day",
        label: "Weekly limit",
        usedPercent: 61.8,
        resetsAt: "2026-09-15T00:00:00.000Z",
        windowMinutes: 10_080,
      },
    ]);
  });

  test("keeps an unknown window the endpoint starts reporting", () => {
    const windows = claudePlanWindows({
      fiveHourOpus: { utilization: 4, resets_at: "2026-09-11T22:00:00.000Z" },
    });
    expect(windows).toEqual([
      {
        window: "five_hour_opus",
        label: "Five hour opus",
        usedPercent: 4,
        resetsAt: "2026-09-11T22:00:00.000Z",
      },
    ]);
  });

  test("keeps an unknown utilization window without a reset timestamp", () => {
    expect(claudePlanWindows({ fiveHourOpus: { utilization: 4 } })).toEqual([
      { window: "five_hour_opus", label: "Five hour opus", usedPercent: 4 },
    ]);
  });

  test("supplements rejected named limits with legacy quotas without overriding named values", () => {
    expect(
      claudePlanWindows({
        five_hour: { utilization: 99 },
        seven_day: { utilization: 60, resets_at: "2026-10-06T10:00:00Z" },
        nimbus_quill: { utilization: 0 },
        limits: [
          { kind: "session", percent: 11 },
          { kind: "weekly_all", percent: "invalid" },
          { kind: "unknown", percent: 42 },
        ],
      }),
    ).toEqual([
      { window: "five_hour", label: "5-hour limit", usedPercent: 11, windowMinutes: 300 },
      {
        window: "seven_day",
        label: "Weekly limit",
        usedPercent: 60,
        resetsAt: "2026-10-06T10:00:00.000Z",
        windowMinutes: 10_080,
      },
    ]);
  });

  test.each([undefined, [], null, {}, "invalid"].map((limits) => ({ limits })))(
    "reads legacy windows with limits=%j",
    ({ limits }) => {
      expect(claudePlanWindows({ limits, seven_day: { utilization: 60 } })).toEqual([
        { window: "seven_day", label: "Weekly limit", usedPercent: 60, windowMinutes: 10_080 },
      ]);
    },
  );

  test.each([undefined, "", "   ", "--"])(
    "rejects a scoped limit with model name %j",
    (display_name) => {
      expect(
        claudePlanWindows({
          limits: [{ kind: "weekly_scoped", percent: 10, scope: { model: { display_name } } }],
        }),
      ).toEqual([]);
    },
  );

  test("drops a codename entry that has no reset", () => {
    const windows = claudePlanWindows({
      five_hour: { utilization: 11, resets_at: "2026-09-30T12:49:00.000Z" },
      nimbus_quill: { utilization: 0, resets_at: null },
    });
    expect(windows.map((window) => window.label)).toEqual(["5-hour limit"]);
  });

  test("prefers the limits list, which names a model's weekly window", () => {
    const windows = claudePlanWindows({
      five_hour: { utilization: 11, resets_at: "2026-09-30T12:49:00.000Z" },
      nimbus_quill: { utilization: 0, resets_at: null },
      limits: [
        { kind: "session", percent: 11, resets_at: "2026-09-30T12:49:00+00:00", scope: null },
        { kind: "weekly_all", percent: 6, resets_at: "2026-10-06T10:59:00+00:00", scope: null },
        {
          kind: "weekly_scoped",
          percent: 0,
          resets_at: "2026-10-06T11:00:00+00:00",
          scope: { model: { id: null, display_name: "Fable" }, surface: null },
        },
        { kind: "something_new", percent: 3, resets_at: null, scope: null },
      ],
    });
    expect(windows).toEqual([
      {
        window: "five_hour",
        label: "5-hour limit",
        usedPercent: 11,
        resetsAt: "2026-09-30T12:49:00.000Z",
        windowMinutes: 300,
      },
      {
        window: "seven_day",
        label: "Weekly limit",
        usedPercent: 6,
        resetsAt: "2026-10-06T10:59:00.000Z",
        windowMinutes: 10_080,
      },
      {
        window: "seven_day_fable",
        label: "Weekly Fable limit",
        usedPercent: 0,
        resetsAt: "2026-10-06T11:00:00.000Z",
        windowMinutes: 10_080,
      },
    ]);
  });

  test("returns nothing for a payload with no utilization anywhere", () => {
    expect(claudePlanWindows({ organization: { name: "acme" } })).toEqual([]);
    expect(claudePlanWindows("nope")).toEqual([]);
  });
});

describe("paid usage past the plan", () => {
  test("Claude's extra usage says whether it is on", () => {
    expect(claudePaidOverage({ extra_usage: { is_enabled: true, utilization: 12 } })).toEqual({
      enabled: true,
    });
    expect(claudePaidOverage({ usage: { extra_usage: { is_enabled: false } } })).toEqual({
      enabled: false,
    });
    expect(claudePaidOverage({ seven_day: { utilization: 1 } })).toBeUndefined();
    expect(claudePaidOverage(undefined)).toBeUndefined();
  });

  test("Codex credit use reported at a short-window limit survives a cached reset", () => {
    const now = Date.parse("2026-11-01T12:00:00Z");
    const body = {
      credits: { has_credits: true },
      rate_limit: {
        allowed: true,
        limit_reached: true,
        primary_window: {
          used_percent: 100,
          limit_window_seconds: 18_000,
          reset_at: now / 1000 - 60,
        },
        secondary_window: {
          used_percent: 20,
          limit_window_seconds: 604_800,
          reset_at: now / 1000 + 86_400,
        },
      },
    };
    const parsed = codexPlanWindows(body, now);
    for (const stale of [false, true]) {
      const reading = usageLimitReading(
        "codex",
        {
          platform: "codex",
          status: "ok",
          fetchedAt: new Date(now - 120_000).toISOString(),
          stale,
          windows: parsed.windows,
          paidOverage: codexPaidOverage(body),
        },
        now,
      );
      expect(reading.fiveHour?.usedPercent).toBe(0);
      expect(reading.wouldPay).toBe(true);
      expect(
        rankAutoSwitchAccounts(
          [
            {
              account: { id: "cached", signedIn: true },
              included: true,
              reading,
            },
          ],
          "other",
        ),
      ).toEqual([]);
    }
  });

  test("Codex's credits and its ordinary-usage answer say whether it is on and in use", () => {
    expect(codexPaidOverage({ credits: { has_credits: true, balance: "$4" } })).toEqual({
      enabled: true,
    });
    expect(codexPaidOverage({ credits: { has_credits: false, unlimited: false } })).toEqual({
      enabled: false,
    });
    expect(codexPaidOverage({ rateLimits: { credits: { hasCredits: true } } })).toEqual({
      enabled: true,
    });
    expect(codexPaidOverage({ credits: { unlimited: true } })).toEqual({ enabled: true });
    expect(
      codexPaidOverage({ ordinaryUsageAllowed: false, rateLimits: { credits: null } }),
    ).toEqual({ enabled: false, inUse: true });
    expect(
      codexPaidOverage({
        credits: { has_credits: true },
        rate_limit: { allowed: true, limit_reached: true },
      }),
    ).toEqual({ enabled: true, inUse: true });
    expect(
      codexPaidOverage({ credits: { has_credits: false }, rate_limit: { limit_reached: true } }),
    ).toEqual({ enabled: false });
    // A balance alone says nothing about whether credits are on.
    expect(codexPaidOverage({ credits: { balance: "$0" } })).toBeUndefined();
    expect(codexPaidOverage(undefined)).toBeUndefined();
  });
});

describe("codexPlanWindows", () => {
  test("maps both limit slots and the plan name, leaving the credit balance out", () => {
    const { windows, plan } = codexPlanWindows(
      {
        rate_limits: {
          limit_name: "Plus",
          primary: { used_percent: 25, window_minutes: 300, resets_in_seconds: 600 },
          secondary: { used_percent: 18, window_minutes: 10_080, resets_at: 1_779_826_837 },
          credits: { balance: "$4.20" },
        },
        plan_type: "plus",
      },
      Date.UTC(2026, 8, 11, 18, 0, 0),
    );
    expect(plan).toBe("plus");
    expect(windows).toEqual([
      {
        window: "primary",
        label: "Plus",
        usedPercent: 25,
        resetsAt: "2026-09-11T18:10:00.000Z",
        windowMinutes: 300,
      },
      {
        window: "secondary",
        label: "Weekly limit",
        usedPercent: 18,
        resetsAt: new Date(1_779_826_837_000).toISOString(),
        windowMinutes: 10_080,
      },
    ]);
  });

  test("reads the app-server spelling of the same snapshot", () => {
    const { windows } = codexPlanWindows(
      { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 1_440 } } },
      0,
    );
    expect(windows).toEqual([
      { window: "primary", label: "Daily limit", usedPercent: 5, windowMinutes: 1_440 },
    ]);
  });

  test("maps ChatGPT's /codex/usage window spelling so settings refresh shows weekly", () => {
    const { windows, plan } = codexPlanWindows(
      {
        plan_type: "plus",
        rate_limit: {
          primary_window: {
            used_percent: 42,
            limit_window_seconds: 604_800,
            reset_after_seconds: 3_600,
            reset_at: 1_779_826_837,
          },
          secondary_window: {
            used_percent: 7,
            limit_window_seconds: 18_000,
            reset_at: 1_758_000_000,
          },
        },
        credits: { balance: "$0" },
      },
      Date.UTC(2026, 8, 11, 18, 0, 0),
    );
    expect(plan).toBe("plus");
    expect(windows).toEqual([
      {
        window: "primary",
        label: "Weekly limit",
        usedPercent: 42,
        resetsAt: new Date(1_779_826_837_000).toISOString(),
        windowMinutes: 10_080,
      },
      {
        window: "secondary",
        label: "5-hour limit",
        usedPercent: 7,
        resetsAt: new Date(1_758_000_000_000).toISOString(),
        windowMinutes: 300,
      },
    ]);
  });

  test("prefers HTTP windows when rate_limits is present but empty of slots", () => {
    const { windows } = codexPlanWindows(
      {
        rate_limits: { credits: { balance: "$0" } },
        rate_limit: {
          primary_window: { used_percent: 18, limit_window_seconds: 604_800 },
        },
      },
      0,
    );
    expect(windows.map((window) => window.label)).toEqual(["Weekly limit"]);
    expect(windows[0]?.usedPercent).toBe(18);
  });

  test("returns nothing for a payload with no windows", () => {
    expect(codexPlanWindows({ rate_limits: {} }, 0).windows).toEqual([]);
    expect(codexPlanWindows(undefined, 0).windows).toEqual([]);
  });

  test("prefers a complete rateLimitsByLimitId.codex snapshot over rate_limits", () => {
    const { windows } = codexPlanWindows(
      {
        rate_limits_by_limit_id: {
          codex: {
            limitName: "Codex",
            primary: { usedPercent: 56, windowDurationMins: 300 },
            secondary: { usedPercent: 20, windowDurationMins: 10_080 },
          },
        },
        rate_limits: {
          limit_name: "Plus",
          primary: { used_percent: 25, window_minutes: 300 },
          secondary: { used_percent: 18, window_minutes: 10_080 },
        },
      },
      0,
    );
    expect(windows).toEqual([
      { window: "primary", label: "Codex", usedPercent: 56, windowMinutes: 300 },
      { window: "secondary", label: "Weekly limit", usedPercent: 20, windowMinutes: 10_080 },
    ]);
  });

  test("keeps both slots on one snapshot when by-limit-id secondary is null", () => {
    const { windows } = codexPlanWindows(
      {
        rateLimitsByLimitId: {
          codex: {
            limitName: "Codex",
            primary: { usedPercent: 56, windowDurationMins: 300 },
            secondary: null,
          },
        },
        rateLimits: {
          limitName: "Pro",
          primary: { usedPercent: 12, windowDurationMins: 10_080 },
          secondary: { usedPercent: 34, windowDurationMins: 300 },
        },
      },
      0,
    );
    expect(windows).toEqual([
      { window: "primary", label: "Pro", usedPercent: 12, windowMinutes: 10_080 },
      { window: "secondary", label: "5-hour limit", usedPercent: 34, windowMinutes: 300 },
    ]);
  });

  test("falls through when rateLimitsByLimitId has no codex key", () => {
    const { windows } = codexPlanWindows(
      {
        rateLimitsByLimitId: {
          review: {
            limitName: "Review",
            primary: { usedPercent: 78, windowDurationMins: 10_080 },
          },
        },
        rate_limits: { primary: { used_percent: 25, window_minutes: 300 } },
      },
      0,
    );
    expect(windows).toEqual([
      { window: "primary", label: "5-hour limit", usedPercent: 25, windowMinutes: 300 },
    ]);
  });

  test("does not compose complementary slots from two snapshots", () => {
    const { windows } = codexPlanWindows(
      {
        rate_limits: { primary: { used_percent: 12, window_minutes: 10_080 } },
        rate_limit: {
          secondary_window: { used_percent: 34, limit_window_seconds: 18_000 },
        },
      },
      0,
    );
    expect(windows).toEqual([
      { window: "primary", label: "Weekly limit", usedPercent: 12, windowMinutes: 10_080 },
    ]);
  });

  test("ignores top-level slots when a nested rate_limit is populated", () => {
    const { windows } = codexPlanWindows(
      {
        rate_limit: {
          primary_window: { used_percent: 42, limit_window_seconds: 604_800 },
        },
        primary: { used_percent: 99, window_minutes: 300 },
        secondary: { used_percent: 1, window_minutes: 1_440 },
      },
      0,
    );
    expect(windows).toEqual([
      { window: "primary", label: "Weekly limit", usedPercent: 42, windowMinutes: 10_080 },
    ]);
  });

  test("skips a non-string plan type in favor of a later source", () => {
    const { windows, plan } = codexPlanWindows(
      {
        rate_limits: {
          plan_type: 1,
          primary: { used_percent: 9, window_minutes: 300 },
        },
        planType: "plus",
      },
      0,
    );
    expect(plan).toBe("plus");
    expect(windows).toEqual([
      { window: "primary", label: "5-hour limit", usedPercent: 9, windowMinutes: 300 },
    ]);
  });

  test("uses reset_after_seconds when no absolute reset is present", () => {
    const { windows } = codexPlanWindows(
      {
        rate_limit: {
          primary_window: {
            used_percent: 18,
            limit_window_seconds: 604_800,
            reset_after_seconds: 3_600,
          },
        },
      },
      Date.UTC(2026, 8, 11, 18, 0, 0),
    );
    expect(windows).toEqual([
      {
        window: "primary",
        label: "Weekly limit",
        usedPercent: 18,
        resetsAt: "2026-09-11T19:00:00.000Z",
        windowMinutes: 10_080,
      },
    ]);
  });

  test("accepts camelCase window length, delta reset, and primaryWindow slot", () => {
    const { windows } = codexPlanWindows(
      {
        rateLimit: {
          primaryWindow: {
            usedPercent: 22,
            limitWindowSeconds: 18_000,
            resetAfterSeconds: 120,
          },
        },
      },
      Date.UTC(2026, 8, 11, 18, 0, 0),
    );
    expect(windows).toEqual([
      {
        window: "primary",
        label: "5-hour limit",
        usedPercent: 22,
        resetsAt: "2026-09-11T18:02:00.000Z",
        windowMinutes: 300,
      },
    ]);
  });
});

describe("normalizeAccountWindows", () => {
  test("keeps known fields and drops entries without a window id", () => {
    const windows = normalizeAccountWindows([
      { window: "primary", label: "Weekly", usedPercent: 42, resetsAt: 1_800_000_000 },
      { label: "No id" },
      "nope",
    ]);
    expect(windows).toHaveLength(1);
    expect(windows[0]?.window).toBe("primary");
    expect(windows[0]?.usedPercent).toBe(42);
    expect(windows[0]?.resetsAt).toBe(new Date(1_800_000_000_000).toISOString());
  });

  test("drops an out-of-range reset timestamp without discarding the window", () => {
    const windows = normalizeAccountWindows([
      { window: "primary", label: "Weekly", usedPercent: 20, resetsAt: 1e16 },
      { window: "secondary", label: "Rolling", usedPercent: 5, resetsAt: "not-a-date" },
    ]);
    expect(windows).toHaveLength(2);
    expect(windows[0]).toEqual({ window: "primary", label: "Weekly", usedPercent: 20 });
    expect(windows[1]).toEqual({ window: "secondary", label: "Rolling", usedPercent: 5 });
  });
});

describe("createPlanUsageReader", () => {
  test("reports unavailable for a platform that has no plan read", async () => {
    const reader = createPlanUsageReader();
    const snapshot = await reader(contextWithGlobal(), "pi");
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.windows).toEqual([]);
  });

  test("asks for a key when OpenCode has none", async () => {
    const reader = createPlanUsageReader();
    const snapshot = await reader(contextWithGlobal(), "opencode");
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.message).toContain("API key");
  });

  test("reads OpenCode usage with the stored key and caches the result", async () => {
    let calls = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      calls += 1;
      expect(String(input)).toBe(OPENCODE_USAGE_URL);
      return jsonResponse({ usage: { rolling: { status: "ok", percent: 9 } } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
    const context = contextWithGlobal({ openCodeZenApiKey: "zen-key" });
    const first = await reader(context, "opencode");
    const second = await reader(context, "opencode");
    expect(first.status).toBe("ok");
    expect(first.windows[0]?.usedPercent).toBe(9);
    expect(second).toBe(first);
    expect(calls).toBe(1);
  });

  test("bypasses the cache when a refresh forces a re-read", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ usage: { rolling: { status: "ok", percent: calls } } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
    const context = contextWithGlobal({ openCodeZenApiKey: "zen-key" });
    const first = await reader(context, "opencode");
    expect(await reader(context, "opencode")).toBe(first);
    expect(calls).toBe(1);

    const forced = await reader(context, "opencode", { force: true });
    expect(forced.windows[0]?.usedPercent).toBe(2);
    expect(calls).toBe(2);
  });

  test("re-reads once the two-minute cache window has passed", async () => {
    let calls = 0;
    let clock = 1_700_000_000_000;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ usage: { rolling: { status: "ok", percent: calls } } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl, now: () => clock });
    const context = contextWithGlobal({ openCodeZenApiKey: "zen-key" });
    await reader(context, "opencode");
    clock += 119_000;
    await reader(context, "opencode");
    expect(calls).toBe(1);
    clock += 2_000;
    await reader(context, "opencode");
    expect(calls).toBe(2);
  });

  test("reports an error snapshot when the upstream request fails", async () => {
    const fetchImpl = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl });
    const snapshot = await reader(contextWithGlobal({ openCodeZenApiKey: "zen-key" }), "opencode");
    expect(snapshot.status).toBe("error");
    expect(snapshot.windows).toEqual([]);
  });

  test("reads Claude's plan from the OAuth usage endpoint", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return jsonResponse({ five_hour: { utilization: 37.2 } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => 1_700_000_000_000,
      credentials: { claude: async () => "oauth-token" },
    });
    const snapshot = await reader(contextWithGlobal(), "claude");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows[0]?.label).toBe("5-hour limit");
    expect(seen[0]?.url).toBe(`${CLAUDE_USAGE_URL}?cedar_ember=1`);
    expect(seen[0]?.headers.Authorization).toBe("Bearer oauth-token");
    expect(seen[0]?.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    // Without Claude Code's User-Agent the endpoint answers every account
    // `cedar_ember.eligible: false` ("surface") and lists no resets.
    expect(seen[0]?.headers["User-Agent"]).toBe(
      `claude-cli/${PINNED_TOOL_VERSIONS.claude} (external, cli)`,
    );
  });

  test("asks for a Claude sign-in rather than requesting without one", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      credentials: { claude: async () => undefined },
    });
    const snapshot = await reader(contextWithGlobal(), "claude");
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.message).toMatch(/Sign in to Claude/);
    expect(calls).toBe(0);
  });

  test("respects the host Claude credential opt-out", async () => {
    const reader = createPlanUsageReader({
      credentials: {
        claude: async () => {
          throw new Error("credentials must not be read when the opt-out is set");
        },
      },
    });
    const snapshot = await reader(contextWithGlobal({ useHostClaudeCredentials: false }), "claude");
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.message).toMatch(/turned off/);
  });

  test("reports a rejected Claude token as a sign-in to redo", async () => {
    const fetchImpl = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      credentials: { claude: async () => "stale-token" },
    });
    const snapshot = await reader(contextWithGlobal(), "claude");
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.message).toMatch(/Sign in again/);
  });

  test("a forced Codex refresh maps the ChatGPT usage payload's weekly window", async () => {
    const fetchImpl = (async () =>
      jsonResponse({
        rate_limit: {
          primary_window: {
            used_percent: 18,
            limit_window_seconds: 604_800,
            reset_at: 1_779_826_837,
          },
        },
        credits: { balance: "$0" },
      })) as unknown as typeof fetch;
    const auth = JSON.stringify({ tokens: { access_token: tokenExpiringAt(2_000_000_000) } });
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => 1_700_000_000_000,
      credentials: { codex: async () => auth },
    });
    const snapshot = await reader(contextWithGlobal(), "codex", { force: true });
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows.map((window) => window.label)).toEqual(["Weekly limit"]);
    expect(snapshot.windows[0]?.usedPercent).toBe(18);
  });

  test("reads Codex usage with the account its stored token names", async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(CODEX_USAGE_URL);
      seen.push((init?.headers ?? {}) as Record<string, string>);
      return jsonResponse({
        rate_limits: { primary: { used_percent: 25, window_minutes: 300 } },
      });
    }) as unknown as typeof fetch;
    const auth = JSON.stringify({
      tokens: {
        access_token: tokenExpiringAt(2_000_000_000),
        id_token: tokenExpiringAt(2_000_000_000, {
          "https://api.openai.com/auth": { chatgpt_account_id: "acct-7" },
        }),
      },
    });
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => 1_700_000_000_000,
      credentials: { codex: async () => auth },
    });
    const snapshot = await reader(contextWithGlobal(), "codex");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows[0]?.usedPercent).toBe(25);
    expect(seen[0]?.["ChatGPT-Account-Id"]).toBe("acct-7");
  });

  test("reports unavailable when Codex returns only a credit balance", async () => {
    const now = 1_700_000_000_000;
    const reader = createPlanUsageReader({
      fetchImpl: (async () =>
        jsonResponse({ credits: { balance: "$3.50" } })) as unknown as typeof fetch,
      now: () => now,
      credentials: {
        codex: async () =>
          JSON.stringify({ tokens: { access_token: tokenExpiringAt(2_000_000_000) } }),
      },
    });

    const snapshot = await reader(contextWithGlobal(), "codex");
    expect(snapshot).toEqual({
      platform: "codex",
      status: "unavailable",
      windows: [],
      message: "Codex did not report plan limits for this account.",
      fetchedAt: new Date(now).toISOString(),
    });
  });

  test("treats an expired Codex token as a sign-in to refresh", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const auth = JSON.stringify({ tokens: { access_token: tokenExpiringAt(1_600_000_000) } });
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => 1_700_000_000_000,
      credentials: { codex: async () => auth },
    });
    const snapshot = await reader(contextWithGlobal(), "codex");
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.message).toMatch(/expired/);
    expect(calls).toBe(0);
  });

  test("exchanges the Cursor key once and reuses the dashboard token", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/auth/exchange_user_api_key")) {
        return jsonResponse({ accessToken: tokenExpiringAt(2_000_000_000) });
      }
      return jsonResponse({
        planUsage: { autoPercentUsed: 40, apiPercentUsed: 5 },
        billingCycleStart: 1_756_000_000_000,
        billingCycleEnd: 1_758_000_000_000,
      });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => 1_700_000_000_000,
      credentials: { cursor: async () => "cursor-key" },
    });
    const context = contextWithGlobal();
    const snapshot = await reader(context, "cursor");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows.map((window) => window.usedPercent)).toEqual([40, 5]);
    await reader(context, "cursor", { force: true });
    expect(urls).toEqual([
      `${CURSOR_API_BASE}/auth/exchange_user_api_key`,
      `${CURSOR_API_BASE}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
      `${CURSOR_API_BASE}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
    ]);
  });

  test("coalesces concurrent reads of the same platform", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ usage: { rolling: { status: "ok", percent: 3 } } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl });
    const context = contextWithGlobal({ openCodeZenApiKey: "zen-key" });
    const [first, second] = await Promise.all([
      reader(context, "opencode"),
      reader(context, "opencode"),
    ]);
    expect(first).toBe(second);
    expect(calls).toBe(1);
  });
});

describe("recordSessionWindows", () => {
  test("serves a running session's windows instead of reading the provider", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    let clock = 1_700_000_000_000;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
    });
    reader.recordSessionWindows("claude", [
      { window: "five_hour", label: "5-hour limit", usedPercent: 12 },
    ]);
    const snapshot = await reader(contextWithGlobal(), "claude");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows[0]?.usedPercent).toBe(12);
    expect(calls).toBe(0);

    clock += 121_000;
    await reader(contextWithGlobal(), "claude");
    expect(calls).toBe(1);
  });

  test("a changed session snapshot defers the next read by a full window", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ five_hour: { utilization: 99 } });
    }) as unknown as typeof fetch;
    let clock = 1_700_000_000_000;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
    });
    reader.recordSessionWindows("claude", [{ window: "five_hour", usedPercent: 12 }]);
    clock += 119_000;
    reader.recordSessionWindows("claude", [{ window: "five_hour", usedPercent: 18 }]);
    clock += 2_000;
    const snapshot = await reader(contextWithGlobal(), "claude");
    expect(snapshot.windows[0]?.usedPercent).toBe(18);
    expect(calls).toBe(0);
  });

  test("an unchanged repeat does not hold the provider read off forever", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ five_hour: { utilization: 99 } });
    }) as unknown as typeof fetch;
    let clock = 1_700_000_000_000;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
    });
    const windows = [{ window: "five_hour", usedPercent: 12 }];
    reader.recordSessionWindows("claude", windows);
    clock += 119_000;
    reader.recordSessionWindows("claude", [...windows]);
    clock += 2_000;
    const snapshot = await reader(contextWithGlobal(), "claude");
    expect(snapshot.windows[0]?.usedPercent).toBe(99);
    expect(calls).toBe(1);
  });

  test("keeps only Cursor's plan rows, not a session's own spend", async () => {
    const reader = createPlanUsageReader({
      now: () => 1_700_000_000_000,
      credentials: { cursor: async () => undefined },
    });
    reader.recordSessionWindows("cursor", [
      { window: "session", label: "This session", spendUsd: 0.4 },
      { window: "cursor-internal-auto", label: "Cursor Models", usedPercent: 40 },
    ]);
    const snapshot = await reader(contextWithGlobal(), "cursor");
    expect(snapshot.windows).toEqual([
      { window: "cursor-internal-auto", label: "Cursor Models", usedPercent: 40 },
    ]);
  });

  test("ignores a session on a platform with no plan read", async () => {
    const reader = createPlanUsageReader({ now: () => 1_700_000_000_000 });
    reader.recordSessionWindows("pi", [{ window: "primary", usedPercent: 10 }]);
    const snapshot = await reader(contextWithGlobal(), "pi");
    expect(snapshot.status).toBe("unavailable");
  });
});

describe("createPlanUsageReader refresh and cache lifetime", () => {
  test("invalidating an account detaches an older in-flight read", async () => {
    let releaseFirst!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return calls === 1
        ? firstResponse
        : jsonResponse({ usage: { rolling: { status: "ok", percent: 99 } } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
    const context = contextWithGlobal({ openCodeZenApiKey: "zen-key" });
    const old = reader(context, "opencode");
    reader.invalidate("opencode");
    const fresh = await reader(context, "opencode");
    expect(fresh.windows[0]?.usedPercent).toBe(99);
    releaseFirst(jsonResponse({ usage: { rolling: { status: "ok", percent: 1 } } }));
    await old;
    expect((await reader(context, "opencode")).windows[0]?.usedPercent).toBe(99);
    expect(calls).toBe(2);
  });
  test("a forced read does not reuse an in-flight non-forced result", async () => {
    let releaseFirst!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return firstResponse;
      return jsonResponse({ usage: { rolling: { status: "ok", percent: 99 } } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
    const context = contextWithGlobal({ openCodeZenApiKey: "zen-key" });

    const pending = reader(context, "opencode");
    const forced = await reader(context, "opencode", { force: true });
    expect(forced.windows[0]?.usedPercent).toBe(99);

    releaseFirst(jsonResponse({ usage: { rolling: { status: "ok", percent: 1 } } }));
    const stale = await pending;
    expect(stale.windows[0]?.usedPercent).toBe(1);

    // The stale non-forced read must not have overwritten the forced result.
    const cached = await reader(context, "opencode");
    expect(cached.windows[0]?.usedPercent).toBe(99);
  });

  test("holds an unavailable snapshot only briefly so a fixed credential is picked up", async () => {
    let clock = 1_700_000_000_000;
    let available = false;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({ five_hour: { utilization: 9 } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => (available ? "token" : undefined) },
    });
    const first = await reader(contextWithGlobal(), "claude");
    expect(first.status).toBe("unavailable");

    available = true;
    clock += ERROR_CACHE_TTL_MS + 1;
    const second = await reader(contextWithGlobal(), "claude");
    expect(second.status).toBe("ok");
    expect(calls).toBe(1);
  });
});

describe("createPlanUsageReader rate limits", () => {
  test("session cache expiry cannot bypass a five-minute 429 deadline", async () => {
    let clock = 1_700_000_000_000;
    let calls = 0;
    const reader = createPlanUsageReader({
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
      fetchImpl: (async () => {
        calls += 1;
        return new Response(null, { status: 429, headers: { "retry-after": "300" } });
      }) as unknown as typeof fetch,
    });
    const context = contextWithGlobal();
    const limited = await reader(context, "claude");
    clock += 1_000;
    reader.recordSessionWindows("claude", [{ window: "five_hour", usedPercent: 22 }]);
    expect((await reader(context, "claude")).windows[0]?.usedPercent).toBe(22);
    clock += 121_000;
    expect(await reader(context, "claude")).toBe(limited);
    expect(await reader(context, "claude", { force: true })).toBe(limited);
    expect(calls).toBe(1);
    clock += 178_001;
    await reader(context, "claude");
    expect(calls).toBe(2);
  });

  test("waits out a 429, even when forced, and shows the last good reading meanwhile", async () => {
    let clock = 1_700_000_000_000;
    let limited = false;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return limited
        ? new Response(null, { status: 429, headers: { "retry-after": "120" } })
        : jsonResponse({ five_hour: { utilization: 37 } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
    });
    const context = contextWithGlobal();
    const fresh = await reader(context, "claude");
    expect(fresh.status).toBe("ok");

    limited = true;
    const stale = await reader(context, "claude", { force: true });
    expect(stale).toMatchObject({ status: "ok", stale: true, fetchedAt: fresh.fetchedAt });
    expect(stale.windows[0]?.usedPercent).toBe(37);
    expect(stale.message).toContain("HTTP 429");
    expect(calls).toBe(2);

    clock += 60_000;
    expect(await reader(context, "claude", { force: true })).toBe(stale);
    expect(calls).toBe(2);

    limited = false;
    clock += 60_001;
    expect((await reader(context, "claude")).stale).toBeUndefined();
    expect(calls).toBe(3);
  });

  test("backs off five minutes when a 429 names no wait", async () => {
    let clock = 1_700_000_000_000;
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(null, { status: 429 });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
    });
    const context = contextWithGlobal();
    const first = await reader(context, "claude");
    expect(first.status).toBe("error");
    expect(first.message).toContain("Retrying in 5 minutes");
    clock += RATE_LIMIT_BACKOFF_MS - 1;
    await reader(context, "claude", { force: true });
    expect(calls).toBe(1);
    clock += 2;
    await reader(context, "claude");
    expect(calls).toBe(2);
  });

  test("an account switch clears the wait", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response(null, { status: 429 });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => 1_700_000_000_000,
      credentials: { claude: async () => "oauth-token" },
    });
    await reader(contextWithGlobal(), "claude");
    reader.invalidate("claude");
    await reader(contextWithGlobal(), "claude");
    expect(calls).toBe(2);
  });
});

describe("createPlanUsageReader Cursor token lifecycle", () => {
  test("mints a fresh dashboard token after the dashboard rejects one", async () => {
    let exchanges = 0;
    let dashboards = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).endsWith("/auth/exchange_user_api_key")) {
        exchanges += 1;
        return jsonResponse({ accessToken: tokenExpiringAt(2_000_000_000) });
      }
      dashboards += 1;
      if (dashboards === 1) return new Response(null, { status: 401 });
      return jsonResponse({ planUsage: { autoPercentUsed: 40 } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => 1_700_000_000_000,
      credentials: { cursor: async () => "cursor-key" },
    });
    const context = contextWithGlobal();

    const first = await reader(context, "cursor");
    expect(first.status).toBe("unavailable");
    expect(exchanges).toBe(1);

    const second = await reader(context, "cursor", { force: true });
    expect(second.status).toBe("ok");
    expect(exchanges).toBe(2);
  });

  test("reports unavailable when the Cursor exchange fails", async () => {
    const fetchImpl = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      credentials: { cursor: async () => "cursor-key" },
    });
    const snapshot = await reader(contextWithGlobal(), "cursor");
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.message).toMatch(/would not exchange/);
  });

  test("reuses the token for the fallback lifetime when the payload omits an expiry", async () => {
    let clock = 1_700_000_000_000;
    let exchanges = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (String(input).endsWith("/auth/exchange_user_api_key")) {
        exchanges += 1;
        return jsonResponse({ accessToken: "opaque-token" });
      }
      return jsonResponse({ planUsage: { autoPercentUsed: 40 } });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { cursor: async () => "cursor-key" },
    });
    const context = contextWithGlobal();

    await reader(context, "cursor");
    clock += 54 * 60_000;
    await reader(context, "cursor", { force: true });
    expect(exchanges).toBe(1);

    clock += 2 * 60_000;
    await reader(context, "cursor", { force: true });
    expect(exchanges).toBe(2);
  });
});

describe("createPlanUsageReader credential resolution", () => {
  test("reads the Cursor login Orkestrator stored and skips an expired one", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ork-plan-usage-"));
    try {
      const credentialDir = path.join(dir, "cursor-sdk");
      await mkdir(credentialDir, { recursive: true });
      const credentialFile = path.join(credentialDir, "auth.json");
      const seenAuth: string[] = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/auth/exchange_user_api_key")) {
          seenAuth.push(((init?.headers ?? {}) as Record<string, string>).Authorization ?? "");
          return jsonResponse({ accessToken: tokenExpiringAt(2_000_000_000) });
        }
        return jsonResponse({ planUsage: { autoPercentUsed: 40 } });
      }) as unknown as typeof fetch;
      const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
      const context = contextWithGlobal(
        {},
        {
          storage: {
            loadConfig: async () => ({ global: {} }),
            getDataDir: () => dir,
            ...NO_AGENT_ACCOUNTS,
          },
          runtime: { accounts: new AgentAccountsRuntime() },
        },
      );

      await writeFile(
        credentialFile,
        JSON.stringify({ apiKey: "expired-key", apiKeyExpiresAtMs: 1_000_000_000_000 }),
      );
      const expired = await reader(context, "cursor");
      expect(expired.status).toBe("unavailable");
      expect(seenAuth).toEqual([]);

      await writeFile(
        credentialFile,
        JSON.stringify({ apiKey: "stored-key", apiKeyExpiresAtMs: 2_000_000_000_000 }),
      );
      const stored = await reader(context, "cursor", { force: true });
      expect(stored.status).toBe("ok");
      expect(seenAuth).toEqual(["Bearer stored-key"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resolves Codex auth from CODEX_HOME", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ork-plan-usage-"));
    const originalCodexHome = process.env.CODEX_HOME;
    try {
      const codexHome = path.join(dir, "codex-home");
      await mkdir(codexHome, { recursive: true });
      await writeFile(
        path.join(codexHome, "auth.json"),
        JSON.stringify({ tokens: { access_token: tokenExpiringAt(2_000_000_000) } }),
      );
      process.env.CODEX_HOME = codexHome;
      const fetchImpl = (async () =>
        jsonResponse({
          rate_limits: { primary: { used_percent: 20, window_minutes: 300 } },
        })) as unknown as typeof fetch;
      const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
      const snapshot = await reader(contextWithGlobal(), "codex");
      expect(snapshot.status).toBe("ok");
      expect(snapshot.windows[0]?.usedPercent).toBe(20);
    } finally {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("reads the active added Codex account instead of the host login", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ork-plan-usage-"));
    const accountId = "11111111-2222-4333-8444-555555555555";
    try {
      const accountHome = path.join(dir, "agent-accounts", "codex", accountId);
      await mkdir(accountHome, { recursive: true });
      await writeFile(
        path.join(accountHome, "auth.json"),
        JSON.stringify({ tokens: { access_token: tokenExpiringAt(2_000_000_000) } }),
      );
      const seen: string[] = [];
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        seen.push(String((init?.headers as Record<string, string>)?.Authorization));
        return jsonResponse({
          rate_limits: { primary: { used_percent: 55, window_minutes: 300 } },
        });
      }) as unknown as typeof fetch;
      const context = {
        // An agent-test profile with no granted host login: only the added
        // account can supply a credential.
        runtimeFlavor: "agent-test",
        credentialSources: new Set(),
        storage: {
          loadConfig: async () => ({ global: {} }),
          getDataDir: () => dir,
          agentAccounts: {
            loadAgentAccounts: async () => ({
              version: 1,
              accounts: [],
              active: { codex: accountId },
            }),
            agentAccountsDirectory: () => path.join(dir, "agent-accounts"),
          },
        },
        runtime: { accounts: new AgentAccountsRuntime() },
      } as unknown as CommandContext;
      const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
      const snapshot = await reader(context, "codex");
      expect(snapshot.status).toBe("ok");
      expect(snapshot.windows[0]?.usedPercent).toBe(55);
      expect(seen).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses host credentials an agent-test profile did not grant", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({ fetchImpl, now: () => 1_700_000_000_000 });
    const context = contextWithGlobal(
      {},
      {
        runtimeFlavor: "agent-test",
        credentialSources: new Set(["claude"]),
        storage: {
          loadConfig: async () => ({ global: {} }),
          getDataDir: () => "/nonexistent",
          ...NO_AGENT_ACCOUNTS,
        },
        runtime: { accounts: new AgentAccountsRuntime() },
      },
    );

    const cursor = await reader(context, "cursor");
    expect(cursor.status).toBe("unavailable");
    const codex = await reader(context, "codex");
    expect(codex.status).toBe("unavailable");
    expect(codex.message).toMatch(/Sign in to Codex/);
    expect(calls).toBe(0);
  });
});

describe("the backend's plan-usage cache integration", () => {
  test("serves windows a session recorded to the backend's cache", async () => {
    const accounts = new AgentAccountsRuntime();
    contextUsageWithPlanUsage(accounts.planUsage, "claude", {
      usedTokens: 1,
      rateLimits: [{ label: "5-hour limit", usedPercent: 33 }],
    });
    const snapshot = await accounts.readPlanUsage(contextWithGlobal(), "claude");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows).toEqual([
      { window: "five_hour", label: "5-hour limit", usedPercent: 33, windowMinutes: 300 },
    ]);
  });
});

describe("limit resets", () => {
  const NOW = Date.parse("2026-11-14T12:00:00.000Z");
  const grant = (over: Record<string, unknown> = {}) => ({
    id: "g1",
    label: "Weekly reset",
    resets_total: 2,
    resets_left: 2,
    ends_at: "2026-12-03T00:00:00.000Z",
    paused: false,
    type: "weekly",
    ...over,
  });

  test("Claude: counts each usable grant's resets and keeps what it clears and when it ends", () => {
    const resets = claudePlanResets(
      {
        cedar_ember: {
          eligible: true,
          grants: [
            grant(),
            grant({ id: "g2", label: "Fable reset", resets_left: 1, type: "full", ends_at: null }),
            grant({ id: "g3", paused: true }),
            grant({ id: "g4", resets_left: 0 }),
            grant({ id: "g5", ends_at: "2026-11-01T00:00:00.000Z" }),
          ],
        },
      },
      NOW,
    );
    expect(resets).toEqual({
      available: 3,
      items: [
        { count: 2, label: "Weekly reset", scope: "weekly", expiresAt: "2026-12-03T00:00:00.000Z" },
        { count: 1, label: "Fable reset", scope: "full" },
      ],
    });
  });

  test("Claude: an ineligible account, an unrecognised block or no block shows nothing", () => {
    expect(claudePlanResets({ cedar_ember: { eligible: false, grants: [grant()] } }, NOW)).toBe(
      undefined,
    );
    expect(claudePlanResets({ cedar_ember: { grants: [grant()] } }, NOW)).toBeUndefined();
    expect(claudePlanResets({ cedar_ember: "x" }, NOW)).toBeUndefined();
    expect(claudePlanResets({ five_hour: { utilization: 1 } }, NOW)).toBeUndefined();
  });

  test("Codex: keeps only available credits that have not lapsed, one reset each", () => {
    const items = codexResetItems(
      {
        credits: [
          { id: "a", status: "available", title: "Full reset", expires_at: "2026-12-01T00:00:00Z" },
          { id: "b", status: "redeemed", expires_at: "2026-12-01T00:00:00Z" },
          { id: "c", status: "available", expires_at: "2026-11-01T00:00:00Z" },
          { id: "d", status: "available", expires_at: 1_796_000_000 },
        ],
      },
      NOW,
    );
    expect(items).toEqual([
      { count: 1, label: "Full reset", expiresAt: "2026-12-01T00:00:00.000Z" },
      { count: 1, expiresAt: "2026-11-30T00:53:20.000Z" },
    ]);
  });

  const codexAuth = JSON.stringify({ tokens: { access_token: tokenExpiringAt(2_000_000_000) } });
  const codexUsage = {
    rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000 } },
    rate_limit_reset_credits: { available_count: 2 },
  };

  test("Codex: the usage payload's count is the answer and the credits endpoint adds expiry", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return String(input) === CODEX_RESET_CREDITS_URL
        ? jsonResponse({
            available_count: 2,
            credits: [{ status: "available", expires_at: "2026-12-01T00:00:00Z", title: "Reset" }],
          })
        : jsonResponse(codexUsage);
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => NOW,
      credentials: { codex: async () => codexAuth },
    });
    const snapshot = await reader(contextWithGlobal(), "codex");
    expect(urls).toEqual([CODEX_USAGE_URL, CODEX_RESET_CREDITS_URL]);
    // The backend may list fewer credits than the count; the count stands.
    expect(snapshot.resets).toEqual({
      available: 2,
      items: [{ count: 1, label: "Reset", expiresAt: "2026-12-01T00:00:00.000Z" }],
    });
  });

  test("Codex: a failed credits read costs the expiry dates, not the count", async () => {
    const fetchImpl = (async (input: string | URL | Request) =>
      String(input) === CODEX_RESET_CREDITS_URL
        ? new Response("<html>blocked</html>", { status: 403 })
        : jsonResponse(codexUsage)) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => NOW,
      credentials: { codex: async () => codexAuth },
    });
    expect((await reader(contextWithGlobal(), "codex")).resets).toEqual({
      available: 2,
      items: [],
    });
  });

  test("Codex: no credits endpoint call and no resets when the account holds none", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return jsonResponse({
        ...codexUsage,
        rate_limit_reset_credits: { available_count: 0 },
      });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => NOW,
      credentials: { codex: async () => codexAuth },
    });
    const snapshot = await reader(contextWithGlobal(), "codex");
    expect(urls).toEqual([CODEX_USAGE_URL]);
    expect(snapshot.resets).toBeUndefined();
  });

  for (const status of [400, 404, 422]) {
    test(`Claude: a ${status} resets refusal preserves the User-Agent on the plain fallback`, async () => {
      const seen: Array<{ url: string; userAgent: string | null }> = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({
          url: String(input),
          userAgent: new Headers(init?.headers).get("User-Agent"),
        });
        return String(input).includes("cedar_ember")
          ? new Response(null, { status })
          : jsonResponse({ five_hour: { utilization: 5 } });
      }) as unknown as typeof fetch;
      const reader = createPlanUsageReader({
        fetchImpl,
        now: () => NOW,
        credentials: { claude: async () => "oauth-token" },
      });
      const snapshot = await reader(contextWithGlobal(), "claude");
      const userAgent = `claude-cli/${PINNED_TOOL_VERSIONS.claude} (external, cli)`;
      expect(seen).toEqual([
        { url: `${CLAUDE_USAGE_URL}?cedar_ember=1`, userAgent },
        { url: CLAUDE_USAGE_URL, userAgent },
      ]);
      expect(snapshot.status).toBe("ok");
      expect(snapshot.resets).toBeUndefined();
    });
  }

  test("Claude: a reading carries the account's resets", async () => {
    const reader = createPlanUsageReader({
      fetchImpl: (async () =>
        jsonResponse({
          five_hour: { utilization: 5 },
          cedar_ember: { eligible: true, grants: [grant()] },
        })) as unknown as typeof fetch,
      now: () => NOW,
      credentials: { claude: async () => "oauth-token" },
    });
    const snapshot = await reader(contextWithGlobal(), "claude");
    expect(snapshot.resets?.available).toBe(2);
  });

  test("Codex: credits already listed in the usage payload skip the credits endpoint", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return jsonResponse({
        ...codexUsage,
        rate_limit_reset_credits: {
          available_count: 2,
          credits: [
            { status: "available", title: "Inline", expires_at: "2026-12-01T00:00:00Z" },
            { status: "available", expires_at: "2026-12-02T00:00:00Z" },
          ],
        },
      });
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => NOW,
      credentials: { codex: async () => codexAuth },
    });
    const snapshot = await reader(contextWithGlobal(), "codex");
    expect(urls).toEqual([CODEX_USAGE_URL]);
    expect(snapshot.resets).toEqual({
      available: 2,
      items: [
        { count: 1, label: "Inline", expiresAt: "2026-12-01T00:00:00.000Z" },
        { count: 1, expiresAt: "2026-12-02T00:00:00.000Z" },
      ],
    });
  });

  test.each([
    ["a thrown fetch error", () => Promise.reject(new TypeError("fetch failed"))],
    [
      "a timeout",
      () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError")),
    ],
    [
      "invalid JSON on a 2xx",
      () =>
        Promise.resolve(
          new Response("not json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
    ],
  ])("Codex: %s on the credits read keeps the count and the reading", async (_name, detail) => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== CODEX_RESET_CREDITS_URL) return jsonResponse(codexUsage);
      signals.push(init?.signal);
      return detail();
    }) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => NOW,
      credentials: { codex: async () => codexAuth },
    });
    const snapshot = await reader(contextWithGlobal(), "codex");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.stale).toBeUndefined();
    expect(snapshot.windows.length).toBeGreaterThan(0);
    expect(snapshot.resets).toEqual({ available: 2, items: [] });
    // The detail read is bounded by its own timeout, not left to hang the reading.
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  test("a stale last-known reading stops advertising resets that lapsed since", async () => {
    let clock = NOW;
    let refuse = false;
    const fetchImpl = (async () =>
      refuse
        ? new Response(null, { status: 429, headers: { "retry-after": "120" } })
        : jsonResponse({
            five_hour: { utilization: 5 },
            cedar_ember: {
              eligible: true,
              grants: [
                grant({ ends_at: "2026-11-14T12:30:00.000Z" }),
                grant({ id: "g2", label: "Full reset", resets_left: 1, type: "full" }),
              ],
            },
          })) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
    });
    const context = contextWithGlobal();
    expect((await reader(context, "claude")).resets?.available).toBe(3);
    refuse = true;
    clock += 60 * 60 * 1_000;
    const stale = await reader(context, "claude", { force: true });
    expect(stale.stale).toBe(true);
    expect(stale.resets).toEqual({
      available: 1,
      items: [
        { count: 1, label: "Full reset", scope: "full", expiresAt: "2026-12-03T00:00:00.000Z" },
      ],
    });
  });

  test("a stale last-known reading omits resets once all of them lapsed", async () => {
    let clock = NOW;
    let refuse = false;
    const fetchImpl = (async () =>
      refuse
        ? new Response(null, { status: 429, headers: { "retry-after": "120" } })
        : jsonResponse({
            five_hour: { utilization: 5 },
            cedar_ember: {
              eligible: true,
              grants: [grant({ ends_at: "2026-11-14T12:30:00.000Z" })],
            },
          })) as unknown as typeof fetch;
    const reader = createPlanUsageReader({
      fetchImpl,
      now: () => clock,
      credentials: { claude: async () => "oauth-token" },
    });
    const context = contextWithGlobal();
    expect((await reader(context, "claude")).resets?.available).toBe(2);
    refuse = true;
    clock += 60 * 60 * 1_000;
    const stale = await reader(context, "claude", { force: true });
    expect(stale.stale).toBe(true);
    expect(stale.resets).toBeUndefined();
  });
});

describe("the sign-in verdict of a usage read", () => {
  const usage = { five_hour: { utilization: 1, resets_at: "2026-09-11T22:00:00.000Z" } };
  function claudeReader(answer: () => Response | Promise<Response>) {
    let now = 1_000;
    const read = createPlanUsageReader({
      fetchImpl: async () => answer(),
      now: () => now,
      credentials: { claude: async () => "token" },
    });
    return { read, advance: (ms: number) => (now += ms) };
  }

  test("only a 2xx or a 401 settles it; anything else keeps the earlier one and its time", async () => {
    let status = 200;
    const { read, advance } = claudeReader(() => jsonResponse(usage, status));
    const context = contextWithGlobal();
    expect(await read.signInVerdict(context, "claude")).toBeUndefined();
    await read(context, "claude", { force: true });
    expect(await read.signInVerdict(context, "claude")).toEqual({ accepted: true, at: 1_000 });
    for (status of [403, 500]) {
      advance(1_000);
      await read(context, "claude", { force: true });
      expect(await read.signInVerdict(context, "claude")).toEqual({ accepted: true, at: 1_000 });
    }
    status = 401;
    await read(context, "claude", { force: true });
    expect(await read.signInVerdict(context, "claude")).toEqual({ accepted: false, at: 3_000 });
  });

  test("windows a session reported and a read without a credential prove nothing", async () => {
    const read = createPlanUsageReader({
      fetchImpl: async () => jsonResponse(usage),
      credentials: { codex: async () => JSON.stringify({ OPENAI_API_KEY: "key" }) },
    });
    const context = contextWithGlobal();
    read.recordSessionWindows("codex", [{ window: "primary", usedPercent: 3 }]);
    await read(context, "codex");
    await read(context, "codex", { force: true });
    expect(await read.signInVerdict(context, "codex")).toBeUndefined();
  });

  test("a changed account drops it, and a read from before the change cannot bring it back", async () => {
    const answer = Promise.withResolvers<Response>();
    const asked = Promise.withResolvers<void>();
    const { read } = claudeReader(() => {
      asked.resolve();
      return answer.promise;
    });
    const context = contextWithGlobal();
    const before = read(context, "claude", { force: true });
    await asked.promise;
    read.invalidate("claude");
    answer.resolve(jsonResponse(usage));
    await before;
    expect(await read.signInVerdict(context, "claude")).toBeUndefined();
  });

  test("Cursor's key is judged by its exchange, not by the short-lived token", async () => {
    const statuses: Record<string, number> = { exchange: 401, usage: 401 };
    const read = createPlanUsageReader({
      fetchImpl: async (input) =>
        String(input).includes("GetCurrentPeriodUsage")
          ? jsonResponse({}, statuses.usage)
          : jsonResponse({ accessToken: tokenExpiringAt(4_000_000_000) }, statuses.exchange),
      credentials: { cursor: async () => "key" },
    });
    const context = contextWithGlobal();
    await read(context, "cursor", { force: true });
    expect(await read.signInVerdict(context, "cursor")).toMatchObject({ accepted: false });
    statuses.exchange = 200;
    await read(context, "cursor", { force: true });
    expect(await read.signInVerdict(context, "cursor")).toMatchObject({ accepted: true });
  });

  test("a read that a newer one overtook still settles it, and never undoes the newer answer", async () => {
    const answers: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
    const { read } = claudeReader(() => {
      const answer = Promise.withResolvers<Response>();
      answers.push(answer);
      return answer.promise;
    });
    const context = contextWithGlobal();
    const start = async () => {
      const reading = read(context, "claude", { force: true });
      const count = answers.length + 1;
      while (answers.length < count) await new Promise((resolve) => setTimeout(resolve, 0));
      return { reading, answer: answers.at(-1)! };
    };
    const first = await start();
    const second = await start();
    const third = await start();
    first.answer.resolve(jsonResponse(usage));
    await first.reading;
    expect(await read.signInVerdict(context, "claude")).toMatchObject({ accepted: true });
    third.answer.resolve(jsonResponse(usage, 401));
    await third.reading;
    expect(await read.signInVerdict(context, "claude")).toMatchObject({ accepted: false });
    second.answer.resolve(jsonResponse(usage));
    await second.reading;
    expect(await read.signInVerdict(context, "claude")).toMatchObject({ accepted: false });
  });

  test("a replaced Cursor or OpenCode Zen key, or Codex login, has no verdict until it is asked about", async () => {
    let credential = "first";
    const codexAuth = () =>
      JSON.stringify({ tokens: { access_token: tokenExpiringAt(4_000_000_000, { credential }) } });
    const read = createPlanUsageReader({
      fetchImpl: async (input, init) => {
        const sent = new Headers(init?.headers).get("authorization")!;
        if (String(input).includes("GetCurrentPeriodUsage")) return jsonResponse({});
        const first = [
          "Bearer first",
          `Bearer ${tokenExpiringAt(4_000_000_000, { credential: "first" })}`,
        ];
        return jsonResponse({ accessToken: "opaque" }, first.includes(sent) ? 200 : 401);
      },
      credentials: { cursor: async () => credential, codex: async () => codexAuth() },
    });
    const contextNow = () => contextWithGlobal({ openCodeZenApiKey: credential });
    for (const platform of ["cursor", "opencode", "codex"] as const) {
      credential = "first";
      await read.checkSignIn(contextNow(), platform);
      expect(await read.signInVerdict(contextNow(), platform)).toMatchObject({ accepted: true });
      credential = "second";
      expect(await read.signInVerdict(contextNow(), platform)).toBeUndefined();
      await read.checkSignIn(contextNow(), platform);
      expect(await read.signInVerdict(contextNow(), platform)).toMatchObject({ accepted: false });
    }
  });

  test("a Codex token past its expiry says so itself, also after it was accepted", async () => {
    let now = 1_700_000_000_000;
    let requests = 0;
    const tokens: Record<string, string> = { access_token: tokenExpiringAt(1_700_000_060) };
    const read = createPlanUsageReader({
      fetchImpl: async () => {
        requests += 1;
        return jsonResponse({});
      },
      now: () => now,
      credentials: { codex: async () => JSON.stringify({ tokens }) },
    });
    const context = contextWithGlobal();
    await read.checkSignIn(context, "codex");
    expect(await read.signInVerdict(context, "codex")).toEqual({ accepted: true, at: now });
    now += 60_000;
    const expired = (renewable: boolean) => ({
      accepted: false,
      at: now,
      expiry: { renewable },
    });
    expect(await read.signInVerdict(context, "codex")).toEqual(expired(false));
    tokens.refresh_token = "refresh";
    expect(await read.signInVerdict(context, "codex")).toEqual(expired(true));
    await read.checkSignIn(context, "codex");
    expect(requests).toBe(1);
  });

  test("a stored Claude login past its expiry says so, and whether it can be renewed", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ork-plan-usage-"));
    const accountId = "11111111-2222-4333-8444-555555555555";
    try {
      const home = path.join(dir, "agent-accounts", "claude", accountId);
      await mkdir(home, { recursive: true });
      const now = 1_700_000_000_000;
      let requests = 0;
      const read = createPlanUsageReader({
        fetchImpl: async () => {
          requests += 1;
          return jsonResponse(usage);
        },
        now: () => now,
      });
      const context = contextWithGlobal(
        {},
        {
          storage: {
            loadConfig: async () => ({ global: {} }),
            getDataDir: () => dir,
            agentAccounts: {
              loadAgentAccounts: async () => ({
                version: 1,
                accounts: [],
                active: { claude: accountId },
              }),
              agentAccountsDirectory: () => path.join(dir, "agent-accounts"),
            },
          },
        },
      );
      const store = (login: Record<string, unknown>) =>
        writeFile(
          path.join(home, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: "access", ...login } }),
        );
      await store({ expiresAt: now + 3_600_000 });
      await read.checkSignIn(context, "claude");
      expect(await read.signInVerdict(context, "claude")).toEqual({ accepted: true, at: now });
      for (const refreshToken of [undefined, "refresh"]) {
        await store({ expiresAt: now - 1, refreshToken });
        expect(await read.signInVerdict(context, "claude")).toEqual({
          accepted: false,
          at: now,
          expiry: { renewable: refreshToken !== undefined },
        });
        await read.checkSignIn(context, "claude");
      }
      expect(requests).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a token Cursor gave earlier does not vouch for the key; a check exchanges it again", async () => {
    let now = 1_700_000_000_000;
    let exchange = 200;
    const read = createPlanUsageReader({
      fetchImpl: async (input) =>
        String(input).includes("GetCurrentPeriodUsage")
          ? jsonResponse({ planUsage: { autoPercentUsed: 40 } })
          : jsonResponse({ accessToken: tokenExpiringAt(4_000_000_000) }, exchange),
      now: () => now,
      credentials: { cursor: async () => "key" },
    });
    const context = contextWithGlobal();
    await read.checkSignIn(context, "cursor");
    const accepted = { accepted: true, at: now };
    expect(await read.signInVerdict(context, "cursor")).toEqual(accepted);
    now += 11 * 60_000;
    exchange = 401;
    // The usage card reads on with the earlier token, which proves nothing about the key.
    expect((await read(context, "cursor", { force: true })).status).toBe("ok");
    expect(await read.signInVerdict(context, "cursor")).toEqual(accepted);
    // An exchange that failed for another reason settles nothing and costs the card nothing.
    exchange = 500;
    await read.checkSignIn(context, "cursor");
    expect((await read(context, "cursor")).status).toBe("ok");
    expect(await read.signInVerdict(context, "cursor")).toEqual(accepted);
    exchange = 401;
    await read.checkSignIn(context, "cursor");
    expect(await read.signInVerdict(context, "cursor")).toEqual({ accepted: false, at: now });
  });
});
