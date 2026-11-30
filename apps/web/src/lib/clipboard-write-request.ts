// The plain and rich clipboard writers share the latest request in this window.
// A rejected rich write may retry with plain text only while it is still current.
let latestWrite: symbol | undefined;

export function beginClipboardWrite(): () => boolean {
  const request = Symbol();
  latestWrite = request;
  return () => latestWrite === request;
}
