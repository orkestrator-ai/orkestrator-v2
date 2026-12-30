import { describe, expect, test } from "bun:test";
import {
  getPrMonitorDetectionRequest,
  parsePrMonitorCheckResponse,
  parsePrMonitorDetectionResponse,
} from "./pr-monitor.js";
import type { PrMonitorTarget } from "../git/index.js";

const target = {
  environmentId: "env-1",
  branch: "feature/login",
  kind: "local",
  worktreePath: "/tmp/project",
  ready: true,
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
} as PrMonitorTarget;
const own = {
  url: "https://github.com/acme/repo/pull/7",
  state: "OPEN",
  isCrossRepository: false,
  headRefName: "feature/login",
  baseRefName: "main",
};

describe("PR attachment detection", () => {
  test.each(["local", "container"] as const)(
    "%s discovery requests identity and rejects forks",
    (kind) => {
      const request = getPrMonitorDetectionRequest({ ...target, kind });
      expect(request.args.at(-1)).toContain("isCrossRepository");
      expect(
        parsePrMonitorDetectionResponse(
          request,
          JSON.stringify([{ ...own, isCrossRepository: true }]),
        ),
      ).toBeNull();
      expect(
        parsePrMonitorDetectionResponse(
          request,
          JSON.stringify([
            { ...own, url: "https://github.com/acme/repo/pull/8", isCrossRepository: true },
            own,
          ]),
        )?.url,
      ).toBe(own.url);
      expect(
        parsePrMonitorDetectionResponse(
          request,
          JSON.stringify([{ ...own, isCrossRepository: undefined }]),
        ),
      ).toBeNull();
    },
  );

  test("trusted stored attachments still use their exact URL", () => {
    const request = getPrMonitorDetectionRequest({ ...target, prUrl: own.url, prState: "open" });
    expect(request.args).toContain(own.url);
    expect(
      parsePrMonitorDetectionResponse(request, JSON.stringify({ ...own, isCrossRepository: true }))
        ?.url,
    ).toBe(own.url);
  });
});

test("both lookups ask for the title and carry it when GitHub returns one", () => {
  for (const prUrl of [null, own.url]) {
    const request = getPrMonitorDetectionRequest({
      ...target,
      prUrl,
      prState: prUrl ? "open" : null,
    });
    expect(request.args.at(-1)!.split(",")).toContain("title");
    const read = (entry: Record<string, unknown>) =>
      parsePrMonitorDetectionResponse(request, JSON.stringify(prUrl ? entry : [entry]));
    expect(read({ ...own, title: " fix: a title " })?.title).toBe("fix: a title");
    // The length limit falls between characters, never inside an emoji.
    expect(read({ ...own, title: `a${"😀".repeat(400)}` })?.title).toBe(`a${"😀".repeat(299)}`);
    for (const title of [undefined, null, 7, "  "]) {
      expect(read({ ...own, title })).not.toHaveProperty("title");
    }
  }
});

test("check rollups must describe the same head as the mergeability observation", () => {
  const head = "a".repeat(40);
  expect(() =>
    parsePrMonitorCheckResponse(
      JSON.stringify({ headRefOid: "b".repeat(40), statusCheckRollup: [] }),
      head,
    ),
  ).toThrow("PR head changed");
  expect(
    parsePrMonitorCheckResponse(JSON.stringify({ headRefOid: head, statusCheckRollup: [] }), head),
  ).toEqual({ passed: 0, pending: 0, total: 0 });
});

test("authoritative PR metadata carries the full head SHA", () => {
  const headSha = "a".repeat(40);
  const request = getPrMonitorDetectionRequest({ ...target, prUrl: own.url, prState: "open" });
  const baseRefOid = "b".repeat(40);
  expect(request.args.at(-1)).toContain("baseRefOid");
  expect(request.args.at(-1)).toContain("headRefOid");
  expect(
    parsePrMonitorDetectionResponse(
      request,
      JSON.stringify({ ...own, headRefOid: headSha, baseRefOid }),
    ),
  ).toMatchObject({ headSha, baseSha: baseRefOid });
});
