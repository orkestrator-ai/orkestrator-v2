import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";
import { setDesktopService, standaloneLayout } from "@orkestrator/protocol/node/standalone-service";
import { acquireBackendOwnership } from "./desktop-backend-ownership.js";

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
