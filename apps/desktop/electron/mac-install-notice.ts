import { spawn as spawnChild } from "node:child_process";

/**
 * The message shown on screen while macOS installs an update.
 *
 * ShipIt refuses to replace an app that is running, so the app itself cannot
 * show it. A shell outside the bundle does, with the system's `osascript`, and
 * closes the message once the installer is done. It holds nothing up and needs
 * no answer: with nobody at the computer it goes away by itself.
 *
 * With `reopen`, someone tried to open the app during the install: the shell
 * opens it for them when the installer is done, whatever the outcome, so the
 * app can report a failure. If that brief launch made ShipIt cancel (it checks
 * for a running app just before it replaces it), the shell starts ShipIt once
 * more; its staged copy is still there.
 */

/** Seconds without an installer before it counts as gone: launchd restarts a failed one after 2 s. */
const SETTLE_SECONDS = 6;

// Arguments: label, log, app, executable, reopen (0 or 1), limit in seconds,
// slot file, title, message, settle seconds, seconds to wait for a begin.
//
// The slot file holds the PID of the newest message. An older one sees that and
// leaves, so opening the app repeatedly never stacks messages. Nobody removes
// the file: that could take it from a newer message, which has promised to open
// the app. For the same reason a message without a slot, because the file could
// not be written or is gone, carries on. Nothing else here needs a temporary
// file either, which is why no here-string appears.
export const MAC_INSTALL_NOTICE_SCRIPT = `
label=$1 log=$2 app=$3 executable=$4 reopen=$5 limit=$6 slot=$7 title=$8 message=$9 settle=\${10} begin=\${11}
user=$(id -u) owned=1
{ echo "$$" >"$slot"; } 2>/dev/null || owned=0
osascript -e 'on run argv' -e 'activate' -e 'display dialog (item 2 of argv) with title (item 1 of argv) buttons {"OK"} default button 1 with icon note giving up after (item 3 of argv as integer)' -e 'end run' "$title" "$message" "$limit" >/dev/null 2>&1 &
dialog=$!
showing() { [ -n "$(jobs -r)" ]; }
hide() { if showing; then kill "$dialog" 2>/dev/null; fi; }
newest() {
  local pid=""
  [ "$owned" = 1 ] && read -r pid 2>/dev/null <"$slot"
  [ -z "$pid" ] || [ "$pid" = "$$" ]
}
# One look at the processes for both questions; the matching starts none itself.
# Another user of this Mac can have the same app open, or be installing it. A
# stopped installer counts as gone, as it does for a launch.
look() {
  installing=0 running=0
  local owner state command
  while read -r owner state command; do
    [ "$owner" = "$user" ] || continue
    case "$command" in
      /*"/ShipIt $label "*) case "$state" in [TZ]*) ;; *) installing=1 ;; esac ;;
      "$executable" | "$executable "*) running=1 ;;
    esac
  done < <(ps -axww -o uid=,stat=,command=)
}
# The last line that says how far the newest install is.
outcome() {
  local line last=""
  while IFS= read -r line; do
    case "$line" in
      *" Detected this as an install request"* | *" Beginning installation"* | *" Resuming installation attempt"* | *" Installation completed successfully"* | *" Installation error:"* | *" Installation cancelled:"*) last=$line ;;
    esac
  done < <(tail -n 60 "$log" 2>/dev/null)
  printf '%s' "$last"
}
gone=0 retried=0 closed=0 opened=0
# Seconds awake, in all and with an installer that has not begun. A pass takes
# about a second; a much longer one means the Mac slept or its clock was set.
waited=0 pending=0 step=0 before=$(date +%s)
while [ "$waited" -lt "$limit" ]; do
  newest || { hide; exit 0; }
  if [ "$reopen" = 0 ] && ! showing; then break; fi
  look
  # The app is up again for good, so there is nothing left to wait for. A launch
  # that finds the installer busy leaves within a second or two.
  if [ "$running" = 0 ]; then closed=1 opened=0; elif [ "$closed" = 1 ]; then opened=$((opened + 1)); fi
  [ "$opened" -ge 5 ] && break
  if [ "$installing" = 1 ]; then
    gone=0
    case "$(outcome)" in
      *" Detected this as an install request"*) pending=$((pending + step)) ;;
      *) pending=0 ;;
    esac
    [ "$pending" -ge "$begin" ] && break
  else
    gone=$((gone + 1))
    case "$(outcome)" in
      *"completed successfully"*) break ;;
      *"cancelled:"*)
        if [ "$reopen" = 1 ] && [ "$retried" = 0 ] && [ "$running" = 0 ]; then
          retried=1 gone=0
          launchctl kickstart "gui/$(id -u)/$label" >/dev/null 2>&1
        fi ;;
    esac
    [ "$gone" -ge "$settle" ] && break
  fi
  sleep 1
  now=$(date +%s)
  step=$((now - before))
  before=$now
  if [ "$step" -lt 0 ] || [ "$step" -gt 60 ]; then step=1; fi
  waited=$((waited + step))
done
hide
newest || exit 0
[ "$reopen" = 1 ] || exit 0
look
[ "$running" = 1 ] || open "$app"
`;

export type MacInstallNotice = {
  /** ShipIt's launchd label, `<bundle identifier>.ShipIt`. */
  label: string;
  logPath: string;
  appPath: string;
  executablePath: string;
  slotPath: string;
  title: string;
  message: string;
  /** Open the app once the installer is done. */
  reopen: boolean;
  /** When to stop waiting for an installer that never finishes. */
  limitMs: number;
  /** When to stop waiting for an installer that has not begun. */
  beginLimitMs: number;
};

type Spawn = (
  command: string,
  args: string[],
  options: { detached: true; stdio: "ignore"; env: NodeJS.ProcessEnv; cwd: string },
) => { unref(): void; once(event: "error", listener: (error: Error) => void): unknown };

export function showMacInstallNotice(
  notice: MacInstallNotice,
  onError: (error: Error) => void,
  spawn: Spawn = (command, args, options) => spawnChild(command, args, options),
  env: NodeJS.ProcessEnv = process.env,
): void {
  const child = spawn(
    "/bin/bash",
    [
      "-c",
      MAC_INSTALL_NOTICE_SCRIPT,
      "orkestrator-install-notice",
      notice.label,
      notice.logPath,
      notice.appPath,
      notice.executablePath,
      notice.reopen ? "1" : "0",
      String(Math.ceil(notice.limitMs / 1000)),
      notice.slotPath,
      notice.title,
      notice.message,
      String(SETTLE_SECONDS),
      String(Math.ceil(notice.beginLimitMs / 1000)),
    ],
    {
      // Its own session: launchd ends what is left of an app's process group.
      detached: true,
      stdio: "ignore",
      // System tools only, and none of the app's own environment.
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        ...(env.HOME ? { HOME: env.HOME } : {}),
        ...(env.TMPDIR ? { TMPDIR: env.TMPDIR } : {}),
        ...(env.LANG ? { LANG: env.LANG } : {}),
      },
      cwd: "/",
    },
  );
  child.once("error", onError);
  child.unref();
}
