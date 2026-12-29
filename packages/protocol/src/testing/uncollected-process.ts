/**
 * A process that has ended but keeps its id, because its parent goes on without
 * ever asking for it: a zombie. It leads a process group of its own.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LIMIT_MS = 10_000;

/** One process as the system describes it now; undefined when it is not there. */
function look(pid: number): { state: string; name: string } | undefined {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const end = stat.lastIndexOf(")");
      return { state: stat.slice(end + 2, end + 3), name: stat.slice(stat.indexOf("(") + 1, end) };
    } catch {
      return undefined;
    }
  }
  const { status, stdout } = spawnSync("ps", ["-o", "stat=,comm=", "-p", String(pid)], {
    encoding: "utf8",
  });
  const match = /^\s*(\S)\S*\s+(.*\S)\s*$/.exec(stdout ?? "");
  return status === 0 && match ? { state: match[1]!, name: match[2]! } : undefined;
}

async function until(
  pid: number,
  what: string,
  found: (process: { state: string; name: string }) => boolean,
): Promise<void> {
  const deadline = performance.now() + LIMIT_MS;
  while (true) {
    const seen = look(pid);
    if (!seen) throw new Error(`Process ${pid} is not there, so it can never be ${what}`);
    if (found(seen)) return;
    if (performance.now() > deadline)
      throw new Error(`Process ${pid} was not ${what} within ${LIMIT_MS} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Call `stop` when done: it ends the parent, and the system then collects the child. */
export async function startUncollectedProcess(): Promise<{
  pid: number;
  parent: number;
  stop: () => void;
}> {
  // A shell collects its children, `sleep` does not. So the child ends only when
  // told to, once the shell has turned into `sleep`.
  const parent = spawn(
    "bash",
    ["-c", "set -m; exec 3<&0; { read -r _ <&3; } >/dev/null 2>&1 & echo $!; exec sleep 60"],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const stop = () => {
    parent.stdin.destroy();
    parent.kill("SIGKILL");
  };
  try {
    const pid = await new Promise<number>((resolve, reject) => {
      parent.once("error", reject);
      parent.once("exit", () => reject(new Error("The shell ended before it named its child")));
      let output = "";
      parent.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (output.includes("\n")) resolve(Number(output));
      });
    });
    await until(parent.pid!, "sleep", ({ name }) => /(?:^|\/)sleep$/.test(name));
    parent.stdin.write("\n");
    await until(pid, "a process that ended", ({ state }) => state === "Z");
    return { pid, parent: parent.pid!, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
