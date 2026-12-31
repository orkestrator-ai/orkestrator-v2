/**
 * How often a fake script looks for its file before it gives up. Each look is
 * followed by a sleep of at least 10 ms, so this is at least three minutes: the
 * longest budget of a test that uses one. A slow host makes it longer, never
 * shorter, so the limit cannot end a fake whose test is still running.
 */
const DEFAULT_LOOKS = 18_000;

/**
 * Shell lines that hold a fake executable until its test writes `file`, given
 * as a double-quoted shell word such as `"$AUTH.release"`.
 *
 * A test that fails or is killed never writes the file, and the fake may by
 * then have no parent left to stop it: the backend starts its commands in
 * process groups of their own. So the wait also ends, with status 1, once the
 * script itself has been deleted with its temporary folder, or after `looks`
 * looks for when nothing removes the folder.
 *
 * Use it only in a script file started by its absolute path: `$0` has to name
 * that file. It holds no single quote, so a `trap '…'` can contain it.
 */
export function waitForFileScript(file: string, looks = DEFAULT_LOOKS): string {
  return `looks=0
while [ ! -f ${file} ]; do
  if [ ! -f "$0" ] || [ "$looks" -ge ${looks} ]; then exit 1; fi
  looks=$((looks + 1))
  sleep 0.01
done`;
}
