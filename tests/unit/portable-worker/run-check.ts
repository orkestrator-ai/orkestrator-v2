import path from "node:path";

const root = path.resolve(import.meta.dir, "../../..");

/**
 * Starts one part of check.sh under `shell`. It is stopped, with everything it
 * started, once `stop` is aborted or this process or check.sh itself is gone.
 */
export function startCheck(
  part: string,
  [shell, ...options]: readonly string[],
  stop: AbortSignal,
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
  if (stop.aborted) end();
  else stop.addEventListener("abort", end, { once: true });
  // Something that check.sh started can outlive it when it is killed itself.
  void child.exited.then(() => {
    stop.removeEventListener("abort", end);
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
