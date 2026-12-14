import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StorageService } from "./service.js";
import { STORAGE_DATABASE_FILE } from "./database.js";
import {
  readStoredValue,
  seedStore,
  storageFilesContain,
  storageDatabase,
} from "./test-support.js";

async function withStorage<T>(
  run: (storage: StorageService, dataDir: string) => Promise<T>,
): Promise<T> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-drafts-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addProject({
    id: "p1",
    name: "Draft project",
    gitUrl: "https://example.com/drafts.git",
    localPath: null,
    order: 0,
    addedAt: new Date(0).toISOString(),
  });
  await storage.addEnvironment({
    id: "e1",
    projectId: "p1",
    name: "drafts",
    branch: "drafts",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "full",
    order: 0,
    environmentType: "local",
  });
  try {
    return await run(storage, dataDir);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("StorageService drafts", () => {
  test("round-trips revisioned compose drafts", async () => {
    await withStorage(async (storage) => {
      const first = await storage.saveComposeDraft(
        "claude:e1:tab",
        "environment",
        "e1",
        { text: "keep me", attachments: [] },
        0,
      );
      expect(first.revision).toBe(1);
      expect(await storage.getComposeDraft(first.draftKey)).toMatchObject({
        ownerType: "environment",
        ownerId: "e1",
        value: { text: "keep me", attachments: [] },
      });
      await expect(
        storage.saveComposeDraft(first.draftKey, "environment", "e1", { text: "stale" }, 0),
      ).rejects.toThrow("revision conflict");
      const second = await storage.saveComposeDraft(
        first.draftKey,
        "environment",
        "e1",
        { text: "current" },
        first.revision,
      );
      expect(second.revision).toBe(2);
    });
  });

  test("a compose draft save reads and writes only its own row", async () => {
    await withStorage(async (storage, dataDir) => {
      const draft = (draftKey: string, text: string) => ({
        draftKey,
        ownerType: "environment",
        ownerId: "e1",
        value: { text },
        updatedAt: new Date(0).toISOString(),
        revision: 3,
      });
      seedStore(dataDir, "compose-drafts.json", {
        mine: draft("mine", "before"),
        other: draft("other", "untouched"),
        // A record this build cannot read stays exactly as stored.
        opaque: { from: "a newer build" },
      });
      const database = storageDatabase(storage);
      const rows = database.rows("compose-drafts");
      const other = rows.entry("other");
      const opaque = rows.entry("opaque");
      const revision = database.storeRevision("compose-drafts")!;
      const wholeReads = spyOn(database, "readStore");
      const wholeWrites = spyOn(database, "writeStoreInTransaction");
      try {
        const saved = await storage.saveComposeDraft(
          "mine",
          "environment",
          "e1",
          { text: "after" },
          3,
        );
        expect(saved).toMatchObject({ revision: 4, value: { text: "after" } });
        await expect(
          storage.saveComposeDraft("mine", "environment", "e1", { text: "stale" }, 3),
        ).rejects.toThrow("Compose draft revision conflict");
        await expect(
          storage.saveComposeDraft("mine", "project", "p1", { text: "stolen" }),
        ).rejects.toThrow("Compose draft belongs to another owner");
        // The owner checks read other stores; the drafts store is never whole.
        const drafts = (calls: unknown[][]) =>
          calls.filter(([store]) => store === "compose-drafts");
        expect(drafts(wholeReads.mock.calls)).toEqual([]);
        expect(drafts(wholeWrites.mock.calls)).toEqual([]);
      } finally {
        wholeReads.mockRestore();
        wholeWrites.mockRestore();
      }
      // One committed write; the refused saves wrote nothing.
      expect(database.storeRevision("compose-drafts")).toBe(revision + 1);
      expect(rows.entry("other")).toEqual(other);
      expect(rows.entry("opaque")).toEqual(opaque);
      expect(await storage.getComposeDraft("mine")).toMatchObject({ revision: 4 });

      await storage.deleteComposeDraft("mine", 4);
      // The content is gone; a tombstone keeps only the key's revision.
      expect(JSON.parse(rows.entry("mine")!.value ?? "null")).toEqual({
        draftKey: "mine",
        ownerType: "environment",
        ownerId: "e1",
        deleted: true,
        updatedAt: expect.any(String),
        revision: 5,
      });
      expect(await storage.getComposeDraft("mine")).toBeNull();
      expect(rows.entry("other")).toEqual(other);
      expect(rows.entry("opaque")).toEqual(opaque);
    });
  });

  test("a recreated compose draft never reuses a deleted draft's revision", async () => {
    await withStorage(async (storage) => {
      const first = await storage.saveComposeDraft("k", "environment", "e1", { text: "A" }, 0);
      expect(first.revision).toBe(1);
      // Another client deletes A; a stale client still holds revision 1.
      await storage.deleteComposeDraft("k", 1);
      expect(await storage.getComposeDraft("k")).toBeNull();
      // A stale client cannot write over the deleted draft as if it were current.
      await expect(
        storage.saveComposeDraft("k", "environment", "e1", { text: "stale" }, 1),
      ).rejects.toThrow("revision conflict");
      const second = await storage.saveComposeDraft("k", "environment", "e1", { text: "B" }, 0);
      expect(second.revision).toBe(3);
      await expect(
        storage.saveComposeDraft("k", "environment", "e1", { text: "stale" }, 1),
      ).rejects.toThrow("revision conflict");
      await expect(storage.deleteComposeDraft("k", 1)).rejects.toThrow("revision conflict");
      expect(await storage.getComposeDraft("k")).toMatchObject({
        revision: 3,
        value: { text: "B" },
      });
      // Deleting again keeps the tombstone; the owner sweep removes it.
      await storage.deleteComposeDraft("k", 3);
      await storage.deleteComposeDraft("k");
      expect(
        (await storage.saveComposeDraft("k", "environment", "e1", { text: "C" }, 0)).revision,
      ).toBe(5);
      await storage.deleteComposeDraft("k");
      await storage.deleteComposeDraftsByEnvironment("e1");
      expect(storageDatabase(storage).rows("compose-drafts").has("k")).toBe(false);
    });
  });

  test("an owner's draft sweep removes only that owner's drafts and writes nothing otherwise", async () => {
    await withStorage(async (storage, dataDir) => {
      const draft = (draftKey: string, ownerType: string, ownerId: string) => ({
        draftKey,
        ownerType,
        ownerId,
        value: { text: draftKey },
        updatedAt: new Date(0).toISOString(),
        revision: 1,
      });
      seedStore(dataDir, "compose-drafts.json", {
        a: draft("a", "environment", "e1"),
        b: draft("b", "environment", "e1"),
        c: draft("c", "project", "p1"),
        opaque: { from: "a newer build" },
      });
      const database = storageDatabase(storage);
      const revision = database.storeRevision("compose-drafts")!;
      await storage.deleteComposeDraftsByEnvironment("e-without-drafts");
      expect(database.storeRevision("compose-drafts")).toBe(revision);

      await storage.deleteComposeDraftsByEnvironment("e1");
      expect(
        Object.keys(readStoredValue<Record<string, unknown>>(dataDir, "compose-drafts.json")!),
      ).toEqual(["c", "opaque"]);
      await storage.deleteComposeDraftsByProject("p1");
      expect(readStoredValue(dataDir, "compose-drafts.json")).toEqual({
        opaque: { from: "a newer build" },
      });
    });
  });

  test("keeps an attachment-only image draft across a backend restart", async () => {
    await withStorage(async (storage, dataDir) => {
      const value = {
        text: "",
        mentions: [],
        attachments: [{ id: "shot", type: "image", path: "/workspace/shot.png", name: "shot.png" }],
      };
      const saved = await storage.saveComposeDraft("grok:e1:tab", "environment", "e1", value, 0);

      const restarted = new StorageService(dataDir);
      await restarted.init();
      expect(await restarted.getComposeDraft(saved.draftKey)).toMatchObject({
        ownerType: "environment",
        ownerId: "e1",
        value,
        revision: saved.revision,
      });
    });
  });

  test("round-trips and removes file drafts", async () => {
    await withStorage(async (storage) => {
      const saved = await storage.saveFileDraft(
        "file:e1:README",
        "e1",
        "README.md",
        "edited",
        "original",
        0,
      );
      expect(saved).toMatchObject({
        content: "edited",
        originalContent: "original",
        revision: 1,
      });
      const updated = await storage.saveFileDraft(
        saved.draftKey,
        "e1",
        "README.md",
        "edited again",
        "original",
        saved.revision,
      );
      expect(updated.revision).toBe(2);
      await storage.deleteFileDraft(saved.draftKey, updated.revision);
      expect(await storage.getFileDraft(saved.draftKey)).toBeNull();
    });
  });

  test("stores project-scoped UI drafts without pretending they are environments", async () => {
    await withStorage(async (storage) => {
      const saved = await storage.saveComposeDraft(
        "github-comment:p1:issue-1",
        "project",
        "p1",
        "unsent comment",
      );
      expect(saved).toMatchObject({
        ownerType: "project",
        ownerId: "p1",
        value: "unsent comment",
      });
      expect(await storage.listComposeDrafts("project", "p1")).toHaveLength(1);
      await storage.deleteComposeDraftsByProject("p1");
      expect(await storage.getComposeDraft(saved.draftKey)).toBeNull();
    });
  });

  test("deletion cleanup removes both draft classes", async () => {
    await withStorage(async (storage) => {
      await storage.saveComposeDraft("terminal:e1:tab", "environment", "e1", { text: "draft" });
      await storage.saveFileDraft("file:e1:a", "e1", "a.ts", "draft", "disk");
      await storage.deleteComposeDraftsByEnvironment("e1");
      await storage.deleteFileDraftsByEnvironment("e1");
      expect(await storage.listComposeDrafts("environment", "e1")).toEqual([]);
      expect(await storage.getFileDraft("file:e1:a")).toBeNull();
    });
  });

  test("rejects drafts for a deleting environment", async () => {
    await withStorage(async (storage) => {
      await storage.updateEnvironment("e1", {
        deletionRequestedAt: new Date().toISOString(),
      });
      await expect(
        storage.saveComposeDraft("terminal:e1:tab", "environment", "e1", { text: "late" }),
      ).rejects.toThrow("being deleted");
      await expect(
        storage.saveFileDraft("file:e1:a", "e1", "a.ts", "late", "disk"),
      ).rejects.toThrow("being deleted");
    });
  });

  test("validates draft keys, owners, paths, revisions, and JSON values", async () => {
    await withStorage(async (storage) => {
      await expect(storage.saveComposeDraft("", "environment", "e1", "value")).rejects.toThrow(
        "key must not be blank",
      );
      await expect(
        storage.saveComposeDraft("key", "invalid" as "environment", "e1", "value"),
      ).rejects.toThrow("owner type is invalid");
      await expect(storage.saveComposeDraft("key", "environment", "", "value")).rejects.toThrow(
        "owner ID must not be blank",
      );
      await expect(
        storage.saveComposeDraft("key", "environment", "e1", "value", -1),
      ).rejects.toThrow("expected revision");
      await expect(storage.saveComposeDraft("key", "environment", "e1", 1n)).rejects.toThrow(
        "JSON serializable",
      );
      await expect(
        storage.saveComposeDraft("key", "environment", "missing", "value"),
      ).rejects.toThrow("environment not found");
      await expect(storage.saveComposeDraft("key", "project", "missing", "value")).rejects.toThrow(
        "project not found",
      );
      await expect(storage.getComposeDraft("")).rejects.toThrow("key must not be blank");
      await expect(storage.deleteComposeDraft("")).rejects.toThrow("key must not be blank");
      await expect(storage.listComposeDrafts("invalid" as "environment", "e1")).rejects.toThrow(
        "owner type is invalid",
      );
      await expect(storage.listComposeDrafts("environment", "")).rejects.toThrow(
        "owner ID must not be blank",
      );
      await expect(storage.deleteComposeDraftsByEnvironment("")).rejects.toThrow(
        "environment ID must not be blank",
      );
      await expect(storage.deleteComposeDraftsByProject("")).rejects.toThrow(
        "project ID must not be blank",
      );

      await expect(storage.saveFileDraft("", "e1", "a.ts", "draft", "disk")).rejects.toThrow(
        "key must not be blank",
      );
      await expect(storage.saveFileDraft("file", "", "a.ts", "draft", "disk")).rejects.toThrow(
        "environment ID must not be blank",
      );
      await expect(storage.saveFileDraft("file", "e1", "", "draft", "disk")).rejects.toThrow(
        "path must not be blank",
      );
      await expect(
        storage.saveFileDraft("file", "missing", "a.ts", "draft", "disk"),
      ).rejects.toThrow("environment not found");
      await expect(
        storage.saveFileDraft("file", "e1", "a.ts", "draft", "disk", -1),
      ).rejects.toThrow("expected revision");
      await expect(storage.getFileDraft("")).rejects.toThrow("key must not be blank");
      await expect(storage.deleteFileDraft("")).rejects.toThrow("key must not be blank");
      await expect(storage.deleteComposeDraft("key", -1)).rejects.toThrow("expected revision");
      await expect(storage.deleteFileDraft("file", -1)).rejects.toThrow("expected revision");
      await expect(storage.deleteFileDraftsByEnvironment("")).rejects.toThrow(
        "environment ID must not be blank",
      );
    });
  });

  test("prevents a draft key from changing ownership", async () => {
    await withStorage(async (storage) => {
      await storage.saveComposeDraft("shared", "environment", "e1", "first");
      await expect(storage.saveComposeDraft("shared", "project", "p1", "second")).rejects.toThrow(
        "belongs to another owner",
      );

      await storage.saveFileDraft("file:shared", "e1", "a.ts", "first", "disk");
      await expect(
        storage.saveFileDraft("file:shared", "e1", "b.ts", "second", "disk"),
      ).rejects.toThrow("belongs to another file");
    });
  });

  test("rejects drafts above the sensitive-storage size limit", async () => {
    await withStorage(async (storage) => {
      const oversized = "x".repeat(32 * 1024 * 1024 + 1);
      await expect(
        storage.saveComposeDraft("large", "environment", "e1", oversized),
      ).rejects.toThrow("32 MB limit");
      await expect(
        storage.saveFileDraft("large", "e1", "large.txt", oversized, ""),
      ).rejects.toThrow("32 MB limit");
    });
  });

  test("filters malformed and mismatched stored draft records", async () => {
    await withStorage(async (storage, dataDir) => {
      seedStore(dataDir, "compose-drafts.json", {
        valid: {
          draftKey: "valid",
          ownerType: "environment",
          ownerId: "e1",
          value: "keep",
          updatedAt: new Date(0).toISOString(),
          revision: 1,
        },
        mismatch: {
          draftKey: "different",
          ownerType: "environment",
          ownerId: "e1",
          value: "drop",
          updatedAt: new Date(0).toISOString(),
          revision: 1,
        },
        malformed: { draftKey: "malformed" },
      });
      seedStore(dataDir, "file-drafts.json", {
        valid: {
          draftKey: "valid",
          environmentId: "e1",
          filePath: "a.ts",
          content: "draft",
          originalContent: "disk",
          updatedAt: new Date(0).toISOString(),
          revision: 1,
        },
        mismatch: {
          draftKey: "different",
          environmentId: "e1",
          filePath: "b.ts",
          content: "drop",
          originalContent: "disk",
          updatedAt: new Date(0).toISOString(),
          revision: 1,
        },
        malformed: { draftKey: "malformed" },
      });

      expect(
        (await storage.listComposeDrafts("environment", "e1")).map((draft) => draft.draftKey),
      ).toEqual(["valid"]);
      expect(await storage.getComposeDraft("mismatch")).toBeNull();
      expect(await storage.getFileDraft("valid")).toMatchObject({ content: "draft" });
      expect(await storage.getFileDraft("mismatch")).toBeNull();
    });
  });

  test("explicit deletion removes schema-invalid keyed primary records", async () => {
    await withStorage(async (storage, dataDir) => {
      seedStore(dataDir, "compose-drafts.json", {
        malformed: {
          draftKey: "malformed",
          value: "compose malformed secret",
        },
      });
      seedStore(dataDir, "file-drafts.json", {
        malformed: {
          draftKey: "malformed",
          content: "file malformed secret",
        },
      });
      expect(storageFilesContain(dataDir, "malformed secret")).toBe(true);

      await storage.deleteComposeDraft("malformed");
      await storage.deleteFileDraft("malformed");

      expect(readStoredValue(dataDir, "compose-drafts.json")).toEqual({});
      expect(readStoredValue(dataDir, "file-drafts.json")).toEqual({});
      expect(storageFilesContain(dataDir, "malformed secret")).toBe(false);
    });
  });

  test("serializes concurrent draft saves across service instances", async () => {
    await withStorage(async (storage, dataDir) => {
      const other = new StorageService(dataDir);
      await other.init();

      await Promise.all([
        storage.saveComposeDraft("compose:a", "environment", "e1", "a"),
        other.saveComposeDraft("compose:b", "environment", "e1", "b"),
        storage.saveFileDraft("file:a", "e1", "a.ts", "a", "disk"),
        other.saveFileDraft("file:b", "e1", "b.ts", "b", "disk"),
      ]);

      expect(
        new Set(
          (await storage.listComposeDrafts("environment", "e1")).map((draft) => draft.draftKey),
        ),
      ).toEqual(new Set(["compose:a", "compose:b"]));
      expect(await storage.getFileDraft("file:a")).not.toBeNull();
      expect(await storage.getFileDraft("file:b")).not.toBeNull();
    });
  });

  test("rejects stale same-key saves and deletes across service instances", async () => {
    await withStorage(async (storage, dataDir) => {
      const other = new StorageService(dataDir);
      await other.init();

      const compose = await storage.saveComposeDraft(
        "compose:shared",
        "environment",
        "e1",
        "initial",
        0,
      );
      const file = await storage.saveFileDraft(
        "file:shared-cas",
        "e1",
        "shared.ts",
        "initial",
        "disk",
        0,
      );
      const [otherCompose, otherFile] = await Promise.all([
        other.getComposeDraft(compose.draftKey),
        other.getFileDraft(file.draftKey),
      ]);

      const currentCompose = await storage.saveComposeDraft(
        compose.draftKey,
        "environment",
        "e1",
        "current",
        compose.revision,
      );
      const currentFile = await storage.saveFileDraft(
        file.draftKey,
        "e1",
        "shared.ts",
        "current",
        "disk",
        file.revision,
      );

      await expect(
        other.saveComposeDraft(
          compose.draftKey,
          "environment",
          "e1",
          "stale",
          otherCompose!.revision,
        ),
      ).rejects.toThrow("revision conflict");
      await expect(
        other.deleteComposeDraft(compose.draftKey, otherCompose!.revision),
      ).rejects.toThrow("revision conflict");
      await expect(
        other.saveFileDraft(file.draftKey, "e1", "shared.ts", "stale", "disk", otherFile!.revision),
      ).rejects.toThrow("revision conflict");
      await expect(other.deleteFileDraft(file.draftKey, otherFile!.revision)).rejects.toThrow(
        "revision conflict",
      );

      expect(await storage.getComposeDraft(compose.draftKey)).toMatchObject({
        value: "current",
        revision: currentCompose.revision,
      });
      expect(await storage.getFileDraft(file.draftKey)).toMatchObject({
        content: "current",
        revision: currentFile.revision,
      });
    });
  });

  test("bulk draft cleanup scrubs superseded copies and preserves restrictive permissions", async () => {
    await withStorage(async (storage, dataDir) => {
      const composeSecret = "bulk compose secret";
      const fileSecret = "bulk file secret";
      await storage.saveComposeDraft("compose:bulk", "environment", "e1", composeSecret);
      await storage.saveComposeDraft("compose:project", "project", "p1", "project secret");
      await storage.saveFileDraft("file:bulk", "e1", "secret.ts", fileSecret, "disk");
      // Supersede the sensitive snapshots more than once.
      await storage.saveComposeDraft("compose:other", "environment", "e1", "other");
      await storage.saveComposeDraft("compose:third", "environment", "e1", "third");
      await storage.saveFileDraft("file:other", "e1", "other.ts", "other", "disk");
      await storage.saveFileDraft("file:third", "e1", "third.ts", "third", "disk");
      for (const secret of [composeSecret, fileSecret, "project secret"]) {
        expect(storageFilesContain(dataDir, secret)).toBe(true);
      }

      await storage.deleteComposeDraftsByEnvironment("e1");
      await storage.deleteComposeDraftsByProject("p1");
      await storage.deleteFileDraftsByEnvironment("e1");

      for (const secret of [composeSecret, fileSecret, "project secret"]) {
        expect(storageFilesContain(dataDir, secret)).toBe(false);
      }
      for (const suffix of ["", "-wal", "-shm"]) {
        const stat = await fs
          .stat(path.join(dataDir, `${STORAGE_DATABASE_FILE}${suffix}`))
          .catch(() => null);
        if (stat) expect(stat.mode & 0o777).toBe(0o600);
      }
    });
  });

  test("individual deletes scrub superseded copies even when the record is already absent", async () => {
    await withStorage(async (storage, dataDir) => {
      const changes: string[] = [];
      storage.setResourceChangeListener((change) => changes.push(change.resource));
      const composeKey = "compose:secret";
      const fileKey = "file:secret";
      const compose = await storage.saveComposeDraft(composeKey, "environment", "e1", {
        text: "compose secret",
      });
      await storage.saveComposeDraft("compose:other", "environment", "e1", "other");
      const file = await storage.saveFileDraft(fileKey, "e1", "secret.ts", "file secret", "disk");
      await storage.saveFileDraft("file:other", "e1", "other.ts", "other", "disk");

      // The deleting commits land but their scrub does not (a reader kept the
      // WAL alive), so superseded frames still hold the sensitive records.
      const scrub = spyOn(storageDatabase(storage), "scrubDeletedContent").mockImplementation(
        () => {},
      );
      await storage.deleteComposeDraft(composeKey, compose.revision);
      await storage.deleteFileDraft(fileKey, file.revision);
      scrub.mockRestore();
      expect(await storage.getComposeDraft(composeKey)).toBeNull();
      expect(await storage.getFileDraft(fileKey)).toBeNull();
      expect(storageFilesContain(dataDir, "compose secret")).toBe(true);
      expect(storageFilesContain(dataDir, "file secret")).toBe(true);

      changes.length = 0;
      // A real caller still holds the formerly current positive revision when
      // retrying after the primary commit. Absence must be treated as an
      // idempotent delete so the superseded copies can still be scrubbed.
      await storage.deleteComposeDraft(composeKey, compose.revision);
      await storage.deleteFileDraft(fileKey, file.revision);
      expect(changes).toEqual([]);

      expect(storageFilesContain(dataDir, "compose secret")).toBe(false);
      expect(storageFilesContain(dataDir, "file secret")).toBe(false);
      expect(await storage.getComposeDraft("compose:other")).toMatchObject({ value: "other" });
      expect(await storage.getFileDraft("file:other")).toMatchObject({ content: "other" });
    });
  });

  test("reads one environment's drafts by owner and lists owners without decoding drafts", async () => {
    await withStorage(async (storage) => {
      await storage.addEnvironment({
        id: "e2",
        projectId: "p1",
        name: "other",
        branch: "other",
        containerId: null,
        status: "running",
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
        createdAt: new Date(0).toISOString(),
        networkAccessMode: "full",
        order: 1,
        environmentType: "local",
      });
      await storage.saveComposeDraft("claude:e1:a", "environment", "e1", { text: "one" });
      await storage.saveComposeDraft("claude:e2:b", "environment", "e2", { text: "two" });
      await storage.saveComposeDraft("project:p1", "project", "p1", { text: "project" });
      const database = storageDatabase(storage);
      // Neither read assembles the whole store.
      const whole = spyOn(database, "readStore");
      try {
        expect(
          (await storage.listComposeDrafts("environment", "e1")).map((d) => d.draftKey),
        ).toEqual(["claude:e1:a"]);
        expect((await storage.composeDraftEnvironmentIds()).sort()).toEqual(["e1", "e2"]);
        expect(whole).not.toHaveBeenCalled();
      } finally {
        whole.mockRestore();
      }
    });
  });

  test("rows without an indexed owner are still listed and are indexed at the next open", async () => {
    await withStorage(async (storage, dataDir) => {
      const draft = {
        draftKey: "claude:e1:legacy",
        ownerType: "environment",
        ownerId: "e1",
        value: { text: "written by an older build" },
        revision: 1,
        updatedAt: new Date(0).toISOString(),
      };
      const database = storageDatabase(storage);
      await storage.saveComposeDraft("claude:e1:a", "environment", "e1", { text: "one" });
      database.transaction(() => {
        database.rows("compose-drafts").put(draft.draftKey, JSON.stringify(draft), { owner: null });
      }, "compose-drafts");
      expect(
        (await storage.listComposeDrafts("environment", "e1")).map((d) => d.draftKey).sort(),
      ).toEqual(["claude:e1:a", "claude:e1:legacy"]);
      expect(await storage.composeDraftEnvironmentIds()).toEqual(["e1"]);
      storage.close();
      const reopened = new StorageService(dataDir);
      await reopened.init();
      try {
        const entry = storageDatabase(reopened).rows("compose-drafts").entry(draft.draftKey);
        expect(entry?.owner).toBe("environment:e1");
      } finally {
        reopened.close();
      }
    });
  });

  test("a save bound to the value it read refuses a recreated draft at the same revision", async () => {
    await withStorage(async (storage) => {
      const read = await storage.saveComposeDraft("claude:e1:x", "environment", "e1", {
        text: "original",
      });
      await storage.deleteComposeDraft("claude:e1:x");
      await storage.saveComposeDraft("claude:e1:x", "environment", "e1", { text: "recreated" });
      await expect(
        storage.saveComposeDraft(
          "claude:e1:x",
          "environment",
          "e1",
          { text: "migrated" },
          read.revision,
          { value: read.value },
        ),
      ).rejects.toThrow("revision conflict");
      expect((await storage.getComposeDraft("claude:e1:x"))?.value).toEqual({ text: "recreated" });
    });
  });
});
