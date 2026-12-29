/** Locks and run states as an earlier validation left them in a workspace. */
import { utimesSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const SECOND = 1_000;
export const lockIn = (artifacts: string) => path.join(artifacts, ".validation-lock");

/** A lock as the run `owner` left it; without an owner when that was never written. */
export async function heldLock(artifacts: string, owner?: string, ageMs = 0) {
  const lock = lockIn(artifacts);
  await mkdir(lock, { recursive: true });
  if (owner !== undefined) await writeFile(path.join(lock, "owner"), owner);
  const at = new Date(Date.now() - ageMs);
  utimesSync(lock, at, at);
}

export async function stateOf(
  artifacts: string,
  runId: string,
  state: { status: string; silentMs: number; pid?: number; running?: boolean },
) {
  await mkdir(path.join(artifacts, runId), { recursive: true });
  await writeFile(
    path.join(artifacts, runId, "state.json"),
    JSON.stringify({
      run: {
        id: runId,
        status: state.status,
        results: state.running ? [{ status: "running", startedAt: new Date().toISOString() }] : [],
      },
      heartbeat: Date.now() - state.silentMs,
      pid: state.pid,
    }),
  );
}
