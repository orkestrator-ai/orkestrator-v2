/**
 * Draft to picture in one call: what create, update and preview answer when
 * the preview settles, fails, outlasts the wait or cannot start.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { artifactError, type ArtifactErrorCode } from "@orkestrator/protocol/transcript-artifacts";

import type { PreviewJob, PreviewJobResult } from "./contracts.js";
import type { ArtifactGrantVerb } from "./grants.js";
import {
  CONVERSATION,
  ENV,
  PROJECT,
  SAMPLE_CHART,
  createHarness,
  fakePng,
  key,
  type Harness,
} from "./service-test-support.js";
import { fitToolResult } from "./tools.js";

let h: Harness;
afterEach(async () => {
  h.runner.release();
  await h.close();
});
const open = async (verificationWaitMs = 10_000) => {
  h = await createHarness({ verificationWaitMs });
};
const page = (html = "<h1>Hello</h1>") => ({
  title: "Page",
  summary: "A page",
  payload: { kind: "html-static", html },
});

describe("draft and preview in one call", () => {
  test("two calls publish a page: the draft's answer has the picture and the receipt", async () => {
    await open();
    const created = await h.call("create_artifact", { requestKey: key(), draft: page() });
    expect(created).toMatchObject({
      ok: true,
      revision: 1,
      kind: "html-static",
      status: "succeeded",
      next: "publish_artifact",
      diagnostics: [],
      imageDelivery: "attached-if-supported",
    });
    expect(created.image).toMatchObject({ mimeType: "image/png" });
    expect(created.captures).toHaveLength(1);
    expect(created.captures[0].height).toBeGreaterThan(0);

    const published = await h.call("publish_artifact", {
      requestKey: key(),
      artifactId: created.artifactId,
      expectedRevision: 1,
      receiptId: created.receiptId,
    });
    expect(published).toMatchObject({ ok: true, artifactId: created.artifactId });
    expect(published.note).toContain("Do not describe");
    expect(h.service.publicationsForConversation(ENV, CONVERSATION)).toHaveLength(1);
  });

  test("repeating the call finds the same draft and preview", async () => {
    await open();
    const args = { requestKey: key(), draft: page() };
    const first = await h.call("create_artifact", args);
    const again = await h.call("create_artifact", args);
    expect(again).toMatchObject({
      artifactId: first.artifactId,
      operationId: first.operationId,
      receiptId: first.receiptId,
    });
    expect(h.runner.calls).toHaveLength(1);
  });

  test("a failed preview keeps the draft, says why and shows where it stopped", async () => {
    await open();
    const captures = ["initial", "diagnostic"].map((label, index) => ({
      png: fakePng(index),
      width: 768,
      height: 200 + index,
      label: label as "initial" | "diagnostic",
    }));
    h.runner.respond = (job: PreviewJob): PreviewJobResult => ({
      kind: job.kind,
      ok: false,
      error: artifactError("validation_failed", "The document raised uncaught JavaScript errors"),
      diagnostics: [
        { severity: "error", code: "uncaught_error", message: "ReferenceError: d3 is not defined" },
      ],
      omittedDiagnostics: 0,
      captures,
      blockedRequests: {},
      browserBuild: h.runner.browserBuild,
    });
    const created = await h.call("create_artifact", { requestKey: key(), draft: page() });
    expect(created).toMatchObject({
      ok: true,
      isError: false,
      status: "failed",
      next: "update_artifact",
      operation: { error: { code: "validation_failed" } },
      image: { mimeType: "image/png" },
    });
    expect(created.receiptId).toBeUndefined();
    expect(created.diagnostics[0].message).toBe("ReferenceError: d3 is not defined");
    expect(created.captures.map((capture: { height: number }) => capture.height)).toEqual([
      200, 201,
    ]);

    h.runner.respond = null;
    const fixed = await h.call("update_artifact", {
      requestKey: key(),
      artifactId: created.artifactId,
      expectedRevision: 1,
      draft: { payload: page("<h1>Fixed</h1>").payload },
    });
    expect(fixed).toMatchObject({ revision: 2, status: "succeeded", next: "publish_artifact" });
  });

  test("a preview that outlasts the wait is still running, and read later", async () => {
    await open(50);
    h.runner.hold();
    const created = await h.call("create_artifact", { requestKey: key(), draft: page() });
    expect(created).toMatchObject({
      ok: true,
      revision: 1,
      status: "running",
      next: "get_artifact_operation",
    });
    h.runner.release();
    await h.service.drain();
    const read = await h.call("get_artifact_operation", { operationId: created.operationId });
    expect(read.operation).toMatchObject({ status: "succeeded" });
  });

  test("a preview that cannot start leaves a usable draft, and preview_artifact retries it", async () => {
    await open();
    h.runner.refuse = "global-queue";
    const created = await h.call("create_artifact", { requestKey: key(), draft: page() });
    expect(created).toMatchObject({
      ok: true,
      isError: false,
      revision: 1,
      previewError: { code: "capacity_exceeded" },
      next: "preview_artifact",
    });
    h.runner.refuse = null;
    const preview = await h.call("preview_artifact", {
      requestKey: key(),
      artifactId: created.artifactId,
      revision: 1,
    });
    expect(preview).toMatchObject({ status: "succeeded", next: "publish_artifact" });
    expect(preview.receiptId).toBeString();
  });

  test("a grant without the preview verb stores the draft and previews nothing", async () => {
    await open();
    const { grant } = h.service.mintArtifactGrant({
      environmentId: ENV,
      projectId: PROJECT,
      conversationKey: CONVERSATION,
      turnId: "turn-1",
      verbs: ["create"],
    });
    const created = await h.call(
      "create_artifact",
      { requestKey: key(), draft: page(), scopeCapability: grant },
      { environmentId: ENV, projectId: PROJECT },
    );
    expect(created).toMatchObject({ ok: true, next: "preview_artifact" });
    expect(h.runner.calls).toHaveLength(0);
  });

  const failWith = (code: ArtifactErrorCode) => {
    h.runner.respond = (job: PreviewJob): PreviewJobResult => ({
      kind: job.kind,
      ok: false,
      error: artifactError(code, `test: ${code}`),
      diagnostics: [],
      omittedDiagnostics: 0,
      captures: [],
      blockedRequests: {},
      browserBuild: h.runner.browserBuild,
    });
  };

  // An edit cannot help a busy renderer, and spends the draft's repair budget.
  test.each([
    ["capacity_exceeded", "preview_artifact"],
    ["renderer_unavailable", null],
    ["validation_failed", "update_artifact"],
    ["package_size_exceeded", "update_artifact"],
  ] as const)("a preview that failed with %s points at %s", async (code, next) => {
    await open();
    failWith(code);
    const created = await h.call("create_artifact", { requestKey: key(), draft: page() });
    expect(created).toMatchObject({ ok: true, status: "failed", next });
    expect(created.operation.error.code).toBe(code);

    // Following a retry's advice works: the same revision previews again.
    if (next !== "preview_artifact") return;
    h.runner.respond = null;
    const again = await h.call("preview_artifact", {
      requestKey: key(),
      artifactId: created.artifactId,
      revision: 1,
    });
    expect(again).toMatchObject({ status: "succeeded", next: "publish_artifact" });
  });

  test("a preview somebody cancelled advises neither an edit nor another preview", async () => {
    await open();
    h.runner.hold();
    const creating = h.call("create_artifact", { requestKey: key(), draft: page() });
    await h.runner.started.promise;
    const [operation] = h.service.store.records(ENV).list("operation");
    const cancelled = await h.call("cancel_artifact_operation", {
      requestKey: key(),
      operationId: operation!.operationId,
    });
    expect(cancelled.isError).toBe(false);
    const created = await creating;
    expect(created).toMatchObject({ ok: true, status: "cancelled" });
    expect(created.next).toBeNull();
  });

  /** What only `get_artifact_operation` may answer. */
  const withheld = ["image", "captures", "receiptId", "diagnostics", "evidence", "operation"];
  const grantOf = (verbs: ArtifactGrantVerb[]) =>
    h.service.mintArtifactGrant({
      environmentId: ENV,
      projectId: PROJECT,
      conversationKey: CONVERSATION,
      turnId: "turn-1",
      verbs,
    }).grant;
  const shared = { environmentId: ENV, projectId: PROJECT };

  test("a grant that may preview but not read gets the admission alone", async () => {
    await open();
    const scopeCapability = grantOf(["create", "preview"]);
    const created = await h.call(
      "create_artifact",
      { requestKey: key(), draft: page(), scopeCapability },
      shared,
    );
    expect(created).toMatchObject({ ok: true, revision: 1 });
    expect(created.operationId).toBeString();
    const previewed = await h.call(
      "preview_artifact",
      { requestKey: key(), artifactId: created.artifactId, revision: 1, scopeCapability },
      shared,
    );
    expect(previewed).toMatchObject({ ok: true });
    expect(previewed.operationId).toBeString();
    for (const answer of [created, previewed])
      for (const field of withheld) expect(answer).not.toHaveProperty(field);

    // The same calls with the read verb carry the result.
    const full = await h.call(
      "create_artifact",
      {
        requestKey: key(),
        draft: page(),
        scopeCapability: grantOf(["create", "preview", "read"]),
      },
      shared,
    );
    expect(full).toMatchObject({ status: "succeeded", next: "publish_artifact" });
    expect(full.image).toBeDefined();
  });

  test("a grant revoked while its preview runs gets the admission alone", async () => {
    await open();
    h.runner.hold();
    const creating = h.call(
      "create_artifact",
      {
        requestKey: key(),
        draft: page(),
        scopeCapability: grantOf(["create", "preview", "read"]),
      },
      shared,
    );
    await h.runner.started.promise;
    expect(h.service.revokeArtifactGrantsForTurn(ENV, "turn-1")).toBe(1);
    h.runner.release();
    const created = await creating;
    expect(created).toMatchObject({ ok: true, revision: 1 });
    for (const field of withheld) expect(created).not.toHaveProperty(field);
    // The preview itself finished and is there for a caller with authority.
    await h.service.drain();
    const read = await h.call("get_artifact_operation", { operationId: created.operationId });
    expect(read.operation).toMatchObject({ status: "succeeded" });
  });

  test("a chart answers with its receipt, and trimming never drops what publishing needs", async () => {
    await open();
    const created = await h.call("create_artifact", {
      requestKey: key(),
      draft: { title: "c", summary: "", payload: { kind: "chart", spec: SAMPLE_CHART } },
    });
    expect(created).toMatchObject({ status: "succeeded", next: "publish_artifact" });
    const { image: _image, ...value } = created;
    const fitted = fitToolResult({ ...value, diagnostics: ["x".repeat(20_000)] });
    expect(fitted).toMatchObject({
      artifactId: created.artifactId,
      receiptId: created.receiptId,
      next: "publish_artifact",
      truncated: true,
    });
  });
});
