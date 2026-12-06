/**
 * Shared-component grouping (to-do 8339, retired): which captures give a note a
 * component key, how the key follows capture changes and quota, and how the
 * groups read, its filters, paging, lookups and the request preselection
 * agree with the list.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  WEB_ANNOTATION_LIMITS,
  webAnnotationPageKey,
  type WebAnnotation,
  type WebAnnotationCaptureInput,
  type WebAnnotationSourceHint,
  type WebAnnotationTargetKind,
} from "@orkestrator/protocol/web-annotations";
import {
  fixtureAnnotation,
  fixtureCaptureInput,
  fixtureDestination,
  fixturePage,
} from "@orkestrator/protocol/testing/web-annotations-fixtures";
import type { DispatchEnvironment } from "./contracts.js";
import { deriveWebAnnotationComponent, webAnnotationComponentKey } from "./component-groups.js";
import { ENV_A, createHarness, type ServiceHarness } from "./test-support.js";
import { rejectionDetail } from "./test-helpers.js";

let harness: ServiceHarness | undefined;
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

/** Paths the fake workspace check reports as existing. */
const EXISTING = new Set(["src/Button.tsx", "src/Card.tsx", "src/Layout.tsx", "src/Widgets.tsx"]);

async function wired(): Promise<ServiceHarness> {
  harness = await createHarness();
  harness.host.environments.set(ENV_A, {
    id: ENV_A,
    environmentType: "local",
    worktreePath: "/workspace/fixture",
    containerId: null,
  });
  (harness.dispatch as { checkWorkspacePaths?: unknown }).checkWorkspacePaths = async (
    _environment: DispatchEnvironment,
    paths: readonly string[],
  ) => paths.map((path) => ({ path, status: EXISTING.has(path) ? "exists" : "missing" }));
  return harness;
}

function hint(path: string, extra: Partial<WebAnnotationSourceHint> = {}): WebAnnotationSourceHint {
  return { producer: "vite-babel", path, verified: false, ...extra };
}

const BUTTON = hint("src/Button.tsx", { line: 12, component: "Button", placement: "target" });

function captureOn(
  route: string,
  hints: WebAnnotationSourceHint[] | undefined,
  kind: Exclude<WebAnnotationTargetKind, "legacy-unresolved"> = "element",
): WebAnnotationCaptureInput {
  const base = fixtureCaptureInput(kind);
  return {
    ...base,
    page: { ...fixturePage, route, displayUrl: `http://localhost:5173${route}` },
    ...(hints && base.evidence ? { evidence: { ...base.evidence, sourceHints: hints } } : {}),
  };
}

let operation = 0;
async function note(
  route: string,
  hints: WebAnnotationSourceHint[] | undefined = [BUTTON],
  kind: Exclude<WebAnnotationTargetKind, "legacy-unresolved"> = "element",
) {
  const receipt = await harness!.service.create({
    environmentId: ENV_A,
    operationId: `op-group-${++operation}`,
    capture: captureOn(route, hints, kind),
    body: `Note on ${route}`,
  });
  return (await harness!.service.get(ENV_A, receipt.annotationId)).annotation;
}

async function current(annotationId: string): Promise<WebAnnotation> {
  return (await harness!.service.get(ENV_A, annotationId)).annotation;
}

describe("deriving a component key", () => {
  const verifiedButton = { ...BUTTON, verified: true };
  const element = (hints: WebAnnotationSourceHint[]) => ({
    target: fixtureCaptureInput("element").target,
    evidence: { ...fixtureCaptureInput("element").evidence!, sourceHints: hints },
  });

  test("a direct, verified, named nearest hint gives a key from path and name only", () => {
    const component = deriveWebAnnotationComponent(element([verifiedButton]));
    expect(component).toEqual({
      key: webAnnotationComponentKey("src/Button.tsx", "Button"),
      path: "src/Button.tsx",
      name: "Button",
      producer: "vite-babel",
      line: 12,
    });
    // The line is the note's own; it does not split the key.
    expect(deriveWebAnnotationComponent(element([{ ...verifiedButton, line: 40 }]))!.key).toBe(
      component!.key,
    );
  });

  test("two components defined in one file get different keys", () => {
    const a = deriveWebAnnotationComponent(element([{ ...verifiedButton, component: "A" }]));
    const b = deriveWebAnnotationComponent(element([{ ...verifiedButton, component: "B" }]));
    expect(a!.key).not.toBe(b!.key);
  });

  test.each([
    ["missing provenance", { ...verifiedButton, placement: undefined }],
    ["an ancestor fallback", { ...verifiedButton, placement: "ancestor" as const }],
    ["an unnamed hint", { ...verifiedButton, component: undefined }],
    ["a blank name", { ...verifiedButton, component: "  " }],
    ["an unverified path", { ...verifiedButton, verified: false }],
  ])("%s gives no key", (_label, nearest) => {
    expect(deriveWebAnnotationComponent(element([nearest]))).toBeNull();
  });

  test("a nearer unverified hint is not skipped for a verified ancestor", () => {
    expect(
      deriveWebAnnotationComponent(
        element([
          { ...verifiedButton, verified: false },
          { ...verifiedButton, path: "src/Card.tsx" },
        ]),
      ),
    ).toBeNull();
  });

  test("text, region and page captures carry no key", () => {
    for (const kind of ["text-range", "region", "page"] as const) {
      const capture = fixtureCaptureInput(kind);
      expect(
        deriveWebAnnotationComponent({
          target: capture.target,
          evidence: capture.evidence
            ? { ...capture.evidence, sourceHints: [verifiedButton] }
            : null,
        }),
      ).toBeNull();
    }
  });
});

describe("storing the key on the annotation", () => {
  test("create stores it only after the backend verifies the path", async () => {
    await wired();
    const grouped = await note("/a");
    expect(grouped.component).toMatchObject({ path: "src/Button.tsx", name: "Button", line: 12 });
    const missing = await note("/b", [{ ...BUTTON, path: "src/Gone.tsx" }]);
    expect(missing.component).toBeUndefined();
    const layout = await note("/c", [
      hint("src/Layout.tsx", { component: "Layout", placement: "ancestor" }),
    ]);
    expect(layout.component).toBeUndefined();
  });

  test("without a workspace check nothing is verified, so nothing groups", async () => {
    harness = await createHarness();
    expect((await note("/a")).component).toBeUndefined();
    expect((await harness.service.capabilities(ENV_A)).operations.componentGroups).toBe(true);
  });

  test("capture replacement moves a note between groups or ungroups it", async () => {
    await wired();
    const annotation = await note("/a");
    const replace = async (hints: WebAnnotationSourceHint[]) => {
      const before = await current(annotation.id);
      await harness!.service.replaceCapture({
        environmentId: ENV_A,
        operationId: `op-replace-${++operation}`,
        annotationId: annotation.id,
        expectedContentRevision: before.contentRevision,
        capture: captureOn("/a", hints),
      });
      return current(annotation.id);
    };
    const card = hint("src/Card.tsx", { component: "Card", placement: "target" });
    expect((await replace([card])).component?.name).toBe("Card");
    expect((await replace([{ ...card, placement: "ancestor" }])).component).toBeUndefined();
  });

  test("an archive continuation keeps its carried capture's component", async () => {
    await wired();
    const annotation = await note("/a");
    const archived = await harness!.service.archive({
      environmentId: ENV_A,
      operationId: "op-archive",
      annotationId: annotation.id,
      expectedMetadataRevision: annotation.metadataRevision,
    });
    const continuation = await current(archived.continuation.annotationId);
    expect(continuation.component).toEqual(annotation.component!);
  });

  test("an over-quota reselection keeps the previous capture and component", async () => {
    await wired();
    const annotation = await note("/a");
    const store = await harness!.service.storage.environment(ENV_A);
    await store.mutate((tx) => {
      tx.markEssential();
      tx.manifest.usage = { recordBytes: WEB_ANNOTATION_LIMITS.environmentMetadataBytes };
      tx.markDirty();
    });
    const refused = await rejectionDetail(
      harness!.service.replaceCapture({
        environmentId: ENV_A,
        operationId: "op-over",
        annotationId: annotation.id,
        expectedContentRevision: annotation.contentRevision,
        capture: captureOn("/a", [
          hint("src/Card.tsx", { component: "Card", placement: "target" }),
        ]),
      }),
    );
    expect(refused.detail).toMatchObject({ code: "capacity", resource: "metadata-bytes" });
    const after = await current(annotation.id);
    expect(after.currentCaptureId).toBe(annotation.currentCaptureId);
    expect(after.component).toEqual(annotation.component!);
  });

  test("reopening a legacy environment below the quota writes nothing for grouping", async () => {
    await wired();
    const store = await harness!.service.storage.environment(ENV_A);
    // A legacy row: hints without placement were never eligible.
    await store.mutate((tx) => {
      tx.manifest.annotations["annotation-legacy"] = fixtureAnnotation({
        id: "annotation-legacy",
        environmentId: ENV_A,
      });
      tx.touch({ annotationIds: ["annotation-legacy"] });
    });
    const limit = WEB_ANNOTATION_LIMITS.environmentMetadataBytes;
    await store.mutate((tx) => {
      tx.markEssential();
      tx.manifest.usage = { recordBytes: limit - 64 * 1024 };
      tx.markDirty();
    });
    const before = (await harness!.service.storage.environment(ENV_A)).manifest;
    const usage = before.usage.recordBytes;
    const revision = before.revision;
    await harness!.restart();
    const reopened = (await harness!.service.storage.environment(ENV_A)).manifest;
    expect(reopened.revision).toBe(revision);
    expect(reopened.usage.recordBytes).toBe(usage);
    expect(reopened.annotations["annotation-legacy"]!.component).toBeUndefined();
    // Ordinary content and draft writes still fit.
    await note("/fits", undefined, "page");
    await harness!.service.saveDraft({
      environmentId: ENV_A,
      editorId: "editor-1",
      expectedRevision: 0,
      text: "draft",
    });
  });
});

describe("reading groups", () => {
  test("needs two notes on at least two pages; one page never groups", async () => {
    await wired();
    await note("/a");
    await note("/a");
    expect((await harness!.service.componentGroups({ environmentId: ENV_A })).groups).toEqual([]);
    await note("/b");
    const { groups, total } = await harness!.service.componentGroups({ environmentId: ENV_A });
    expect(total).toBe(1);
    expect(groups[0]).toMatchObject({ name: "Button", notes: 3, pages: 2, open: 3 });
  });

  test("unstamped widgets under one stamped layout on two routes form no group", async () => {
    await wired();
    const layout = hint("src/Layout.tsx", { component: "Layout", placement: "ancestor" });
    await note("/a", [layout]);
    await note("/b", [layout]);
    expect((await harness!.service.componentGroups({ environmentId: ENV_A })).total).toBe(0);
  });

  test("filters agree across counts, the threshold, expansion and preselection", async () => {
    await wired();
    const a = await note("/a");
    const b = await note("/b");
    const key = a.component!.key;
    const lookup = (filter = {}) =>
      harness!.service.componentGroups({ environmentId: ENV_A, key, select: true, filter });
    const list = (filter = {}) =>
      harness!.service.list({ environmentId: ENV_A, filter: { ...filter, componentKey: key } });

    expect((await lookup()).group).toMatchObject({ notes: 2, pages: 2 });
    expect((await lookup()).selection!.items.map((item) => item.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    expect((await list()).total).toBe(2);

    // Destination on one page only: the group no longer qualifies under it.
    await harness!.service.update({
      environmentId: ENV_A,
      operationId: "op-dest",
      annotationId: a.id,
      expectedMetadataRevision: (await current(a.id)).metadataRevision,
      defaultDestination: fixtureDestination,
    });
    const destination = { destinationTabId: fixtureDestination.tabId };
    expect((await lookup(destination)).group).toBeNull();
    expect((await lookup(destination)).selection).toBeNull();
    expect((await list(destination)).total).toBe(1);

    // Imported only: neither note is imported.
    expect((await lookup({ importedOnly: true })).group).toBeNull();

    // Hidden notes leave the default count and return with includeHidden.
    await harness!.service.update({
      environmentId: ENV_A,
      operationId: "op-hide",
      annotationId: b.id,
      expectedMetadataRevision: (await current(b.id)).metadataRevision,
      hidden: true,
    });
    expect((await lookup()).group).toBeNull();
    expect((await lookup({ includeHidden: true })).group).toMatchObject({ notes: 2 });

    // Resolved notes leave the open count and stay under "all".
    const resolved = await current(b.id);
    await harness!.service.resolve({
      environmentId: ENV_A,
      operationId: "op-resolve",
      annotationId: b.id,
      expectedContentRevision: resolved.contentRevision,
      expectedCaptureId: resolved.currentCaptureId,
    });
    expect((await lookup({ includeHidden: true })).group).toBeNull();
    expect((await lookup({ includeHidden: true, state: "all" })).group).toMatchObject({
      notes: 2,
      open: 1,
    });
  });

  test("archived members show with includeArchived but are never preselected; deleted never count", async () => {
    await wired();
    const a = await note("/a");
    const b = await note("/b");
    const c = await note("/c");
    await harness!.service.archive({
      environmentId: ENV_A,
      operationId: "op-archive-b",
      annotationId: b.id,
      expectedMetadataRevision: b.metadataRevision,
    });
    const key = a.component!.key;
    const withArchived = await harness!.service.componentGroups({
      environmentId: ENV_A,
      key,
      select: true,
      filter: { includeArchived: true },
    });
    // a, b (archived), b's continuation and c.
    expect(withArchived.group!.notes).toBe(4);
    expect(withArchived.selection!.items.map((item) => item.id)).not.toContain(b.id);
    expect(withArchived.selection!.eligibleNotes).toBe(3);

    await harness!.service.delete({
      environmentId: ENV_A,
      operationId: "op-delete",
      annotationId: c.id,
      expectedMetadataRevision: (await current(c.id)).metadataRevision,
    });
    const afterDelete = await harness!.service.componentGroups({
      environmentId: ENV_A,
      key,
      filter: { includeArchived: true, state: "all" },
    });
    expect(afterDelete.group!.notes).toBe(3);
  });

  test("pages through 201 groups, finds the last by key, and rejects stale cursors", async () => {
    await wired();
    const store = await harness!.service.storage.environment(ENV_A);
    await store.mutate((tx) => {
      for (let group = 0; group < 201; group++) {
        for (const route of ["/one", "/two"]) {
          const id = `annotation-g${group}-${route.slice(1)}`;
          tx.manifest.annotations[id] = fixtureAnnotation({
            id,
            environmentId: ENV_A,
            page: { ...fixturePage, route },
            lastActivityAt: new Date(Date.UTC(2026, 0, 1, 0, 0, group)).toISOString(),
            component: {
              key: webAnnotationComponentKey(`src/C${group}.tsx`, `C${group}`),
              path: `src/C${group}.tsx`,
              name: `C${group}`,
              producer: "vite-babel",
            },
          });
        }
      }
      tx.touch({ annotationIds: Object.keys(tx.manifest.annotations) });
    });
    const first = await harness!.service.componentGroups({ environmentId: ENV_A });
    expect(first.total).toBe(201);
    expect(first.groups).toHaveLength(200);
    expect(first.groups[0]!.name).toBe("C200");
    const second = await harness!.service.componentGroups({
      environmentId: ENV_A,
      cursor: first.nextCursor!,
    });
    expect(second.groups.map((group) => group.name)).toEqual(["C0"]);
    expect(second.nextCursor).toBeNull();

    // The last group by key without loading its overview page.
    const last = await harness!.service.componentGroups({
      environmentId: ENV_A,
      key: webAnnotationComponentKey("src/C0.tsx", "C0"),
    });
    expect(last.group).toMatchObject({ name: "C0", notes: 2, pages: 2 });

    // A filter change or a newer revision needs a fresh first page.
    await expect(
      harness!.service.componentGroups({
        environmentId: ENV_A,
        cursor: first.nextCursor!,
        filter: { state: "all" },
      }),
    ).rejects.toThrow(/another filter/);
    await note("/three");
    await expect(
      harness!.service.componentGroups({ environmentId: ENV_A, cursor: first.nextCursor! }),
    ).rejects.toThrow(/changed during pagination/);
    await expect(
      harness!.service.componentGroups({ environmentId: ENV_A, key: "component-x", cursor: "x" }),
    ).rejects.toThrow(/no cursor/);
  });

  test("twenty newer notes on one page and an older one elsewhere are both covered", async () => {
    await wired();
    const older = await note("/second");
    for (let index = 0; index < 20; index++) {
      harness!.clock.advance(1_000);
      await note("/first");
    }
    const { selection } = await harness!.service.componentGroups({
      environmentId: ENV_A,
      key: older.component!.key,
      select: true,
    });
    expect(selection!.items).toHaveLength(20);
    expect(selection!.items.map((item) => item.id)).toContain(older.id);
    expect(selection!.eligibleNotes).toBe(21);
    expect(selection!.eligiblePages).toBe(2);
  });

  test("more than twenty pages gives bounded picks and reports the eligible page total", async () => {
    await wired();
    const notes = [];
    for (let index = 0; index < 23; index++) {
      harness!.clock.advance(1_000);
      notes.push(await note(`/page-${index}`));
    }
    const { selection, group } = await harness!.service.componentGroups({
      environmentId: ENV_A,
      key: notes[0]!.component!.key,
      select: true,
    });
    expect(group!.pages).toBe(23);
    expect(selection!.items).toHaveLength(20);
    expect(selection!.eligiblePages).toBe(23);
    const picked = new Set(selection!.items.map((item) => webAnnotationPageKey(item.page)));
    expect(picked.size).toBe(20);
    // The three oldest pages are the ones outside this request.
    for (const omitted of notes.slice(0, 3)) {
      expect(picked.has(webAnnotationPageKey(omitted.page))).toBe(false);
    }
  });
});
