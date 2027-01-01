# Debugging crashes, killed processes and blank windows (Linux)

How to find out why part of the desktop app stopped: the window went white,
the "backend stopped" dialog appeared, the app vanished, or Omarchy reported a
crash. Written after the 2026-10-26 incidents (see the end), on an Omarchy /
Arch host running the AppImage build. Most steps apply to any Linux host.

## 1. First look: what died, and how

| Symptom | Process that died | Where it is recorded |
| --- | --- | --- |
| "Orkestrator AI backend stopped … signal SIGKILL" | Local backend (`resources/bin/bun … backend/main.js`) | App log: `[desktop] backend.exited error.message="Backend service exited (code …, signal …)"`; the essential log keeps `exitCause` (`killed`, `crashed`, `terminated`, `exit-code`), `ranForMs`, `oomKills` and `crashReport`, which a self-improvement digest summarizes |
| Local backend could not start | Local backend launcher | The essential event `backend.start-failed` keeps OS error fields such as `error.code=ENOENT` when the runtime executable is missing. |
| Window white, backend still reachable from another machine | Main window renderer (`orkestrator-v2 --type=renderer`) | App log: `[DesktopStartup] renderer-gone reason=…`, then `Render frame was disposed before WebFrameMain could be accessed` repeated |
| App gone, core dump `SIGTRAP` at startup | A relaunched main process | `coredumpctl`; core memory contains `Invalid file descriptor to ICU data` |
| Core dump `SIGBUS`, `--type=utility` network service, on quit | Chromium child outliving the main process | `coredumpctl`; journal shows `tmp-.mount_orkest….mount: Deactivated` the same second |
| `core.<pid>` (about 1 GB) in a checkout, SIGTRAP, `electron --ozone-platform=headless` | A headless `dev:test` profile's Electron main process | The profile's `logs/electron.log`: `FATAL` line just before `exited with signal SIGTRAP`; see section 5 |
| Core dump of `~/.cache/ms-playwright/…/chrome` | A test's Playwright browser, not the app | `coredumpctl`; its command line has `--user-data-dir=/tmp/playwright_chromiumdev_profile-*` |
| Nothing died, but an Electron main process holds a whole processor core for hours after its launcher or terminal went away | The reader of its stdout and stderr | `strace -c -p <PID>` or `/proc/<PID>/io`: thousands of failing writes a second; `ss -xp` shows the sockets on descriptors 1 and 2 without a peer. Each write failed with EPIPE, which became an uncaught exception that was logged to the same stream. Fixed by `apps/desktop/electron/standard-streams.ts`; older builds still do it |
| Everything times out (mail, MCP, controls) but nothing died | Nothing: the backend's or the desktop's event loop was held | App log: `[event-loop] stalled lagMs=N` (`[desktop] main-thread.stalled` for the desktop), or a gap in the log followed by `[Backend] Dropped N log line(s) … the log reader was not draining output` (the desktop stopped reading); `eventLoop` and `consoleOutput` in `/__orkestrator/metrics`. See todo 0741 |

Commands:

```bash
# App log (desktop + its backend's output). One file per UTC day.
less ~/.config/orkestrator-v2/logs/orkestrator-ai-$(date -u +%F).log
grep -nE 'renderer-gone|exited unexpectedly|Received SIG|Quitting; stopping|Shutdown finished|Event stream disconnected' \
  ~/.config/orkestrator-v2/logs/orkestrator-ai-$(date -u +%F).log

# Core dumps today, then details for one PID
coredumpctl list --since today --no-pager
coredumpctl info <PID> --no-pager

# Everything the system saw around a time (UTC on this host)
journalctl --since '2026-10-26 09:24:20' --until '2026-10-26 09:24:45' --no-pager -o short-precise \
  | grep -vE 'UFW BLOCK|avahi|NetworkManager|overlayfs'
```

How to read the result:

- **`signal SIGKILL` / `reason=killed` with no core dump** means something sent
  the process a signal. It did not crash. Electron's `killed` means "sent
  SIGTERM or otherwise killed externally". Go to section 3; only an audit
  trail can name the sender.
- **`exitCause=killed` with `oomKills > 0`** means the backend received
  SIGKILL and its shared Linux cgroup counted at least one OOM victim between
  readiness and exit. The victim can be any process in that cgroup or its
  descendants. Check the kernel journal for the victim PID. The digest shows
  the maximum sampled delta across exits. A zero means a sample was available,
  and the field is omitted when all samples were unavailable.
- **`crashReport=true`** means a Bun crash marker appeared on stderr. The app
  log contains the stderr output just before the exit. The digest counts
  explicit `crashReport.true` and `crashReport.false` observations.
- **`crashed`, `oom`, or a core dump with SIGSEGV/SIGABRT** is a real crash.
  Use the `diagnose-crash` skill (`coredumpctl`, gdb).
- **No OOM:** check `journalctl -k | grep -i oom` and the app scope's
  `memory.events` (`oom_kill 0`) before blaming memory:

  ```bash
  P=$(pgrep -of 'orkestrator-v2$' || pgrep -of orkestrator-v2)
  cat /sys/fs/cgroup$(cut -d: -f3 /proc/$P/cgroup)/memory.events
  ```

  A process-group or cgroup kill takes Electron down too. If Electron
  survived, the signal was aimed at one PID.

In desktop-managed mode, builds with the 2026-10-26 fixes also log `[desktop] quit.stopping-backend`,
`[backend] shutdown.signal-received signal=SIGTERM` and
`[backend] shutdown.finished code=0` on a normal quit (older builds wrote
`[Backend] Received SIGTERM; shutting down`). If those lines
are missing before an exit, the app did not quit by itself. In service mode a normal desktop quit only disconnects the client, so these shutdown lines are absent.

## 2. Who else was running

Agents run inside the app, as descendants of its backend, and their tests and
scripts share the host. Check what they ran just before the failure.

```bash
# Claude Code sessions: tool calls in a time window (paths start with '-', so prefix ./)
cd ~/.claude/projects
for f in $(ls -t ./*/*.jsonl | head -40); do
  out=$(jq -r 'select(.timestamp >= "2026-10-26T09:23:30" and .timestamp <= "2026-10-26T09:24:42")
    | select(.type=="assistant") | .timestamp as $t | .message.content[]?
    | select(.type=="tool_use") | "\($t) \(.name): \((.input.command // (.input|tostring)) | .[0:300])"' -- "$f" 2>/dev/null)
  [ -n "$out" ] && { echo "=== $f"; echo "$out"; }
done

# Codex sessions live under ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl

# Long-running test suites and services right now
ps -eo pid,ppid,etime,args --sort=start_time | grep -E 'test-all|mise run test|bun test' | grep -v grep
systemctl --user list-units --all 'orkestrator-backend*' --no-pager
```

A `bun` whose parent is `systemd --user` (check with `ps -o pid,args -p
<ppid>`) is a real systemd user service. `orkestrator service install` creates those. A
qualification run that is killed before its cleanup leaves the unit running.

## 3. Catching the sender of a signal (needs root)

A process cannot see who SIGKILLed it. The kernel audit system can. It records
the sender (`comm`, `exe`, `pid`, `ppid`) and the target (`opid`, `ocomm`) of
every matching `kill`.

Check `sudo auditctl -l` first. If an identical rule already exists,
leave it in place and omit that rule from both the setup and cleanup below.
Save this as a file and run it with `sudo bash`. Pasting the loop into some
terminals leaves `$sig` empty, and auditctl then gets `-F a1=` and refuses
the rule.

```bash
#!/usr/bin/env bash
# ork-audit-on.sh: record every SIGKILL and SIGTERM sent by UID 1000
set -euo pipefail
systemctl start auditd
for sig in 9 15; do
  # kill / tkill / pidfd_send_signal carry the signal in argument 1; tgkill in argument 2
  auditctl -a always,exit -F arch=b64 -S kill -S tkill -S pidfd_send_signal -F a1=$sig -F uid=1000 -k ork-kill
  auditctl -a always,exit -F arch=b64 -S tgkill -F a2=$sig -F uid=1000 -k ork-kill
done
auditctl -l
```

```bash
sudo bash ork-audit-on.sh
```

Leave it running. Test suites send many legitimate signals, so expect noise.
When something dies, export the records:

```bash
sudo ausearch -k ork-kill -i --start today > ~/ork-kill-audit.txt
sudo chown "$USER" ~/ork-kill-audit.txt
```

Summarise them, one line per signal:

```bash
python3 -I - ~/ork-kill-audit.txt <<'EOF'
import re, sys
for ev in open(sys.argv[1]).read().split('----'):
    if 'OBJ_PID' not in ev: continue
    time = re.search(r'audit\(\S+ (\S+):', ev).group(1)
    title = re.search(r'proctitle=(.*)', ev).group(1)[:110]
    call = re.search(r'type=SYSCALL.*', ev).group(0)
    field = lambda k: (re.search(rf' {k}=(\S+)', call) or [None, None])[1]
    signal = field('a2') if field('syscall') == 'tgkill' else field('a1')
    for pid, comm in re.findall(r'OBJ_PID.*?opid=(\d+).*?ocomm=(\S+)', ev):
        print(time, signal, f"sender={field('pid')} (ppid {field('ppid')}) {field('comm')}",
              "->", pid, comm, "|", title)
EOF
```

Then find the line whose target is the process that died: `ocomm=orkestrator-v2`
for a renderer, `ocomm=bun` for the backend (match the PID from the app log or
`ps`). Follow the sender's `ppid` chain with `ps -o pid,ppid,args -p …`. If
the sender has already exited, use the `proctitle` and the transcripts from
section 2. A negative `a0` (for example `0xffe673bb`) means the call targeted a
whole process group, `-a0`.

Save the corresponding cleanup as `ork-audit-off.sh` and run it with
`sudo bash ork-audit-off.sh`. It removes the four rules added above. Leave the
audit service and any existing audit policy in place. Use `sudo auditctl -l`
before setup and after cleanup to verify that the original rules remain.

```bash
#!/usr/bin/env bash
# ork-audit-off.sh
set -uo pipefail
status=0
for sig in 9 15; do
  auditctl -d always,exit -F arch=b64 -S kill -S tkill -S pidfd_send_signal -F a1=$sig -F uid=1000 -k ork-kill || status=1
  auditctl -d always,exit -F arch=b64 -S tgkill -F a2=$sig -F uid=1000 -k ork-kill || status=1
done
exit "$status"
```

`killsnoop` from `bpfcc-tools` shows the same information live, and also needs
root.

## 4. AppImage-specific failures

The AppImage runs from a temporary FUSE mount, `/tmp/.mount_orkest<random>`,
which its runtime removes the moment the main process exits.

- **SIGTRAP right after a restart**, with `Invalid file descriptor to ICU
  data` in the core: the new process was started from the old mount path and
  the mount disappeared under it. Restarts must start the `.appimage` file
  (`$APPIMAGE`), never `process.execPath`. `apps/desktop/electron/relaunch.ts`
  does this for every in-app restart. The waiter starts from the home
  directory, so removing the original launch worktree cannot break restart.
  In a systemd scope or service (including Omarchy/UWSM launches), it is registered
  synchronously as a separate transient user service before quitting; a
  detached child alone still belongs to the old cgroup and can be killed
  when that scope stops. If service registration fails, the log reports the
  fallback to a detached waiter.
- **SIGBUS in a `--type=utility` network-service process on quit**: Chromium's
  child outlived the main process and the mount went away. It is noisy but
  harmless, and the app cannot hold the mount open after it exits.
- **Stale paths in the environment**: `LD_LIBRARY_PATH` holding several
  `/tmp/.mount_*` entries means the process inherited them from an earlier
  instance (the updater launches the new image from the old process).

## 5. Headless dev-profile Electron SIGTRAP

A headless `dev:test` profile runs Electron on Chromium's headless Ozone
platform with `--disable-gpu`. Two ways it died with SIGTRAP were found on
2026-11-10 (to-dos 7552 and 7554). A `LOG(FATAL)` or failed `CHECK` in an
official Chromium build is `int3; ud2`, which the kernel reports as SIGTRAP,
and its message reaches stderr (the profile's `electron.log`) but is not kept
in the core, so `strings` finds no `Check failed`.

| `electron.log` before the exit | Stack | Cause | Status |
| --- | --- | --- | --- |
| `FATAL:content/browser/gpu/gpu_data_manager_impl_private.cc:389] GPU process isn't usable. Goodbye.` after three `GPU process launch failed: error_code=1002` | `IntentionallyCrashBrowserForUnusableGpuProcess` ← `FallBackToNextGpuMode` ← `GpuProcessHost::RecordProcessCrash` ← `GpuProcessHost::OnProcessLaunchFailed` | The stop sent SIGTERM to Electron's whole process group. The GPU process and its zygote died under a browser that was still running; every relaunch failed for want of the zygote, and with the GPU off there was no mode left to fall back to | Fixed: SIGTERM goes to Electron's top process only (`signalsProcessGroup` in `apps/desktop/scripts/dev/lifecycle.ts`). The Electron specs' cleanup had the same race and crashed packaged-security runs on 2026-11-15 while the suite still passed; `stopProcessGroup` (`e2e/process-cleanup.ts`) and `closeElectron`'s fallback (`e2e/agent-testing/design-electron-cleanup.ts`) now also signal the leader first and the group only after it has exited (or SIGKILL it) |
| None (the message box never drew) | `electron::ShowMessageBox` (`message_box_gtk.cc:248`) ← `electron_api_dialog.cc` ← JavaScript `dialog.showMessageBox` | A native dialog with no display: here the launcher was SIGKILLed, the main process's stdio broke, and its uncaught-exception dialog opened | Fixed: `createNativeDialogs` cancels dialogs when the `ozone-platform` switch is `headless` |

Both now leave no core in the checkout anyway: an agent-test profile's
Electron on Linux runs with a core limit of 0 unless it was started with
`ORKESTRATOR_AGENT_TEST_CORE_DUMPS=1` (see
[agent-testing.md](../development/agent-testing.md#stopping-a-profile-and-core-dumps)).

To symbolise an Electron core, keep it outside the worktree and use the
release's own debug symbols:

```bash
E=node_modules/.bun/electron@<version>/node_modules/electron/dist/electron
readelf -n "$E" | grep 'Build ID'           # must match electron.debug's
mkdir -p ~/.cache/electron-symbols && cd ~/.cache/electron-symbols
curl -fLO https://github.com/electron/electron/releases/download/v<version>/electron-v<version>-linux-x64-debug.zip
unzip -o electron-v<version>-linux-x64-debug.zip debug/electron.debug   # ~560 MB of 1.1 GB
# The load base is the start of the first mapping of $E whose offset is 0x0.
gdb -batch -ex "file $E" -ex "core-file core.<pid>" -ex "info proc mappings"
gdb -batch -ex "file $E" -ex "core-file core.<pid>" \
  -ex "symbol-file -o <base> debug/electron.debug" -ex "thread 1" -ex "bt 30"
```

To reproduce the first row on purpose, SIGTERM only the profile's
`--type=gpu-process` and `--type=zygote --no-zygote-sandbox` processes (they
are in the group of the profile's tracked `pids.electron`); the browser dies
within a second.

## 6. The 2026-10-26 incidents

| Time (UTC) | What happened | Cause | Status |
| --- | --- | --- | --- |
| 00:58:57 | Local backend SIGKILLed | Unknown sender. Two full `mise run test` suites and a qualification service install were running inside the app. | Audit trail (section 3) set up to catch the next one |
| 00:58:57 → 09:05:37 | App frozen for 8 hours | `dialog.showErrorBox` blocks Electron's main process on Linux until answered | Replaced with a non-blocking dialog that offers Restart |
| 09:05:47 | SIGTRAP after Restart | `app.relaunch()` restarted the vanished mount path | `relaunch.ts` restarts from `$APPIMAGE` |
| 09:07 | Control MCP failed: port 34122 in use | A qualification service (`orkestrator-backend-<hash>.service`) left running for 8 hours held it | `agent-test` backends, and every backend whose data directory is not the default, now use an ephemeral control MCP port; a taken fixed port is retried ([control-mcp.md](../architecture/control-mcp.md); to-do 0244, retired 2026-11-10) |
| 09:11:12 | SIGBUS on quit | Network-service child outlived the main process | Documented; harmless |
| 09:24:40 | Main window white | Renderer `reason=killed`, sender unknown, again during a test suite | Window now reloads itself (`renderer-recovery.ts`, at most 3 times a minute) |
| 09:25:52 | Playwright Chromium SIGSEGV | A test's headless browser (null-pointer read in Chromium) | Unrelated to the white window |

Leaked `docker events` OOM followers from killed backends were also found in
old `app-orkestrator-v2-*.scope` cgroups. Followers are now bound to their
backend (`spawnParentBoundCommand` in `apps/backend/src/core/shell.ts`): a
wrapper shell ends the command when the backend's end of its stdin closes or
when it is signalled.

Until 2026-12-31 that wrapper sent one SIGTERM and exited. A follower stopped
within milliseconds of starting could lose the signal and run on with parent
PID 1 and no wrapper, mostly after backend test runs on macOS
([flake case 4471](../tests/flaky-tests/environments-and-containers/4471-spawn-parent-bound-wrapper-termination-timeout.md)).
The wrapper now repeats the signal until the command is gone and uses SIGKILL
after about two seconds. It checks the start time of the process before each
signal, so a later process that got the same PID is left alone.

The follower's own process starts the stdin watcher before it becomes the
follower, so a wrapper killed with SIGKILL at any moment, also while it starts,
leaves nothing behind. The watcher ignores SIGTERM, SIGINT and SIGHUP. A
follower can still be left in two cases:

- Its stdin watcher was killed with SIGKILL, and then the wrapper was killed
  with SIGKILL too, or the backend ended without stopping the follower. In the
  second case the wrapper is left as well.
- It outlived about five SIGKILLs sent over half a second, as a process stuck
  in the kernel does.

To list the ones left by older builds on Linux:

```bash
for s in /sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/app.slice/app-orkestrator*.scope; do
  echo "== $s"; xargs -r ps -o pid,etime,args -p < "$s/cgroup.procs"
done
```

Kill a leftover `docker events --filter event=oom` only if its scope's
`orkestrator-v2` main process is gone. On macOS, a leftover is a
`docker events` process whose parent PID is 1; one that belongs to a running
backend has the `orkestrator-follower` shell as its parent. (A second
`orkestrator-follower` shell, a child of the `docker` process, is the stdin
watcher.) Stop a leftover by
its PID, never by name: a running app follows events with the same command.

## 7. A native dialog during a quit (macOS SIGSEGV)

Unlike the rest of this page, this was found on macOS: on Mac B's real display
on 2026-11-15 (to-do 6303, retired that day). A main-process exception raised
during `will-quit`, after every window had closed, opened the uncaught-exception
dialog on a newly created host window (`native-dialogs.ts` gives every macOS
dialog a parent). In 2 of 5 runs Electron 45.2.3 then died with SIGSEGV
(`EXC_BAD_ACCESS`, `KERN_INVALID_ADDRESS`) before the essential log recorded
`essential.stopped`; in the other 3 the host window failed to load
(`ERR_FAILED` on its `data:` page) and the dialog was refused as `open-failed`.
A hidden window created at the same point on its own did not crash (3 of 3),
and an exception raised at `before-quit`, while the window still existed,
showed its sheet on that window and the quit finished with code 0.

What it looks like:

| Where | What is there |
| --- | --- |
| Electron's launcher output | `Electron exited with signal SIGSEGV`, then the wrapper exits with code 1 |
| Essential log | `desktop` `uncaught-exception` and `backend` `shutdown.finished`, but no `logging` `essential.stopped` |
| `~/Library/Logs/DiagnosticReports/Electron-*.ips` | Faulting thread `CrBrowserMain`: a nested AppKit event loop entered from JavaScript, then `-[NSWindow _setOcclusionStateIsVisible:]` posting a notification whose observer calls into Node frames that are being torn down. Electron's framework has no public symbols, so the Node frame names are only the nearest exports |

Fixed: once `before-quit` has fired, `createNativeDialogs` cancels any dialog
that would need a new host window (macOS) or a windowless box (elsewhere),
logging `desktop.dialog` `quitting-cancelled` with its source and response; a
dialog with an open window still opens on it. A host window that was still
being created when the quit began counts as new: the dialogs waiting on it are
cancelled once it settles and it is closed, and the desktop's host factory
refuses to create one once the quit has begun. Electron lists the host from the
moment it is constructed, so it is registered as a host then, before it loads:
a still-loading host handed back as the focused or current window, or by a
caller, goes through the same cancellation instead of counting as an open
window. The uncaught exception itself is
still logged first. `apps/desktop/tests/native-dialogs.test.ts` and the final
close of `e2e/agent-testing/renderer-log-boundary-electron.spec.ts` pin it.

## 8. `logging:writer-died:desktop` with no crash

Self-improvement raises `logging:writer-died:desktop` when the essential log
holds a desktop `essential.started` with no `essential.stopped` since the
previous one. The essential log has no messages or stacks, so the signal says
only that the marker is missing. Found on 2026-11-22 (one occurrence on
Linux host C, x64, 12 cores, 2026-11-15T21:13:03Z; that machine's files could
not be read), the known ways to get it without a crash:

| Cause | What the log shows | Status |
| --- | --- | --- |
| An AppImage update used to start the new version as soon as the old one released the single-instance lock, while the old one was still quitting | `started`, `started`, then the old process's `stopped` after the second start | Fixed: the updater applies the image, then schedules a restart after orderly exit only when the stop marker has been confirmed. An unconfirmed stop leaves the installed image for manual launch |
| "Close application" on the missing-CLI dialog, which called `app.exit(0)` and skipped `will-quit` (and with it the backend's drain) | The backend's last lines, no `quit.stopping-backend`, no `stopped` | Fixed: exit code 0 is an ordinary `app.quit()` (`exitApplication`) |
| Logout, reboot or shutdown on Omarchy. Omarchy sets `DefaultTimeoutStopSec=5s`, so `user@1000.service` gets 5 s (`systemctl show user@1000.service -p TimeoutStopUSec`, seen on Linux host B, x64, 16 cores) | In the affected desktop run, look for `quit.signal-received` and then `essential.stopped`. `quitAlreadyRequested` says whether a quit request had already reached Electron. Inspect the records for that run up to the next desktop `essential.started`. | SIGTERM and SIGHUP cap the backend drain at 3 s after receipt, or earlier when the existing allowance runs out. The log holds release by 4.5 s. An ordinary quit keeps its existing backend and log timeouts. The 2026-11-15 incident is unconfirmed. Select its journal by UTC time or exact boot ID ([to-do 8315](../todo/cross-cutting/8315-desktop-killed-during-system-shutdown.md), task 2). |

A real native crash leaves a core (`coredumpctl list`); a kill leaves none.

## 9. The 2026-11-15 incidents (Linux host C)

Found from the self-improvement digest's `backend:crashed` signal (two runs
without a clean-exit marker) on app 2.38.2-beta.

| Time (UTC) | What happened | Cause | Status |
| --- | --- | --- | --- |
| About 16:23 | The app log stops at 16:16:50 after a 38.5-hour backend run; nothing more until 21:13 | The machine stopped: `journalctl --list-boots` shows the boot ending at 16:23:05 with no shutdown, and `last -x` no `shutdown` record. A power loss, freeze or forced restart, not the app | Backends now record the host's boot time on their `started` health row, so the next start says `previous-run outcome=host-restarted` and self-improvement counts `backend:host-restarted` rather than a crash ([logging.md](../architecture/logging.md#health-summary-and-the-clean-exit-marker)) |
| 21:26:31 | The production backend got `SIGKILL`; the desktop survived and showed its dialog | Unknown sender. A pipeline's validation plan (`test:full`, `test:browser`, `test:agent:electron`, `test:package:security`, `test:agent:browser:isolated`) was running under the backend. No OOM kill. A Playwright Chromium in the app's cgroup aborted one second earlier | Open: [8316](../todo/cross-cutting/8316-production-backend-killed-during-validation.md) |
| 21:26:46 to 21:27:24 | Three packaged `orkestrator-v2` processes from the pipeline's `release/linux-unpacked` dumped core with SIGTRAP | Their launcher (the validation run) died with the backend; see section 5 | A consequence of the kill |

A run whose boot ended this way is easy to tell from the system's own
records:

```bash
journalctl --list-boots --no-pager | tail -3   # LAST ENTRY of the previous boot
last -x reboot shutdown | head -4               # no "shutdown" line before the reboot
journalctl -b -1 -k --no-pager | tail           # the previous boot's last kernel lines
```
