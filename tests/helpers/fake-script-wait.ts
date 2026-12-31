/**
 * How often a fake script looks for its file before it gives up. Each look is
 * followed by a sleep of at least 10 ms, so this is at least three minutes: the
 * longest budget of a test that uses one. A slow host makes it longer, never
 * shorter, so the limit cannot end a fake whose test is still running.
 */
const DEFAULT_LOOKS = 18_000;
/** The same three minutes for a fake written in JavaScript, which reads a clock. */
const DEFAULT_LIMIT_MS = 180_000;

/**
 * `text` as one shell word that the shell takes literally, for a path that the
 * test knows. `JSON.stringify` does not do: between double quotes the shell
 * still expands a `$` or a backtick in the path.
 */
export function shellWord(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * Shell lines that hold a fake executable until its test writes `file`, given
 * as a shell word: `shellWord(release)`, or `"$AUTH.release"` for a variable of
 * the script.
 *
 * A test that fails or is killed never writes the file, and the fake may by
 * then have no parent left to stop it: the backend starts its commands in
 * process groups of their own. So the wait also ends, with status 1, once the
 * script itself has been deleted with its temporary folder, or after `looks`
 * looks for when nothing removes the folder.
 *
 * Use it only in a script file started by its absolute path: `$0` has to name
 * that file. It adds no single quote, so a `trap '…'` can contain it when
 * `file` is double-quoted. For a fake that is to run until it is killed, name a
 * file that nothing writes.
 */
export function waitForFileScript(file: string, looks = DEFAULT_LOOKS): string {
  return `looks=0
while [ ! -f ${file} ]; do
  if [ ! -f "$0" ] || [ "$looks" -ge ${looks} ]; then exit 1; fi
  looks=$((looks + 1))
  sleep 0.01
done`;
}

/**
 * The same wait on one line, for a command passed to `sh -c`, where `$0` names
 * no file: it ends once `folder` is gone instead. Both are shell words. For the
 * working directory give `"$PWD"`: `.` still exists in a deleted one.
 */
export function waitForFileCommand(file: string, folder: string, looks = DEFAULT_LOOKS): string {
  return (
    `looks=0; while [ ! -f ${file} ]; do ` +
    `if [ ! -d ${folder} ] || [ "$looks" -ge ${looks} ]; then exit 1; fi; ` +
    "looks=$((looks + 1)); sleep 0.01; done"
  );
}

/**
 * The same wait for a fake that Bun runs, as a statement for its top level.
 * `file` is a JavaScript expression for an absolute path, such as
 * `JSON.stringify(release)` gives. It ends the process with status 1 once the
 * folder of the file is gone, or after `limitMs`.
 */
export function waitForFileSource(file: string, limitMs = DEFAULT_LIMIT_MS): string {
  return `{
  const { existsSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const awaitedFile = ${file};
  const giveUpAt = performance.now() + ${limitMs};
  while (!existsSync(awaitedFile)) {
    if (!existsSync(dirname(awaitedFile)) || performance.now() >= giveUpAt) process.exit(1);
    await Bun.sleep(1);
  }
}`;
}
