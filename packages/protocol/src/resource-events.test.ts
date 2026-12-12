import { describe, expect, test } from "bun:test";
import {
  isResourceChange,
  isResourceKind,
  isResourceRevisionManifest,
  isScopedResourceSnapshotBatch,
  RESOURCE_MANIFEST_KINDS,
  RESOURCE_CHANGED_EVENT,
  RESOURCE_KINDS,
  type ResourceChange,
} from "./resource-events";

/**
 * These validators sit on a network trust boundary: the gateway serves the web
 * client to arbitrary browsers, so a frame reaching `isResourceChange` has not
 * necessarily been produced by this backend. Everything it accepts triggers a
 * refetch, so the rejection cases matter more than the acceptance one.
 */

function change(overrides: Partial<ResourceChange> = {}): unknown {
  return { resource: "environment", id: "env-1", revision: 1, ...overrides };
}

// The wire boundary must preserve future tags without claiming they are known.
type Assert<T extends true> = T;
type WireCauseIsString = Assert<string extends NonNullable<ResourceChange["cause"]> ? true : false>;
const wireCauseIsString: WireCauseIsString = true;

describe("isResourceKind", () => {
  test("accepts every declared kind", () => {
    for (const kind of RESOURCE_KINDS) {
      expect(isResourceKind(kind)).toBe(true);
    }
  });

  test("rejects an undeclared kind", () => {
    expect(isResourceKind("environments")).toBe(false);
    expect(isResourceKind("")).toBe(false);
  });

  test("rejects non-strings", () => {
    for (const value of [null, undefined, 1, {}, [], true]) {
      expect(isResourceKind(value)).toBe(false);
    }
  });

  test("declares no duplicate kinds", () => {
    expect(new Set(RESOURCE_KINDS).size).toBe(RESOURCE_KINDS.length);
  });
});

describe("isResourceChange", () => {
  test("accepts a well-formed change", () => {
    expect(isResourceChange(change())).toBe(true);
  });

  test("accepts a well-formed project-attributed change", () => {
    expect(isResourceChange(change({ projectId: "project-1" }))).toBe(true);
  });

  test("accepts scoped deletions and rejects incomplete native session scope", () => {
    expect(
      isResourceChange(
        change({
          resource: "native-agent-session",
          agent: "codex",
          logicalSessionKey: "environment:tab",
          deleted: true,
        }),
      ),
    ).toBe(true);
    expect(isResourceChange(change({ resource: "native-agent-session", agent: "codex" }))).toBe(
      false,
    );
  });

  test("accepts a native session cause, a newer backend's included, and rejects a malformed one", () => {
    const native = { resource: "native-agent-session" as const, id: "env-1" };
    expect(isResourceChange(change({ ...native, cause: "discovery-renewal" }))).toBe(true);
    const future = change({ ...native, cause: "a-later-cause" });
    expect(wireCauseIsString).toBe(true);
    expect(isResourceChange(future)).toBe(true);
    for (const cause of ["", 7, "x".repeat(65)]) {
      expect(isResourceChange({ ...(change(native) as object), cause })).toBe(false);
    }
  });

  test("accepts a Kanban change naming one ticket and rejects a malformed record id", () => {
    const kanban = { resource: "kanban" as const, id: "project-1" };
    expect(isResourceChange(change({ ...kanban, recordId: "ticket-1" }))).toBe(true);
    for (const recordId of ["", 7, null, "x".repeat(4_097)]) {
      expect(isResourceChange({ ...(change(kanban) as object), recordId })).toBe(false);
    }
  });

  test("accepts a pane layout change naming its row revision and rejects a malformed one", () => {
    const layout = { resource: "pane-layout" as const, id: "env-1" };
    expect(isResourceChange(change({ ...layout, recordRevision: 4 }))).toBe(true);
    for (const recordRevision of [0, -1, 1.5, "4", null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isResourceChange({ ...(change(layout) as object), recordRevision })).toBe(false);
    }
  });

  test("accepts a change carrying extra fields", () => {
    expect(isResourceChange({ ...(change() as object), extra: "ignored" })).toBe(true);
  });

  test("rejects non-objects", () => {
    for (const value of [null, undefined, "environment", 7, true]) {
      expect(isResourceChange(value)).toBe(false);
    }
  });

  test("rejects an unknown resource kind", () => {
    expect(isResourceChange(change({ resource: "secrets" as never }))).toBe(false);
  });

  test("rejects a missing or blank id", () => {
    expect(isResourceChange(change({ id: "" }))).toBe(false);
    expect(isResourceChange({ resource: "environment", revision: 1 })).toBe(false);
  });

  test("rejects a non-string id", () => {
    expect(isResourceChange(change({ id: 42 as never }))).toBe(false);
  });

  test("rejects a blank or non-string project id", () => {
    for (const projectId of ["", "   ", 42, null, {}, []]) {
      expect(isResourceChange(change({ projectId: projectId as never }))).toBe(false);
    }
  });

  test("rejects a non-finite revision", () => {
    // NaN and Infinity are `typeof "number"`, so the finiteness check is the
    // only thing standing between them and the coalescing comparison.
    expect(isResourceChange(change({ revision: Number.NaN }))).toBe(false);
    expect(isResourceChange(change({ revision: Number.POSITIVE_INFINITY }))).toBe(false);
  });

  test("rejects a revision that cannot be part of the positive integer sequence", () => {
    for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(isResourceChange(change({ revision }))).toBe(false);
    }
  });

  test("rejects a non-number revision", () => {
    expect(isResourceChange(change({ revision: "1" as never }))).toBe(false);
    expect(isResourceChange({ resource: "environment", id: "env-1" })).toBe(false);
  });
});

describe("scoped snapshot batches", () => {
  test("accepts allowlisted reads and rejects arbitrary command execution", () => {
    const entry = {
      resource: "pane-layout",
      id: "environment-1",
      status: "ok",
      command: "get_pane_layout",
      args: { environmentId: "environment-1" },
      generation: "a".repeat(32),
      revision: "b".repeat(32),
      snapshot: null,
    };
    expect(isScopedResourceSnapshotBatch({ entries: [entry] })).toBe(true);
    expect(
      isScopedResourceSnapshotBatch({
        entries: [{ ...entry, command: "delete_environment" }],
      }),
    ).toBe(false);
  });
});

describe("RESOURCE_CHANGED_EVENT", () => {
  test("is a stable non-empty event name", () => {
    // Backend emit and client listen are wired by this literal in separate
    // packages, so a rename has to be deliberate.
    expect(RESOURCE_CHANGED_EVENT).toBe("resource-changed");
  });
});

describe("resource revision manifests", () => {
  test("accepts a reset manifest containing every broad-sync resource", () => {
    expect(
      isResourceRevisionManifest({
        generation: "a".repeat(32),
        reset: true,
        revisions: Object.fromEntries(
          RESOURCE_MANIFEST_KINDS.map((kind) => [kind, "b".repeat(32)]),
        ),
      }),
    ).toBe(true);
  });

  test("accepts an unchanged response without resource revisions", () => {
    expect(
      isResourceRevisionManifest({
        generation: "a".repeat(32),
        reset: false,
        revisions: {},
      }),
    ).toBe(true);
  });

  test("rejects unknown resources and malformed opaque revisions", () => {
    expect(
      isResourceRevisionManifest({
        generation: "a".repeat(32),
        reset: false,
        revisions: { secrets: "b".repeat(32) },
      }),
    ).toBe(false);
    expect(
      isResourceRevisionManifest({
        generation: "a".repeat(32),
        reset: false,
        revisions: { project: "not-a-revision" },
      }),
    ).toBe(false);
  });

  test("rejects malformed generations", () => {
    for (const generation of [
      undefined,
      null,
      42,
      {},
      [],
      "",
      "a".repeat(31),
      "a".repeat(33),
      "A".repeat(32),
      "g".repeat(32),
    ]) {
      expect(
        isResourceRevisionManifest({
          generation,
          reset: false,
          revisions: {},
        }),
      ).toBe(false);
    }
  });

  test("rejects a missing or non-boolean reset marker", () => {
    for (const reset of [undefined, null, 0, 1, "false", {}, []]) {
      expect(
        isResourceRevisionManifest({
          generation: "a".repeat(32),
          ...(reset === undefined ? {} : { reset }),
          revisions: {},
        }),
      ).toBe(false);
    }
  });

  test("rejects non-object revision maps", () => {
    for (const revisions of [undefined, null, "", 42, true, []]) {
      expect(
        isResourceRevisionManifest({
          generation: "a".repeat(32),
          reset: false,
          revisions,
        }),
      ).toBe(false);
    }
  });

  test("rejects malformed revision values regardless of resource", () => {
    for (const revision of [
      undefined,
      null,
      42,
      {},
      [],
      "",
      "b".repeat(31),
      "b".repeat(33),
      "B".repeat(32),
      "z".repeat(32),
    ]) {
      expect(
        isResourceRevisionManifest({
          generation: "a".repeat(32),
          reset: false,
          revisions: { project: revision },
        }),
      ).toBe(false);
    }
  });
});
