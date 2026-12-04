import { describe, expect, test } from "bun:test";
import { parseTicketMarkdown } from "@orkestrator/protocol/ticket-sections";
import { ticketFor } from "./diagnostics-ticket.js";
import { explainEvidence, explainSignal } from "./explain.js";
import type { DigestRecord, DigestSignal } from "./ledger.js";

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
      "`git grep -n '\"prompt.processing-failed\"' -- apps bridges packages`",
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
