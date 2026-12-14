import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";
import { setDesktopService, standaloneLayout } from "@orkestrator/protocol/node/standalone-service";
import { BACKEND_INSTANCE_DESCRIPTOR_TYPE } from "@orkestrator/protocol/backend-instance";
import { acquireBackendOwnership, verifiedLiveInstance } from "./desktop-backend-ownership.js";
import { instanceDescriptorPath } from "./instance-descriptor.js";

test("all launchers contend for the desktop drain lock and only the service can take an enrolled directory", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "backend-owner-"));
  const lock = createProcessOwnerLock(path.join(dir, "desktop-backend"), "owner");
  try {
    const release = lock()!;
    try {
      for (const owner of ["desktop", "foreground", "service"] as const) {
        await expect(acquireBackendOwnership(dir, owner, 0)).rejects.toThrow("still owns");
      }
    } finally {
      release();
    }
    await mkdir(standaloneLayout(dir).root);
    await setDesktopService(dir, true);
    await expect(acquireBackendOwnership(dir, "desktop", 0)).rejects.toThrow("service-managed");
    await expect(acquireBackendOwnership(dir, "foreground", 0)).rejects.toThrow("service-managed");
    // A fresh process must release on exit, even before publishing a descriptor.
    const module = path.join(import.meta.dir, "desktop-backend-ownership.ts");
    const start = async (owner: string) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { acquireBackendOwnership } from ${JSON.stringify(module)};await acquireBackendOwnership(process.argv[1],${JSON.stringify(owner)},0)`,
          dir,
        ],
        { stdout: "ignore", stderr: "inherit" },
      );
      expect(await child.exited).toBe(0);
    };
    await start("service");
    await setDesktopService(dir, false);
    await start("desktop");
    lock()!();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stale descriptor naming a reused or unconfirmed pid does not block startup, a verified live one does", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "backend-owner-stale-"));
  // A live process that is not the backend the descriptor was written for.
  const unrelated = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    await writeFile(
      instanceDescriptorPath(dir),
      JSON.stringify({
        version: 1,
        type: BACKEND_INSTANCE_DESCRIPTOR_TYPE,
        installationId: "installation",
        generation: "generation",
        owner: "service",
        pid: unrelated.pid,
        startedAt: new Date(Date.now() - 86_400_000).toISOString(),
        processIdentity: "00000000-0000-0000-0000-000000000000:1",
        url: "http://127.0.0.1:1",
        appVersion: "2.41.3-beta",
        publicApiSchemaVersion: 1,
        authFile: path.join(dir, "auth.json"),
        dataDir: dir,
      }),
    );
    // A process whose identity still matches is a live owner and keeps the
    // directory; the refusal releases the lock again.
    await expect(acquireBackendOwnership(dir, "desktop", 0, async () => null)).rejects.toThrow(
      "Another backend owns",
    );
    // The real identity check sees that the reused pid is a different process.
    expect(await verifiedLiveInstance(dir)).toBeNull();
    // Evidence that cannot be read is not proof of a live owner either.
    expect(
      await verifiedLiveInstance(
        dir,
        async () => "cannot be confirmed: its Linux process identity could not be read",
      ),
    ).toBeNull();
    // A fresh backend process starts over the stale descriptor.
    const start = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { acquireBackendOwnership } from ${JSON.stringify(path.join(import.meta.dir, "desktop-backend-ownership.ts"))};await acquireBackendOwnership(process.argv[1],"desktop",0)`,
        dir,
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    expect(await start.exited).toBe(0);
  } finally {
    unrelated.kill();
    await unrelated.exited;
    await rm(dir, { recursive: true, force: true });
  }
});
