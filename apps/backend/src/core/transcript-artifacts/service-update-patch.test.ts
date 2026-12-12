/**
 * `update_artifact` takes a patch (network-bytes 2031): the draft fields it
 * names replace those of revision `expectedRevision`, the rest are kept, and
 * the merged draft is validated as a whole. A full draft, the only form
 * before, is still accepted unchanged.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CONVERSATION,
  ENV,
  createHarness,
  fakePng,
  key,
  type Harness,
} from "./service-test-support.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  h.runner.release();
  await h.close();
});

const SCOPE = { environmentId: ENV, logicalSessionKey: CONVERSATION };

async function create(draft: Record<string, unknown>): Promise<string> {
  const created = await h.call("create_artifact", { requestKey: key(), draft });
  expect(created.isError).toBe(false);
  return created.artifactId;
}

async function source(artifactId: string, revision: number): Promise<string> {
  const read = await h.call("get_artifact", {
    artifactId,
    revision,
    sourceRange: { offsetBytes: 0, limitBytes: 4_096 },
  });
  return read.source.text;
}

describe("update_artifact patches", () => {
  test("a full draft is still a whole replacement", async () => {
    const artifactId = await create({
      title: "Doc",
      summary: "First",
      payload: { kind: "html-static", html: "<p>v1</p>" },
    });
    const updated = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 1,
      draft: {
        title: "Doc 2",
        summary: "Second",
        payload: { kind: "html-static", html: "<p>v2</p>" },
      },
    });
    expect(updated).toMatchObject({ isError: false, revision: 2 });
    const read = await h.call("get_artifact", { artifactId });
    expect(read.revision).toMatchObject({ title: "Doc 2", summary: "Second" });
    expect(await source(artifactId, 2)).toBe("<p>v2</p>");
  });

  test("omitted fields keep the expected revision's values", async () => {
    const artifactId = await create({
      title: "Doc",
      summary: "Kept",
      payload: { kind: "html-static", html: "<p>v1</p>" },
    });
    const retitled = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 1,
      draft: { title: "Renamed" },
    });
    expect(retitled).toMatchObject({ isError: false, revision: 2 });
    const read = await h.call("get_artifact", { artifactId });
    expect(read.revision).toMatchObject({ title: "Renamed", summary: "Kept" });
    expect(await source(artifactId, 2)).toBe("<p>v1</p>");

    const repaired = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 2,
      draft: { payload: { kind: "html-static", html: "<p>v3</p>" } },
    });
    expect(repaired).toMatchObject({ isError: false, revision: 3 });
    expect((await h.call("get_artifact", { artifactId })).revision).toMatchObject({
      title: "Renamed",
      summary: "Kept",
    });
    expect(await source(artifactId, 3)).toBe("<p>v3</p>");
  });

  test("a partial draft inherits assets and a legacy full replacement clears them", async () => {
    const staged = await h.service.stageAsset({
      ...SCOPE,
      name: "logo.png",
      mimeType: "image/png",
      dataBase64: Buffer.from(fakePng(7)).toString("base64"),
    });
    const artifactId = await create({
      title: "Doc",
      summary: "",
      payload: { kind: "html-static", html: "<img src='artifact-asset:logo.png'>" },
      assets: [{ name: "logo.png", assetRef: staged.assetRef }],
    });
    const before = (await h.call("get_artifact", { artifactId })).revision.assets;
    const updated = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 1,
      draft: {
        payload: { kind: "html-static", html: "<p><img src='artifact-asset:logo.png'></p>" },
      },
    });
    expect(updated).toMatchObject({ isError: false, revision: 2 });
    expect((await h.call("get_artifact", { artifactId })).revision.assets).toEqual(before);
    const cleared = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 2,
      draft: {
        title: "No assets",
        summary: "",
        payload: { kind: "html-static", html: "<p>No logo</p>" },
      },
    });
    expect(cleared).toMatchObject({ isError: false, revision: 3 });
    expect((await h.call("get_artifact", { artifactId })).revision.assets).toEqual([]);
    expect((await h.call("get_artifact", { artifactId, revision: 2 })).revision.assets).toEqual(
      before,
    );
  });

  test("a null title inherits the base title and a null payload fails validation", async () => {
    const artifactId = await create({
      title: "Doc",
      summary: "",
      payload: { kind: "html-static", html: "<p>v1</p>" },
    });
    const update = (expectedRevision: number, draft: Record<string, unknown>) =>
      h.call("update_artifact", { requestKey: key(), artifactId, expectedRevision, draft });
    expect(await update(1, { title: null })).toMatchObject({ isError: false, revision: 2 });
    expect((await h.call("get_artifact", { artifactId })).revision.title).toBe("Doc");
    const invalid = await update(2, { payload: null });
    expect(invalid.error.code).toBe("invalid_input");
    expect(invalid.error.fieldErrors).toContainEqual(
      expect.objectContaining({ path: "draft.payload" }),
    );
    expect((await h.call("get_artifact", { artifactId })).artifact.currentRevision).toBe(2);
  });

  test("a patch whose merged draft is invalid is refused, and nothing is written", async () => {
    const artifactId = await create({
      title: "Doc",
      summary: "",
      payload: { kind: "html-static", html: "<p>v1</p>" },
    });
    const tooLong = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 1,
      draft: { title: "t".repeat(500) },
    });
    expect(tooLong.error.code).toBe("invalid_input");
    expect(tooLong.error.fieldErrors.map((entry: { path: string }) => entry.path)).toContain(
      "draft.title",
    );
    const otherKind = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 1,
      draft: { payload: { kind: "mermaid", source: "graph TD; A-->B" } },
    });
    expect(otherKind.error.fieldErrors[0]).toMatchObject({
      path: "draft.payload.kind",
      code: "kind_fixed",
    });
    expect((await h.call("get_artifact", { artifactId })).artifact.currentRevision).toBe(1);
  });

  test("a patch against a revision that does not exist is a conflict, not a validation error", async () => {
    const artifactId = await create({
      title: "Doc",
      summary: "",
      payload: { kind: "html-static", html: "<p>v1</p>" },
    });
    const ahead = await h.call("update_artifact", {
      requestKey: key(),
      artifactId,
      expectedRevision: 5,
      draft: { title: "Ahead" },
    });
    expect(ahead.error).toMatchObject({ code: "revision_conflict", currentRevision: 1 });
    const missing = await h.call("update_artifact", {
      requestKey: key(),
      artifactId: "art-missing",
      expectedRevision: 1,
      draft: { title: "Nobody" },
    });
    expect(missing.error.code).toBe("not_found");
  });
});
