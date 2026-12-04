import { describe, expect, test } from "bun:test";
import { parseTicketMarkdown } from "@orkestrator/protocol/ticket-sections";
import { ticketFor } from "./diagnostics-ticket.js";
import { explainEvidence, explainSignal } from "./explain.js";
import { buildDigest, emptyLedger, type DigestRecord, type DigestSignal } from "./ledger.js";
import { extractSignals } from "./signals.js";
import { bundleData, DAY, healthRun, HOUR, MIB } from "./testing/fixtures.js";

const DIGEST = {
  id: "20261204T012010Z-659623c4",
  bundle: { appVersion: "2.39.16-beta" },
  window: { days: 29.441 },
} as unknown as DigestRecord;

function signal(overrides: Partial<DigestSignal>): DigestSignal {
  return {
    signature: "bridge.claude:prompt.processing-failed:claude",
    category: "error",
    source: "essential-log",
    title: "bridge.claude prompt.processing-failed (claude)",
    count: 13,
    firstAt: "2026-11-13T10:00:00.000Z",
    lastAt: "2026-11-15T22:47:33.132Z",
    activeDays: 3,
    measure: { kind: "rate", unit: "per day", value: 0.064 },
    versions: { unknown: { count: 13 } },
    evidence: { level: "error", machines: "beelink, beelink2" },
    score: 60,
    trend: "new",
    previousValue: null,
    ledger: null,
    ...overrides,
  };
}

describe("a diagnostics ticket", () => {
  test("explains a logged event in plain words, from the log vocabulary", () => {
    const ticket = ticketFor(signal({}), DIGEST);
    expect(ticket.title).toBe("Claude bridge: prompt processing failed (claude)");
    const sections = parseTicketMarkdown(ticket.description);
    expect(sections.summary).toContain("An error in the app's own diagnostics.");
    expect(sections.summary).toContain("Seen 13 times on 3 days");
    expect(sections.summary).toContain("on beelink, beelink2.");
    // What happened, where, and why it matters, not just the event name.
    expect(sections.problem).toContain(
      "A prompt accepted by the route failed while processing, before the turn could report it.",
    );
    expect(sections.problem).toContain("It happened in the Claude bridge.");
    expect(sections.problem).toContain("Why it matters:");
    expect(sections.context).toContain("### Background");
    expect(sections.context).toContain("An agent bridge is the small server");
    expect(sections.context).toContain("### What the app recorded");
    expect(sections.context).toContain("### How often and where");
    expect(sections.context).toContain(
      "`git grep -nF -e '\"prompt.processing-failed\"' -- apps bridges packages`",
    );
    expect(sections.context).toContain(
      "Find the declaration in `packages/protocol/src/log-vocabulary/`",
    );
    expect(sections.context).toContain("Reproduce it before changing code");
    expect(sections.notes).toContain("the next self-improvement run marks the signal fixed");
    expect(ticket.criteria).toContain("is at most 0.013 per day");
  });

  test("says what a signal or error code means", () => {
    const explanation = explainSignal(
      signal({
        signature: "local-server:bridge.exited:codex:SIGKILL",
        title: "local-server bridge.exited (codex): SIGKILL",
        evidence: { level: "warn" },
      }),
    );
    expect(explanation.title).toBe("Local server: bridge exited (codex, SIGKILL)");
    expect(explanation.what).toContain("A local bridge process exited");
    expect(explanation.what).toContain("SIGKILL means the process was killed outright");
    expect(explanation.background).toContain("its own process");
  });

  test("explains a signal the digest measures rather than reads from the log", () => {
    const ticket = ticketFor(
      signal({
        signature: "backend:crashed",
        category: "crash",
        source: "health-summary",
        title: "The backend ended without its clean-exit marker (crash, kill or power loss)",
        evidence: { longestRunHours: 5.2, lastRssMiBBeforeCrash: 2100 },
      }),
      DIGEST,
    );
    expect(ticket.title).toBe(
      "The backend ended without its clean-exit marker (crash, kill or power loss)",
    );
    const sections = parseTicketMarkdown(ticket.description);
    expect(sections.problem).toContain("The backend process (the part of Orkestrator");
    expect(sections.problem).toContain("A crash ends a process without warning");
    expect(sections.context).toContain("Memory use just before it ended was up to 2100 MiB.");
    expect(sections.context).toContain("The backend is the process that does Orkestrator's work");
  });

  test("an event the vocabulary does not know still gets a ticket that says so", () => {
    const explanation = explainSignal(
      signal({
        signature: "made-up:thing.broke",
        title: "made-up thing.broke",
        evidence: { custom: 3 },
      }),
    );
    expect(explanation.title).toBe("Made up: thing broke");
    expect(explanation.what).toBe("The app logged the event `thing.broke` in its `made-up` area.");
    expect(explanation.recorded.join("\n")).toContain("no description in the log vocabulary");
    expect(explanation.details).toEqual(["custom: 3."]);
    const guidance = explanation.lookFirst.join("\n");
    expect(guidance).toContain("`git grep -nF -e '\"thing.broke\"' -- apps bridges packages`");
    expect(guidance).not.toContain("packages/protocol/src/log-vocabulary/");
  });

  test("displays event punctuation literally and omits executable guidance for it", () => {
    const event = "thing.broke'`";
    const sections = parseTicketMarkdown(
      ticketFor(
        signal({
          signature: `made-up:${event}`,
          title: `made-up ${event}`,
        }),
        DIGEST,
      ).description,
    );
    expect(sections.problem).toContain("`` thing.broke'` ``");
    expect(sections.context).toContain("no description in the log vocabulary");
    expect(sections.context).not.toContain("git grep");
    expect(sections.context).not.toContain("packages/protocol/src/log-vocabulary/");
  });

  test("keeps an unparseable archive title in literal text", () => {
    const explanation = explainSignal(
      signal({
        signature: "made-up:thing broke`",
        title: "made-up thing broke`",
      }),
    );
    expect(explanation.what).toBe("`` made-up thing broke` ``.");
    expect(explanation.lookFirst).toEqual([]);
  });

  test("omits a command when an archive label resembles a derived signature", () => {
    const explanation = explainSignal(signal({ signature: "recurring:git's-scan:failed" }));
    expect(explanation.what).toContain("recurring job `git's-scan`");
    expect(explanation.lookFirst.join("\n")).not.toContain("git grep");
  });

  test("looks up only vocabulary and code entries that are declared", () => {
    const explanation = explainSignal(
      signal({
        signature: "storage:constructor:toString",
        title: "storage constructor: toString",
      }),
    );
    expect(explanation.what).toContain(
      "The app logged the event `constructor` in its `storage` area.",
    );
    expect(explanation.what).toEndWith("It reported `toString`.");
    expect(explanation.lookFirst.join("\n")).not.toContain("packages/protocol/src/log-vocabulary/");
    expect(explainEvidence({ "error.signal.constructor": 1 })).toEqual([
      "Ended by signal constructor once.",
    ]);
  });

  test("reports a cgroup OOM count alongside the separately classified exit", () => {
    const sections = parseTicketMarkdown(
      ticketFor(
        signal({
          signature: "desktop:backend.exited",
          title: "desktop backend.exited",
          category: "crash",
          evidence: { oomKills: 2, "exitCause.killed": 1 },
        }),
        DIGEST,
      ).description,
    );
    expect(sections.context).toContain("Exit cause `killed` once.");
    expect(sections.context).toContain(
      "The backend's Linux control group (cgroup) recorded up to 2 out-of-memory kills during a single affected run.",
    );
    expect(sections.context).not.toContain("The process was killed for running out of memory");
  });

  test.each(["rate", "gauge"] as const)(
    "keeps the full latest timestamp and short window for a %s",
    (kind) => {
      const lastAt = "2026-11-15T22:47:33.132Z";
      const sections = parseTicketMarkdown(
        ticketFor(
          signal({
            lastAt,
            measure: { kind, unit: kind === "rate" ? "per day" : "MiB", value: 24 },
          }),
          { ...DIGEST, window: { ...DIGEST.window, days: 0.042 } },
        ).description,
      );
      expect(sections.summary).toContain("over the last 1 hour");
      expect(sections.context).toContain(`Last observed at ${lastAt}.`);
    },
  );

  test("falls back to the signal title for an unrecognized measurement", () => {
    const title = "A new backend measurement crossed its threshold";
    const explanation = explainSignal(
      signal({ signature: "backend:new-measurement", source: "health-summary", title }),
    );
    expect(explanation.title).toBe(title);
    expect(explanation.what).toBe(`${title}.`);
    expect(explanation.recorded.join("\n")).toContain("Recorded in the app's health summary");
  });

  test("uses the opening sentence for a vocabulary area with no short name", () => {
    const explanation = explainSignal(
      signal({
        signature: "build.pipeline:hydrate.failed",
        title: "build.pipeline hydrate.failed",
      }),
    );
    expect(explanation.what).toContain(
      "It happened in the `build.pipeline` part of the app: Build delivery, ticket reconciliation and persisted pipeline recovery.",
    );
  });

  test("keeps the original title when a readable title would exceed 140 characters", () => {
    const event = `job.${"failed".repeat(20)}-x`;
    const title = `bridge.claude ${event}`;
    const candidate = signal({ signature: `bridge.claude:${event}`, title });
    expect(explainSignal(candidate).title).toBe(title);
    expect(ticketFor(candidate, DIGEST).title).toBe(title);
  });

  test("evidence fields read as sentences", () => {
    expect(
      explainEvidence({
        "error.signal.SIGTERM": 2,
        "crashReport.false": 1,
        faultSeconds: 90,
        failureRate: 0.25,
        machines: "beelink",
      }),
    ).toEqual([
      "Ended by signal SIGTERM 2 times. SIGTERM means something asked the process to stop, for example the app shutting it down or the operating system logging out.",
      "No crash report was written for 1 ending.",
      "The longest stretch before it recovered on its own was 90 s.",
      "25% of its runs failed.",
    ]);
  });
});

describe("derived diagnostics tickets from a bundle", () => {
  const now = Date.parse("2026-11-15T22:47:33.132Z");
  const data = bundleData({
    createdAt: now,
    health: [
      ...healthRun({ pid: 1, startedAt: now - DAY, hours: 1, clean: false }),
      ...healthRun({
        pid: 2,
        startedAt: now - 3 * HOUR,
        hours: 3,
        clean: false,
        bootAt: now - 4 * HOUR,
        rssStartMiB: 400,
        rssMiBPerHour: 450,
        cpuPercent: 40,
        stalls: 6,
        worstStallMs: 2400,
        jobs: { "git-scan": { started: 100, failed: 5, totalMs: 40 * 60 * 1000 } },
      }),
    ],
    essential: [
      ...[3, 2].map((hoursAgo) => ({
        at: now - hoursAgo * HOUR,
        level: "info" as const,
        area: "logging",
        event: "essential.started",
        fields: { owner: "desktop" },
      })),
      {
        at: now - HOUR,
        level: "error",
        area: "renderer-errors",
        event: "error.recorded",
        fields: { errorClass: "TypeError", boundary: "transcript", fingerprint: "0badf00d" },
      },
    ],
    database: {
      main: { fileBytes: 1, walBytes: 600 * MIB },
      leaseWaits: {
        families: { kanban: { acquired: 3, timedOut: 2, maxWaitMs: 5000 } },
        transactionsBusy: 1,
      },
      slowOperations: {
        series: { "main:select:sessions": { count: 6, totalMs: 1200, maxMs: 300 } },
      },
    },
  });
  const digest = buildDigest(data, extractSignals(data), null, emptyLedger(), new Date(now));

  function sectionsFor(signature: string) {
    const candidate = digest.signals.find((entry) => entry.signature === signature);
    if (!candidate) throw new Error(`Fixture did not produce ${signature}`);
    return parseTicketMarkdown(ticketFor(candidate, digest).description);
  }

  test.each([
    ["backend:rss-growth", "its resident set size", "Compare heap snapshots"],
    ["backend:rss-peak", "memory use reached a high peak", "whole transcripts"],
    ["backend:cpu", "kept a large share of one CPU core busy", "look for polling loops"],
    ["backend:host-restarted", "machine itself stopped or restarted", "the clean exit marker"],
    ["recurring:git-scan:failed", "`git-scan` (work it runs on a timer", "and what it throws"],
    ["recurring:git-scan:busy", "`git-scan` keeps the backend busy", "skip unchanged work"],
    [
      "logging:writer-died:desktop",
      "desktop process started writing the essential event log again",
      "Who writes it",
    ],
    [
      "renderer-errors:TypeError:transcript:0badf00d",
      "class `TypeError`, caught by `transcript`",
      "Find the boundary in the renderer",
    ],
    [
      "storage:slow:main:select:sessions",
      "SQLite database for `main:select:sessions` were slow",
      "queries that scan whole tables",
    ],
    [
      "storage:lease-timeout:kanban",
      "storage lease (a lock that lets one writer change a store at a time) gave up waiting",
      "Find who holds the lease",
    ],
    [
      "storage:lease-wait:kanban",
      "storage lease (a lock that lets one writer change a store at a time) waited a long time",
      "holds the lease across slow awaits",
    ],
    [
      "storage:busy",
      "the SQLite database stayed locked by another writer (SQLITE_BUSY)",
      "their leases and transactions",
    ],
    [
      "storage:wal-large",
      "keeps changes until it folds them into the database file",
      "their leases and transactions",
    ],
  ])("explains %s and gives a place to start", (signature, problem, guidance) => {
    const sections = sectionsFor(signature);
    expect(sections.problem).toContain(problem);
    expect(sections.context).toContain(guidance);
  });

  test("describes measured stalls and where to look for records and possible causes", () => {
    const sections = sectionsFor("backend:event-loop-stalls");
    expect(sections.problem).toContain("The backend's event-loop timer ran late.");
    expect(sections.problem).toContain(
      "requests from the window, agent bridges and CLI can slow down or time out",
    );
    expect(sections.problem).not.toContain("synchronous work");
    expect(sections.context).toContain("The worst stall lasted 2.4 s.");
    expect(sections.context).toContain(
      "essential log can contain entries for stalls of 10 seconds or more",
    );
    expect(sections.context).toContain(
      "Shorter stalls may appear in the full application log if Save logs to disk was on",
    );
    expect(sections.context).toContain("possible causes, including long synchronous work");
  });
});
