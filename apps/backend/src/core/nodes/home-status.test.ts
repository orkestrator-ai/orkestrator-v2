import { describe, expect, test } from "bun:test";
import { AGENT_MAIL_MAX_BODY_BYTES } from "@orkestrator/protocol/agent-mail";
import type { HomeStatusRound, HomeStatusTarget } from "../storage/index.js";
import { renderHomeStatusUpdate } from "./home-status.js";

const target = (index: number, extra: Partial<HomeStatusTarget> = {}): HomeStatusTarget => ({
  key: `key-${index}`,
  // As long as the update shows a project and a machine name.
  label: `project-${String(index).padStart(3, "0")}-`.padEnd(80, "p"),
  machine: "machine-".padEnd(60, "m"),
  nodeId: "bk_self" as HomeStatusTarget["nodeId"],
  projectId: `p-${index}`,
  questionId: `q-${index}`,
  state: "replied",
  attempts: 1,
  ...extra,
});

const replied = (index: number, body: string, late = false) =>
  target(index, { reply: { body, at: "2026-12-01T09:00:00.000Z", late } });

const round = (targets: HomeStatusTarget[]): HomeStatusRound => ({
  id: "status-1",
  requestId: "request-1",
  payloadHash: "hash",
  conversationId: "main",
  mailboxIncarnationId: "box",
  question: "Any news? ".repeat(400),
  createdAt: "2026-12-01T09:00:00.000Z",
  deadline: 1,
  targets,
});

const sections = (text: string) => text.match(/^project-\d{3}-p+ \(machine-m+\) replied:$/gm) ?? [];

describe("the combined status update", () => {
  for (const [name, body] of [
    ["long", "x".repeat(4096)],
    ["one-line", "ok"],
    ["many-line", "é\n".repeat(1300)],
  ] as const)
    test(`a largest round with ${name} replies accounts for every project within one mail`, () => {
      const silent = (["no-answer", "offline", "could-not-start", "not-asked"] as const).flatMap(
        (state, group) =>
          Array.from({ length: 60 }, (_, index) =>
            target(300 + group * 100 + index, { state, reason: "r".repeat(200) }),
          ),
      );
      const text = renderHomeStatusUpdate(
        round([...Array.from({ length: 200 }, (_, index) => replied(index, body)), ...silent]),
      );
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(AGENT_MAIL_MAX_BODY_BYTES);
      const omitted = Number(/^(\d+) more projects replied, left out/m.exec(text)?.[1] ?? 0);
      const shown = sections(text).length;
      expect(shown).toBeGreaterThan(5);
      expect(shown + omitted).toBe(200);
      // The lists of who did not reply stay whole, each with what it left out.
      for (const title of [
        "Did not answer in time (60):",
        "Machine offline (60):",
        "Coordinator could not start (60):",
        "Not asked: inactive for the last 7 days (60):",
      ]) {
        const list = text.slice(text.indexOf(title)).split("\n\n")[0]!;
        expect(list).toStartWith(title);
        const more = Number(/- and (\d+) more; get_status_update lists them/.exec(list)?.[1] ?? 0);
        expect((list.match(/^- project-/gm) ?? []).length + more).toBe(60);
      }
    });

  test("a long reply is shortened with a notice and never crowds out a short one", () => {
    const text = renderHomeStatusUpdate(
      round(Array.from({ length: 20 }, (_, i) => replied(i, i === 0 ? "ok" : "y".repeat(4096)))),
    );
    expect(sections(text)).toHaveLength(20);
    expect(text).toContain("replied:\n> ok\n\n");
    expect(text.match(/\(shortened; get_status_update has the full reply\)/g)).toHaveLength(19);
    expect(text).not.toContain("left out here");
  });

  test("replies that fit are whole, and a late one says so", () => {
    const text = renderHomeStatusUpdate(round([replied(1, "One\nTwo"), replied(2, "Three", true)]));
    expect(text).toContain("replied:\n> One\n> Two\n\n");
    expect(text).toContain("replied late:\n> Three");
    expect(text).not.toContain("shortened");
  });
});
