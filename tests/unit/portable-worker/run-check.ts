import path from "node:path";

const root = path.resolve(import.meta.dir, "../../..");

/**
 * Starts one part of check.sh under `shell`. It is stopped, with everything it
 * started, once `stop` is aborted or this process or check.sh itself is gone. When
 * it has not ended `grace` milliseconds after `stop`, its process group is killed.
 */
export function startCheck(
  part: string,
  [shell, ...options]: readonly string[],
  stop: AbortSignal,
  grace = 25_000,
) {
  const child = Bun.spawn(
    [shell!, ...options, "tests/unit/portable-worker/check.sh", part, shell!, "owned"],
    {
      cwd: root,
      env: { PATH: process.env.PATH ?? "" },
      // CI has no terminal. One that this test happens to be started from
      // would give dash the job control that it does not have there. It also
      // puts check.sh out of reach of a signal to the test runner's group.
      detached: true,
      // The end of this pipe is what stops check.sh. The system closes it also
      // when this process is killed.
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const end = () => void child.stdin.end();
  let lastResort: ReturnType<typeof setTimeout> | undefined;
  const stopIt = () => {
    end();
    // The group is this child's own, as it is detached, and the child has not
    // ended yet, so the number still names it.
    lastResort = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    }, grace);
  };
  if (stop.aborted) stopIt();
  else stop.addEventListener("abort", stopIt, { once: true });
  // Something that check.sh started can outlive it when it is killed itself.
  void child.exited.then(() => {
    clearTimeout(lastResort);
    stop.removeEventListener("abort", stopIt);
    end();
  });
  return child;
}

// As a program: the owner that the tests kill.
if (import.meta.main) {
  const [part, ...shell] = process.argv.slice(2);
  const child = startCheck(part!, shell, new AbortController().signal);
  for await (const chunk of child.stdout) process.stdout.write(chunk);
}
