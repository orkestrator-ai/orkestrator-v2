# Host maintenance from a remote client

Any client of a backend can maintain the computer running that backend:
- the desktop app
- a browser over the gateway
- the iOS shell
- the `orkestrator` CLI

From there it can:
- check for and install an Orkestrator update, now or once the host is idle,
  and cancel it before the restart;
- restart Orkestrator without updating it
  ([below](#restarting-without-an-update));
- choose the host's update channel (Stable, Beta or Unstable);
- repair the pinned agent toolchain;
- switch `gh` to its newest release;
- pull the release container image.

What has been qualified against real releases, and how to run it again, is
in [Qualification](#qualification). Its scripts install real service units:
run them only in a disposable VM, container or user account.

The [portable Docker worker](portable-worker.md) uses the standalone installer layout and requires a compatible release. Its outer image has a separate lifecycle: `ork-worker update` on the Docker host updates the image and activates its bundled backend release through this same layout, following the update channel saved here ([full update](portable-worker.md#full-update)). With its optional update helper on, the updates described here do that too ([below](#portable-workers)).

## Who does what

- **The backend owns the record.** `HostMaintenanceService`
  ([`host-maintenance.ts`](../../apps/backend/src/core/host-maintenance.ts))
  keeps one durable document in the `host-maintenance` store. It holds:
  - the current or last update job
  - the last 50 restart requests, and the keys of older ones
  - a pending check request and the last check
  - the latest dependency task of each kind
  - the pins the next release brings
  - the `gh` channel
  - the update channel

  Every change bumps a revision and emits `host-maintenance-updated` with the
  snapshot. Shared types are in
  [`host-maintenance.ts`](../../packages/protocol/src/host-maintenance.ts).
- **A detailed read adds live readings.** `host.status`, and
  `get_host_maintenance { detail: true }`, add:
  - the restart impact: working and waiting agents, unfinished pipelines,
    terminals and host servers. `containerTerminals` counts the terminals
    whose shell runs in a container (`docker exec`): that shell keeps running
    there, but the backend's attachment ends and the tab opens a new shell
    when the backend is back. The rest are host shells, which end. Backends
    before this field send only `terminals`; clients then show one count
  - each tool's pin, its source (`managed`, `path` or `missing`) and its
    managed version
  - the container image, and the environments still on an older one. A
    usable image built from an older Orkestrator than the backend (its
    manifest's `appVersion`) is reported `olderThanBackend`, with the version
    in `builtForVersion`: capabilities change only with a contract, so an image
    can satisfy every requirement and still carry a setup script from several
    releases back. Settings and the machines list then offer the release image

  Events never carry these readings.
- **The executor applies updates.** It reports progress through
  `HostMaintenanceService.report`, which ignores reports for another job and
  states that cannot follow the current one. There are two executors:

  | Updater | Who it is | How it reports |
  | --- | --- | --- |
  | `desktop` | The Electron main process ([`host-update-executor.ts`](../../apps/desktop/electron/host-update-executor.ts)). Electron starts the backend with `--desktop-updater` when `isAutoUpdateSupported` holds. An app that pacman installed starts it with `--desktop-restarter` instead: the same executor then carries out [restarts](#restarting-without-an-update) only, and for updates the host counts as `none`. | `/__orkestrator/host-updater` (GET the snapshot with the restart impact, POST a report). Only the loopback control listener serves it; the browser listener answers 404. |
  | `standalone` | The backend itself ([`host-standalone-updater.ts`](../../apps/backend/src/host-standalone-updater.ts)). The service launcher passes `--standalone-updater <dataDir>/backend`. | In process: it subscribes to the service. |

  Anything else is `none`. It explains why it cannot update, and gives what
  to do instead.
- **Clients use either of two surfaces:**
  - renderer commands: `get_host_maintenance`, `get_host_restart_impact`,
    `request_host_update_check`, `request_host_update`, `cancel_host_update`,
    `request_host_restart`, `cancel_host_restart`,
    `start_host_toolchain_repair`, `start_host_image_update`,
    `set_host_gh_channel`, `set_host_update_channel`
  - public actions: `host.status`, `host.update.check`, `host.update.apply`,
    `host.update.cancel`, `host.update.channel`, `host.toolchain.repair`, `host.image.update`,
    `host.gh.update`

  `host.update.apply` requires `confirm: true`. The CLI passes it only with
  `--yes`. `host.gh.update` is in the `always`-confirm class. The `host`
  capability must never be granted to a Control MCP credential.

## The update channel

`updateChannel` is `stable`, `beta` or `unstable`
([releasing.md](../development/releasing.md#update-channels) has how releases
map to them). A channel also installs every more stable channel's releases.

- **Default.** On its first start, a host records the channel of the release it
  runs, so a beta install that later updates to a stable release stays on Beta.
- **Switching.** `orkestrator host update channel stable|beta|unstable` uses
  `host.update.channel`; `host status` prints the selected channel.
  `set_host_update_channel` is refused with `busy` while an
  update job is active. It drops the last check and the next release's pins.
  When the host can update, it also files a check request, so the executor
  checks the new channel at once.
- **Desktop.** The executor passes the channel from every snapshot to the
  app's updater before it handles that snapshot's check request. Checks and
  downloads are serialized; a channel switch waits for an old operation, then
  queries the new channel and acknowledges only that result. The GitHub
  provider sorts public releases by version before applying channel filters,
  so publication order cannot hide a newer eligible prerelease.
- **Standalone.** A check reads the npm dist-tags of the channel and every
  more stable one (`latest`, `beta`, `alpha`) and takes the newest. It asks
  the registry's `/-/package/orkestrator/dist-tags` route, which answers with
  the tags alone, rather than the package's whole metadata. Each
  release moves only its own tag, so a stable release newer than the last beta
  still reaches Beta.
- **No downgrades.** Neither executor installs an older version, so moving to
  a more stable channel keeps the running version until that channel
  overtakes it.

## An update

1. A client asks for an update with `drain: now`, or with `when-idle` and a
   `maxWaitSeconds` from 60 to 86,400 (default 3,600). The request is refused:
   - with `busy` while another job is active;
   - with `capability-unavailable`, and a reason, when there is no updater or
     the desktop executor has not reported `ready`.
2. **The executor stages the release:**
   - **Desktop:** `stageForRemote` in
     [`auto-update.ts`](../../apps/desktop/electron/auto-update.ts) reuses a
     downloaded update, or checks and downloads one. It suppresses the
     Restart / Later prompt for that version.
   - **Standalone:**
     1. `installRelease` installs `orkestrator@<version>` into
        `<dataDir>/backend/releases/<version>`. A first install fetches the
        package with the running Bun and scripts off, and keeps only the package.
        It reads the target's `engines.bun` and selects a runtime as described
        under [Standalone service](#standalone-service). That Bun runs
        `bun install --frozen-lockfile` on the `package.json` and `bun.lock`
        the release publishes in `resources/release-runtime/`, so every host
        gets the same dependency versions. Bun checks each tarball's integrity
        hash. A release published without that lockfile (before
        2.36.4-beta, `FIRST_LOCKED_RELEASE`) is refused with an error naming
        the reason, rather than installed with dependencies resolved afresh.
        The second install reuses the first's download cache only when every
        package both installs resolved to the same version has the same
        integrity hash in both lockfiles (`lockfileCacheReusable`), since Bun
        does not re-check a cached tarball; then each tarball is downloaded
        once. Otherwise it starts from a fresh cache of its own.
     2. The selected Bun runs `bin/orkestrator.js --version`, which must print
        the release version.
     3. The same Bun runs the release's `toolchain install` before any downtime.

   The job fails, without restarting, in either of these cases:
   - Nothing newer exists.
   - A required version is not the newest release.
3. **Waiting for idle (`when-idle`).** The job reports `waiting-for-idle` and
   polls the restart impact. It goes on when no agent turn or pipeline is
   running (`isHostIdle`), or when `idleDeadline` passes. Unreadable activity or
   pipeline snapshots keep waiting. Unknown agent activity (including terminal
   agents in inactive environments) keeps the host busy; paused pipelines do not.
4. **The countdown.** The job reports `awaiting-restart` with a `restartAt`
   60 seconds ahead.
   - **Desktop:** a dialog offers Restart Now or Postpone. An unanswered dialog
     restarts. Postpone ends the job as `postponed`, and the update installs at
     the next quit. With no window open, a notification replaces the dialog.
   - **Standalone:** nobody is at the host, so the countdown is the window in
     which a client may still cancel.
5. **Cancel.** `cancelUpdate` is allowed in `requested`, `downloading`,
   `waiting-for-idle` and `awaiting-restart`.
   - Both executors stop at their next step, and an open countdown closes.
   - A download already running finishes. The staged update then installs at
     the next ordinary quit, like any background update.
6. **The restart.** The executor reports `restarting`, and installs only after
   the backend has recorded it.
   - **Desktop:**
     1. It writes `remote-update-relaunch.json` in the data directory.
     2. On Linux it first drains the backend (with forced termination after
        20 s), then releases the single-instance lock. AppImage's updater can
        spawn its replacement before the old process exits.
     3. It calls `quitAndInstall(true, true)`, which relaunches on AppImage too.
     4. `registerBackendShutdown` holds `will-quit` until the backend has
        drained and exited, for at most `BACKEND_EXIT_WAIT_MS` (20 s).
   - **Standalone:** these steps run under the data directory's activation
     lock (`withActivationLock`), which `service install` also takes.
     1. It checks that `service.json` and `current` are still what the job
        started with. A service reinstalled meanwhile (for example with
        `--skip-start`) wins: the job fails and changes nothing.
     2. It writes `restart-requested`, then copies the release's launcher into
        place.
     3. It points `previous` at the old release and atomically replaces
        `service.json` with the runtime the new release runs on and a fresh
        `rollbackTarget`: the old release's version, Bun and effective
        arguments. Every version change refreshes it, also when the Bun is
        reused, so a later rollback never gets a runtime recorded by an older
        install. A portable worker keeps its `service.json`. It then points
        `current` at the new release.
     4. It shuts the backend down.

     An error in steps 2–3 restores the previous `service.json` and
     `previous` link and removes `restart-requested`, so the backend that keeps
     serving and an ordinary reboot both stay on the current release and its
     runtime. A process that dies in between leaves `current` equal to
     `previous`, which the launcher restores (step 4 below).
7. **Settling.** After publishing readiness, the next backend settles the job from evidence, and
   never resumes it. Standalone settlement requires its instance descriptor,
   which is what the launcher observes:

   - The expected new version is running: `succeeded`.
   - Another version is running: `failed`.
   - The launcher rolled this job's target release back after its request: `failed`, with that reason.
   - The same version is running: `failed`.

   Public job and task outcomes are retained by ID until their operation receipts
   durably settle. The latest displayed record can be replaced without losing an
   earlier receipt's evidence; capacity refuses admission rather than evicting it.

   An update installed by an ordinary quit during the countdown also ends
   `succeeded`.

The public operation of `host.update.apply` stays `running`, with the job's
state as its stage, until the reconciler in
[`actions-host.ts`](../../apps/backend/src/core/public-api/actions-host.ts)
finds the job finished. `postponed` and `failed` settle as failed;
`cancelled` settles as cancelled. `orkestrator host update apply --yes
--wait` follows the operation through the restart. It tolerates connection
failures, the shutdown error and a proxy's non-JSON 502 while the backend is
away.

### Relaunch with nobody watching (desktop)

`remote-update-relaunch.json` ([`remote-relaunch.ts`](../../apps/desktop/electron/remote-relaunch.ts))
is valid for 15 minutes. While it is valid:
- **Toolchain setup** retries ten times, 30 s apart, before it shows its
  Retry / Quit dialog.
- **A Local backend that exits** relaunches the app, at most twice, instead of
  showing a blocking error box.

The backend re-enables the managed web client and Tailscale Serve from config
when it starts, so remote access returns with the backend.

### If the app is reopened during a macOS install

On macOS the app does not install the update itself. Once it has quit, macOS's
installer for the app (ShipIt, part of Squirrel.Mac) copies the prepared update
and swaps it in. That takes from seconds to many minutes on a busy computer.

An app opened in that time used to break the install in two ways. The installer
refuses to replace a running app, and the new process's first update check
deletes every prepared copy, including the one being installed. The app
then stayed on its old version without saying why.

**What the user sees now:**

| Moment | Message |
| --- | --- |
| The restart prompt, and the countdown of a remote update | Installing can take several minutes, and the app should not be reopened until it has finished. |
| Quitting with an update prepared, by Restart Now, remotely or normally | The update installs after the app closes and can take several minutes. |
| Opening the app during an install | An install is in progress, and the app opens by itself when it has finished. |
| The first start after a failed install | The version that was not installed and why, with **Try Again** and **Later**. |

- **An app opened during an install closes at once**, before it writes a log,
  takes the single-instance lock or checks for updates
  ([`mac-update-install.ts`](../../apps/desktop/electron/mac-update-install.ts)).
  The prepared copy is not touched.
- **The messages during an install come from a small shell process outside the
  app** ([`mac-install-notice.ts`](../../apps/desktop/electron/mac-install-notice.ts)),
  because the app must not be running. They close by themselves when the
  installer is done, hold nothing up and need no answer. There is only ever one,
  unless the temporary folder cannot be written. They look only at this user's
  processes. Logging out or shutting down shows none.
- **The app opens again after an install someone interrupted**, whether it
  worked or not. If the installer cancelled only because of that short launch,
  it is started once more first. This also covers an installer that noticed the
  launch before the launch noticed it.
- **An app opened right after it quit closes as well**, though the installer has
  not begun: the quit is noted in `mac-update-install.json` in the data
  directory. An installer that has not begun after 5 minutes is taken to be
  stuck, and the app opens and stays.
- **An unfinished install never blocks the app.** It gives way only to an
  installer process that is alive and wrote to its log in the last 30 minutes.
  If the Mac slept meanwhile, the 30 minutes count from when it last woke.
  If the installer crashed, was stopped or hangs for longer, the app starts
  normally. A crash or a stop is reported as a failed install.
- **The message about a failed install comes back at the next start** until it
  is answered or a newer update is prepared, for example when a remote update
  closed it.
- **Restart Now and remote updates are not held back**: the installer has
  already logged the end of the install when it starts the app.

**How to recover:**

1. Leave the app closed until the message closes. To see how far the install
   is, read `~/Library/Caches/com.orkestrator.v2.ShipIt/ShipIt_stderr.log`. It
   ends with `Installation completed successfully` or with the error.
2. After a failure, open the app and choose **Try Again**. **Orkestrator AI →
   Check for Updates…** does the same later.
3. If it fails again, act on the reason given (for example, free disk space), or
   quit the app and install the DMG of the
   [latest release](https://github.com/orkestrator-ai/orkestrator-v2/releases).
   Projects and conversations are kept outside the app.

For support, each failed attempt is one `updater` `install.failed` entry in the
[essential event log](logging.md#the-essential-event-log): the installer's error
domain and code, the reason, and both versions. It holds no paths or error text.
Attempts that a later one made good are logged too, at the next start, though
the user is not asked about them.

## Restarting without an update

Orkestrator on a machine can be restarted from any client, or by asking the
coordinator. Only Orkestrator restarts: never the computer, Docker or a
container. Host terminals end, as after an update. Build pipelines go on
afterwards. Any other agent that was working is marked as
[interrupted](unread-attention.md#planned-stops) and goes on when it gets a
message.

**From Settings.** **Settings → Machines**, a machine's **Settings**, then
**Restart…** ([`MachineRestartSection.tsx`](../../apps/web/src/components/settings/machines/MachineRestartSection.tsx)).
It works for the machine the page is connected to and for every machine that
one controls, also from a phone. The dialog names the running work and offers:

- **Restart**, when no agent or pipeline is working;
- **Restart when idle**, which waits and can be cancelled. It never forces: a
  machine that is not idle within 24 hours is not restarted;
- **Restart now**, which interrupts the work.

The running work includes the bridges and servers the backend runs on the host,
which restart with it. They do not count as work to wait for. When an answer is
lost, pressing the same button again repeats the same request. Pressing the
other one first takes back a restart that still waits.

The section then says when the machine is back, since when it runs and on which
version. After 10 minutes without an answer it says that the machine did not
come back, and how to restart it by hand.

**Through the coordinator.** It calls `restart_nodes`, only in a turn the user
started. See
[Restarting Orkestrator on a machine](coordinator.md#restarting-orkestrator-on-a-machine).

**The commands.** `request_host_restart { requestId, drain?, maxWaitSeconds? }`
and `cancel_host_restart { jobId }` have the same access as
`request_host_update` (admin). Types and the executor's loop (`runHostRestart`)
are in [`host-restart.ts`](../../packages/protocol/src/host-restart.ts).

- **A record of its own.** `snapshot.restart` holds whether the host can
  restart, why not, how to do it by hand (`byHand`), when the backend started
  and the newest request. It is apart from the update job, so a client that
  knows only updates never shows a restart as one.
- **Never twice.** The same `requestId` answers with the request it made, also
  after the restart. The last 50 are kept with their outcome. Of older ones only
  the `requestId` is kept, and one sent again is refused. The last 1,000 of those
  are kept, and every one of the last 30 days: when there are more, a new
  restart is refused until the oldest has passed that age.
- **One at a time.** A restart is refused with `busy` while an update or another
  restart is active, and an update while a restart is.
- **The sequence.** With `when-idle` the job waits until `isHostIdle`, and fails
  when that is not seen before its deadline. Five
  seconds later, in which it can still be cancelled, it is recorded as
  `restarting` and the process ends. A process still there after three minutes
  marks the job `failed`. The desktop app keeps a failure that its backend did
  not take and reports it once the backend answers again, because an active job
  refuses every later restart and update.
- **The outcome is checked.** The next backend settles the job when it is
  ready, as `succeeded` with its own start time and version. Callers compare
  the start time with the one before. When it started more than ten minutes
  after the restart began (`HOST_RESTART_RETURN_MS`, when callers have given
  up), the `note` says how late it was and that someone may have started it.

**How each kind of host restarts:**

| Host | What happens | By hand |
| --- | --- | --- |
| Desktop app (macOS, or a Linux AppImage) | The app quits in the normal way and opens again by itself, also with nobody there (the [relaunch marker](#relaunch-with-nobody-watching-desktop) applies). An update that was already downloaded is installed by this quit, as by every quit; the job's `note` then names the version before and after. | Quit the app and open it again |
| Service (`orkestrator service install`) | The backend marks the restart as planned (`restart-requested`) and shuts down; its launcher starts the same release. It counts as no failed start, so nothing is rolled back. | `systemctl --user restart` or `launchctl kickstart -k`, with the unit's name |
| Portable worker | The same, inside its container. The container and the `ork-worker` command stay as they are. | `ork-worker stop`, then `ork-worker` |
| Desktop app from a pacman package | The same as the other desktop apps, without an update: installing one stays with pacman. When pacman replaced the app while it was running, the new version starts and the job's `note` names both. | Quit the app and open it again |
| Desktop app run from a checkout or an unpacked folder, or with updates switched off (`ORKESTRATOR_DISABLE_AUTO_UPDATE`) outside a pacman package | It is refused and keeps running; the answer says why. | Quit the app and open it again |
| Backend started by hand | Nothing would start it again, so it is refused and keeps running; the answer says why. | Stop the process and start it with the same command |

**The pacman package.** Restarting needs no administrator rights, so it does not
depend on self-updating. The app knows that pacman installed it from the
`package-type` file electron-builder puts in the package
([`pacman-install.ts`](../../apps/desktop/electron/pacman-install.ts)), also when
another AppImage's `APPIMAGE` is in its environment. It starts again through the
AppImage's waiter ([`relaunch.ts`](../../apps/desktop/electron/relaunch.ts)) with
its own program's path, taken when it started. Before it closes it checks that
it can come back ([`remote-restart.ts`](../../apps/desktop/electron/remote-restart.ts)).
The job fails with the reason, the app stays open and the restart can be asked
for again when:

- pacman's lock, `/var/lib/pacman/db.lck`, exists. An interrupted pacman leaves
  it behind, so the reason names the file to remove.
- the app's program is gone.
- the app runs in a systemd unit and `systemd-run` does not take the waiter. One
  started inside the unit could end with the app.

pacman can still begin while the app closes. The waiter therefore looks again
once the app has gone, and waits up to five minutes while the lock exists or the
program is missing. It starts the app once, as soon as both are right. After
five minutes it starts the app even under the lock, which may be a leftover one,
so an app that pacman is still replacing at that moment may fail to start. If
the program is still missing then, nothing starts: the machine stays away until
someone installs the package and opens the app. The unattended recovery after a
restart waits in the same way. A restart chosen in the app itself does not, and
neither does the AppImage.

**Limits.** A browser signed in to the restarted machine itself has to sign in
again, because [a backend restart ends browser
sessions](remote-gateway.md#security-notes). One that reaches it through
another machine does not. A machine on a version before this has no `snapshot.restart`.
Settings and the coordinator then say that it cannot be asked and that an update
restarts it too. A machine that is not connected cannot be asked either.

## Standalone service

`orkestrator service install [--desktop] [--release V] [--yes] [-- <serve args>]`
([`service.ts`](../../packages/cli/src/client/commands/service.ts)) sets up
the service:
0. With no serve arguments, an interactive terminal, human output and no
   `--yes`, it asks how clients will connect
   ([`service-setup.ts`](../../packages/cli/src/client/service-setup.ts)):
   - Tailscale Serve (`--tailscale-serve`, optionally `--allowed-origins` for
     orkestrator.dev, and `--tailscale-bin` when the CLI cannot be found)
   - the tailnet address over HTTP (no flags)
   - SSH only (`--loopback-client-port 34125`); the Tailscale choices can add
     it too

   It then prints the equivalent `--yes -- <serve args>` command and asks for
   confirmation. Passing any serve arguments, `--yes` or `--output json`
   skips the questions.

   On Linux, tailscaled lets only root and its operator change Serve, and a
   backend started with `--tailscale-serve` exits when it cannot. So when
   `tailscale debug prefs` names no operator, or another user, the questions
   show `sudo tailscale set --operator=<user>` and offer to run it. A dry run
   and a scripted install only print it. It stays advice: a `tailscaled` running
   as this user needs no operator, so nothing refuses to install.
1. It installs the release.
2. Under the activation lock the self-updater also takes, it copies
   `bin/orkestrator-launcher.js` to `<dataDir>/backend/launcher.js`.
3. It points `current` at the release.
4. It records the Bun running the command, and the serve arguments, in
   `service.json`. It records the release it replaced, including its Bun path,
   Bun version and effective serve arguments, as `rollbackTarget`.
5. It writes and loads the service unit:
   - macOS: a launchd LaunchAgent, `ai.orkestrator.backend[-<hash>]`, with
     `KeepAlive`.
   - Linux: a systemd user unit, `orkestrator-backend[-<hash>].service`, with
     `Restart=always`.

   Logs go to `<dataDir>/backend/logs/service.log`. `--dry-run` shows the
   plan; `--skip-start` writes the unit without loading it.
6. It waits (`--timeout`, default 3m; `0` skips it) for a new backend
   generation of the installed release to publish `backend-instance.json`, then
   prints the browser address and the gateway token. The token appears only in
   human output on this terminal. `--output json` reports `ready`, `browserUrl`
   and `authFile`, never the token, and the backend still logs only the token
   file's path. A backend that is not ready in time does not fail the
   install; the command points at the log instead, and says so when the backend
   is still upgrading its database.

   A release that has clearly failed does fail it, without waiting out the
   timeout. That is when the launcher rolled it back, or when it exited before
   readiness on two boots in a row and no rollback is coming. The error gives the
   release the service is on now and the service log's last lines for the failed
   boot (`readStartupFailure` and `startupLogExcerpt`).

A service for a second data directory on a computer that already runs
Orkestrator gets its own unit, but it still shares the user's HOME. It leaves
the fixed gateway port (34121) and Control MCP port (34122) to the default data
directory's backend and takes free ports unless told otherwise; see
[Default gateway port](remote-gateway.md#default-gateway-port) and the
[Control MCP port rule](control-mcp.md).
Both rules were qualified with two services in a disposable systemd container
on 2026-11-06 (to-dos 0244 and 7370, retired 2026-11-10; the records are in
their Git history).

`--desktop` opts this directory into [service-managed desktop use](remote-gateway.md#desktop-lifetime).
Electron leaves host updates to the launcher in this mode.

`service status` reports:
- the configured desktop mode and active backend owner
- the unit, and whether it is running
- the current and previous releases
- the last ready version
- a database upgrade that is running, with its finished steps
- the failed boots in a row of the current release, until it is ready, with the
  service log's location and whether a database upgrade passed its limit
- the last rollback, with each database it restored or left for manual recovery

`service uninstall [--purge]` removes the unit (and, with `--purge`, the
releases). The layout is in
[`standalone-service.ts`](../../packages/protocol/src/node/standalone-service.ts).

**How self-update selects Bun.** If the recorded `bunVersion` satisfies the
target's `engines.bun`, the service keeps its Bun without downloading one.
Otherwise it reads `resources/release-runtime/bun-pins.json` inside the
integrity-checked npm package, including on a retry with an installed release.
The CLI build takes `version` from `mise.toml` and checks it against the CLI's
`engines.bun` floor. The `sha256` object maps ZIP filenames to hex digests from
Bun's official `SHASUMS256.txt`, checked in under
`tests/fixtures/bun-release/` for that version. The package covers macOS and
Linux on arm64 and x64, including Linux musl and x64 baseline builds for hosts
without confirmed AVX2 support. On Linux the musl choice follows the libc the
running Bun was linked against, read from its ELF program interpreter; an
Alpine marker or the musl and glibc loaders present decide only when that
cannot be read.

The updater fetches only the matching archive from
`https://github.com/oven-sh/bun/releases/download/bun-v<version>/<filename>`.
It verifies the SHA-256 before extracting the executable, checks that
`bun --version` reports the exact pin and installs it at
`<dataDir>/backend/bun/<version>/bun`. The website's `install.sh` puts its Bun
at the same path when the host's own is too old. An executable already published
there that still reports the pin is reused without a download, so a retry after
a cancelled or failed job does not depend on GitHub. Each release install
stages in its own temporary directories, so a cancelled job that is still
unwinding cannot remove a retry's files. A missing or inconsistent pin,
unsupported host, failed download, bad checksum or failed probe stops the job
before the service settings or links change. The running backend keeps serving.
The update leaves the user's PATH, mise and global Bun alone. Keep the original
Bun available because the service manager still uses it to start the launcher.
Portable workers keep the runtime supplied by their image.

The launcher works like this:
1. It reads `service.json` on each boot and uses the selected Bun for both the
   release's `toolchain install` and the backend. A launcher already running
   from before this change may still invoke the install-time Bun. In that case
   the installed entry switches to the selected executable before loading the
   bundle, keeping the process ID the launcher watches.
2. It starts `serve` with `--data-dir` and `--standalone-updater`.
3. A release is ready when `backend-instance.json` names its process and
   version.
4. A newly activated release that has not become ready gets two boots. After
   that, the launcher restores any database the release migrated (see
   [Rollback and the databases](#rollback-and-the-databases)), points `current`
   back at `previous` and records the rollback in `launcher-state.json`. A child
   still alive at its boot deadline is sent SIGTERM, then SIGKILL after a bounded
   grace period, before another boot.
   The deadline is 120 s, not counting time the release spends upgrading its
   databases. That has a limit of its own, 30 minutes for each boot: while
   `<dataDir>/backend/database-upgrade.json` names the backend's process, the
   launcher waits, logs each finished step, and neither stops the release nor
   counts a failed boot. When the upgrade limit passes, the boot has failed like
   any other. The log, `service status` and the failed update job then say that
   the database upgrade did not finish, and name the service log. A service that
   is stopped during an upgrade gets that boot back. The desktop's limits are in
   [storage.md](storage.md#migrations).
   Each failed boot is recorded as `bootFailure`, which readiness clears.
   When `current` and `previous` both name `rollbackTarget`, the launcher
   restores its Bun path and version in `service.json` before starting it.
   This also covers a stop between changing the settings and switching
   `current`. The restored release runs with its prior arguments, so an install
   that added a flag the old release rejects cannot leave it failing on every
   boot. Older rollback records with only arguments keep the service's Bun.
   If `service.json` cannot be rewritten, the launcher logs it and boots the
   restored release with the recorded Bun anyway. The installed entry likewise
   runs as installed when `service.json` is missing or unreadable or names no
   existing absolute Bun.
5. When the backend exits after `restart-requested`, the launcher starts the
   new `current` at once.
6. SIGTERM and SIGINT are passed to the backend, and the launcher exits with
   the backend's status.

### Rollback and the databases

A release refuses a database with a newer schema, so going back to the previous
release also needs the database from before the update. The launcher restores
it; the steps by hand are in [storage.md](storage.md#snapshots).

**What is restored.** `orkestrator.sqlite` and `change-tracking.sqlite`, each on
its own and only when the failed release raised its schema version. A database
whose schema did not change is left untouched, with anything the failed boots
wrote to it. Each is replaced with a copy of the pre-migration snapshot that the
failed release took before migrating (`<dataDir>/backups/`), so it holds what the
previous release had left. A database that did not exist before the update is
set aside, and the previous release creates its own. One that existed before and
is missing by then is put back from the same snapshot. Nothing else in the data
directory is restored: `config.json`, transcript files and
`<dataDir>/change-tracking/` stay as they are.

**What can be lost.** Only what the failed release wrote to a restored database
after migrating it, during boots in which it never became ready. That is kept:
the failed database stays beside the restored one as
`<file>.failed-<time>-<version>`, and the service log
(`<dataDir>/backend/logs/service.log`) and `service status` name the path. The
launcher keeps the newest two for each database, and the backend deletes them
after seven days, as it does snapshots. Both only delete files with a name the
launcher generates. Copy one elsewhere to keep it longer.

**When nothing is restored.** The launcher never replaces a database that may
hold newer work:
- The new release became ready at least once. It is then never rolled back.
- Something else used the database after the update: a backend became ready
  without the launcher seeing it in time, the database files changed between
  boots, or a periodic snapshot was taken.
- Another process changed the database while the rollback was waiting to replace
  it.
- No sound snapshot of the earlier schema was taken during this update, the
  snapshots from before it could not be listed, the database cannot be read, or
  the boots were counted by an older launcher that did not record the schemas.
- An install chose another release while the rollback was waiting. The rollback
  is then dropped, and that release gets the databases as they are.

The launcher then still goes back to the previous release, and says in the log
that manual recovery is or may be needed, why, and where the snapshots are. A
restored release that does not start is retried after 2 s, then after twice as
long each time, up to 5 minutes. The count survives a restart of the launcher.
When a database is missing and has no usable snapshot, the previous release
starts with an empty one, so read the log before using that host.

**How it works.** Before the first boot of a release that has never been ready,
the launcher records each database's schema version and the snapshots present in
`<dataDir>/backend/database-recovery.json`; readiness deletes that file. A new
install records them again as long as nothing has migrated since. Every backend
on a data directory with a service writes
`<dataDir>/backend/backend-served.json` just before it publishes
readiness, because `backend-instance.json` is gone once it stops; the launcher
removes that file when it records the schemas, so finding it later means that a
backend was ready since.

A rollback is written to `database-recovery.json` and synced before anything
changes, every step can be repeated, and no release starts until it is done, so
a crash or power loss resumes it at the next start. The snapshot is checked
(`quick_check` and schema version), copied and synced under a temporary name,
and one rename replaces the database, which is therefore never partly copied.
Before that rename
the launcher takes the failed database out of WAL mode, which SQLite refuses
while any other connection is open, and compares a hash of its content with the
one recorded in the decision. If a backend still has it open, or the disk
is full, the launcher logs that and tries again, waiting longer each time.

**A recovery file that cannot be read stops every start**, because it may hold
an unfinished rollback. The launcher logs that and keeps trying. If the file is
damaged, stop the service, compare the databases with the snapshots in
`<dataDir>/backups/`, then delete `database-recovery.json` and start it again.

**A launcher that is already running keeps its old behaviour.** An update
copies the new `launcher.js` into place but does not replace the running
process. A host gets this rollback, and the longer limit for database upgrades,
only once it runs a release that includes it
**and** its service has been restarted since (`systemctl --user restart
orkestrator-backend`, `launchctl kickstart -k
gui/$(id -u)/ai.orkestrator.backend`, or a reboot; a second data directory's
unit has a suffix, which `service status` shows). Until then a failed update that
migrated the database needs the manual steps.

A backend that `ork-worker update` puts back because the new container failed
before the launcher rolled it back does not get its database restored.

## Dependencies

| Task | What it does | Takes effect |
| --- | --- | --- |
| `toolchain-repair` | Installs missing or corrupt pinned binaries through the shared manager, under its install lock. The backend starts it by itself when an enabled provider has no tool ([below](#when-tools-are-downloaded)). Settings offers it as **Install** on a provider whose tool is missing, and as **Repair agent tools**. A desktop-hosted backend leaves `bin/current` alone; a standalone one moves it. | At once, for what starts afterwards ([below](#when-a-new-set-of-tools-takes-effect)). |
| `image-update` | Pulls `ghcr.io/orkestrator-ai/orkestrator-v2:<backend version>`, requires `compatible`, and tags it as the configured image. Lists environments whose container runs another image. Also started (or joined) automatically by `ensureEnvironmentImage` when a container create finds the default image missing, before it takes an admission slot; a custom `--docker-image` is never pulled. The image panel in Settings → Docker offers the same download. | New environments. Rebuild existing ones from their environment menu. |
| `gh-update` | `latest`: downloads the newest `gh` release, checks it against GitHub's published `gh_<v>_checksums.txt`, probes `--version`, and installs it under `toolchains/gh-latest/<v>`. `pinned`: goes back to the managed pin. Unqualified. | At once (`runtime.gitHubCli`, this backend's `GitHubCliSelection`). Re-applied at startup from the stored channel. |

- **One task of each kind runs at a time.** A second start is refused as
  `busy`, whichever client asks. A task that a restart cuts short is marked
  failed at startup.
- **The next release's pins.** After a check finds a newer release, the backend
  fetches that release's `toolchain-pins.json` asset, which
  [`release-desktop.ts`](../../scripts/release-desktop.ts) uploads with every
  build. It shows the asset as `nextRelease`. Newer agent CLIs arrive with that
  release: they are tied to the SDK pins
  ([upgrade-agents.md](../development/upgrade-agents.md)).
- **The managed `claude` stays on its pin.** The managed `claude` the host
  starts (bridge sessions, catalogue refresh, tmux tabs) runs with
  `CLAUDE_PINNED_RUNTIME_ENV`: `DISABLE_AUTOUPDATER=1`, plus
  `FORCE_AUTOUPDATE_PLUGINS=1` so the user's plugins still update. A `claude`
  on PATH is the user's own and is left alone.

### When tools are downloaded

Always at the versions the running release pins, with the same host, size and
digest checks:

- **Before Orkestrator starts**, for the providers enabled in the data
  directory's own file: by the desktop app, and by the launcher of a standalone
  service when it installs or updates a release.
- **When a provider is enabled while it runs**, by the machine itself.
- **When somebody presses Install or Repair**, or runs
  `orkestrator toolchain install`.

`AutomaticToolInstaller`
([`automatic-tool-install.ts`](../../apps/backend/src/core/automatic-tool-install.ts))
is the second case. One rule covers every way a provider comes to be enabled:
when the settings this backend works with (`loadConfig`) need an agent tool that
the set in use lacks, it starts the `toolchain-repair` task. It compares the two
once after the backend is ready and after every `config` change; no timer polls.
No client is involved, so a connected machine does it with no window open on it.

- **Changes close together are one install.** It waits until the list of missing
  tools has stayed the same for 3 seconds. A provider enabled during a download
  gets its own install after it.
- **Nothing waits for it.** Saving settings, starting Orkestrator and running
  agents go on. Unlike a repair, it does not force every installed file to be
  hashed again: it relies on the verification stamps, as a start does. Files
  whose stamp is missing, out of date or too old are still hashed. A download is
  always verified.
- **Attempts are limited.** After a failure it tries again after 1, 5 and 30
  minutes, then stops, with one warning in the log. The task's `error` has the
  reason and, while another attempt is due, its `result.nextAttemptAt` the
  time, also when it was a person's **Try again** that failed meanwhile. A
  changed list of missing tools or a restart starts afresh. An internet
  connection that comes back does not: press Install.
- **Settings that cannot be read are read again** after the same pauses, because
  a change is announced only once. Then it waits for the next change.
- **It waits for a task that already runs**, whoever started it, and then looks
  again at what is still missing.
- **A provider's own copy on `PATH` does not count as its tool**, as at
  start-up. The copy stays in use until the managed one is there.
- **A supplied tool directory is left alone.** While the backend runs on a
  directory that is not under its own `toolchains/bin` (an explicit
  `--toolchain-bin-dir` or `ORKESTRATOR_TOOLCHAIN_BIN`), nothing is installed by
  itself, since an install moves the backend to its own pinned set. Install does
  that when a person asks for it; from then on, until the restart, missing tools
  are installed as usual.
- **Disabling a provider removes nothing** while Orkestrator runs.
- **Stopping the backend cancels it.** A partial download is resumed later.

It is off in an isolated test profile (`--runtime-flavor agent-test`), which
keeps to the tools it was started with, and with
`ORKESTRATOR_AUTOMATIC_TOOL_INSTALL=off` in the backend's environment. Install
works in both.

**A connected machine takes over providers newly enabled on its command node**,
and downloads their tools itself. It does so at once while it is connected, when
it connects again after it was offline, and for the command node's whole list
when it is added. The provider is then enabled in the machine's own settings, so
the next start has the tool too. Each machine still has its own list: choose a
machine in Settings to enable or disable a provider only there. One disabled
there is not enabled again by other changes on the command node. The exact rules
and limits, also for machines connected before this behaviour, are in
[command-nodes.md](command-nodes.md#settings). An isolated test profile takes the
provider over as well but downloads nothing.

### When a new set of tools takes effect

Each set of tools has its own directory, `toolchains/bin/<digest>`. A repair
that adds a tool therefore makes a new directory, and the running backend moves
to it by itself (`startToolchainRepair` in
[`host-maintenance-tasks.ts`](../../apps/backend/src/core/host-maintenance-tasks.ts)):

- **What starts next uses it.** Every agent, terminal and check resolves its
  tool from `CommandContext.toolchainBinDir` when it starts, and the repair sets
  that. Nothing may keep its own copy of the directory. The backend then
  downloads the model list of each platform whose tool was missing and drops its
  cached capability inventory.
- **What already runs keeps its program.** The old directory stays, and this
  process holds the leases on the old versions until it exits, so they are not
  pruned.
- **It adds and never removes.** The set is the tools of the platforms enabled
  in the settings in effect, plus every tool the running set has (`keep`), all at this release's pins. A
  disabled platform's tool is left out at the next start, not before.
- **`gh` cannot stop a provider's install.** When the running set has no `gh`,
  a `gh` that fails to download is logged and left out, as at start-up. One the
  running set has is required, or the switch would take it away.
- **A failure changes nothing.** The manager activates a set only once all of it
  verified; the backend then checks that no running tool is lacking before it
  moves.
- **`restartRequired` is the exception.** It is true only when the backend did
  not move, because the new set lacked a tool it has. A backend from before this
  behaviour also reports it whenever a tool was added. Clients show it as a
  needed restart (`toolsWaitingForRestart`) while the tools' status says the
  tool is not in use; without a status they claim nothing. The task outlives the
  restart it asked for, so a backend clears the request when it starts.
- **The desktop app follows.** The task's `activeSet` names the set in use, by
  digest only. `trackToolchainSetInUse` reads it, so the app's later full check
  covers that set and not the one it started with.
- **An explicit `--toolchain-bin-dir` wins again at the next start.** A backend
  given a directory outside its data directory uses the installed set until it
  restarts. Its own directory stays behind that set
  (`CommandContext.suppliedToolchainBinDir`) for what no set has: the `bun` the
  bridges run on, and the PATH of terminals and bridges.

`orkestrator toolchain install` runs in another process, so a running backend
does not notice it.

An agent, terminal tab or model list that needs a missing tool fails with the
code `agent-tool-missing` and its platform
([registered codes](version-compatibility.md#registered-error-codes)). The
message (`missingAgentToolMessage`) names the Settings section with the button.
OpenCode, Grok and Antigravity never use a copy on `PATH`.

## UI

**A provider's own section in Settings** shows its tool on the machine chosen
there (`ManagedToolSection.tsx`): installed with its version, or not installed
with an **Install** button, the running task's step with how much of the
download is here, or why it failed with **Try again** and, when the machine
tries again by itself, in how many minutes. An install the machine started looks
the same as one from the button. A provider that uses a copy on `PATH` shows the
same progress, and **Restart needed** when the backend could not move to the
managed tool. The page follows a missing tool for as long as it is open, and a
copy on `PATH` only while an install runs, is due or waits for a restart, plus a
few reads after opening. It reads the tool's stated `source`, and uses the same command,
and so the same permission, as the repair.

**Settings → Machines** lists every machine; a machine's **Updates** button
turns red when its Orkestrator has an update, an agent tool is missing,
unmanaged or off its pin, or its container image is incompatible
([`machine-list.ts`](../../apps/web/src/components/settings/machines/machine-list.ts)
`maintenanceIssues`). The button opens that machine's updates
([`MachineUpdatesDialog.tsx`](../../apps/web/src/components/settings/machines/MachineUpdatesDialog.tsx),
[`HostUpdatesPanel.tsx`](../../apps/web/src/components/settings/HostUpdatesPanel.tsx),
[`HostDependencySettings.tsx`](../../apps/web/src/components/settings/HostDependencySettings.tsx)),
which shows:
- the running and newest versions, the update channel, and the updater;
- the job, with Cancel;
- the confirmation, with the restart impact
  ([`restart-impact.ts`](../../apps/web/src/components/settings/restart-impact.ts))
  and the wait-until-idle choice;
- the tools table, with the next release's pins and Repair;
- the `gh` channel switch;
- the image, with its outdated environments and Pull. Each outdated
  environment has **Rebuild…**, which closes Settings and opens that
  environment's settings on its Container section, on the machine it runs on
  (`openMachineWorkspace` with the `environment-rebuild` dialog). There the
  user runs Rebuild (keep work), which checks preservation and space for that
  environment. There is deliberately no bulk rebuild. A node older than this
  dialog ignores it and only selects the environment.

**Update app to latest** for selected machines and the single-machine
version warning use the [command node's durable fleet batch](backend-operations.md#fleet-updates).
Settings displays the accepted and completed counts separately. The command
node checks the selected machines and submits keyed host jobs even when all
windows close.

For the individual maintenance dialog, commands for the command node go over the portal channel; commands for a
registered node go through it with `invoke_on_node`, so a client can update
any machine the command node controls. `useMachineMaintenance` follows the
command node's own `host-maintenance-updated` events and rehydrates on every
reconnect; another node's events stay on that node, so its snapshot is read
every few seconds while an update, restart or task runs and every 20 seconds
otherwise. Both ignore older revisions and re-read the live readings when a
task finishes. `useHostMaintenance` does the same for the window's own
backend, for the banner.

### Keeping the fleet current

Plan item 5006 (unified federation design §11.6,
`git show 57152c1e1:docs/reports/unified-federation.md`):

- **Version skew in the sidebar.** A machine header shows the machine's
  version when it differs from the command node's, with the contract domains
  it lacks (not advertised in its hello, or with a range that does not
  overlap) or "predates contracts" for a hello without `domains`. Behind the
  command node it is a button that opens that machine's update. The facts come
  from `get_node_summaries`: each node's `version` and `domains` (`null` while
  not connected, and `domains: null` for a pre-contract node), and the command
  node's own `selfVersion` and `selfDomains`. `machineCurrency`
  (`@orkestrator/protocol/fleet-currency`) does the comparison.
- **Typed errors lead to the update.** A typed incompatibility error from a
  machine (`describeIncompatibility`) carries an **Update** action
  (`incompatibilityNotice`, `apps/web/src/lib/federation/fleet-currency.ts`):
  the remote-action toasts and the diagnostics export.
  `requestMachineUpdate(nodeId)` opens Settings → Machines with "Update to
  the latest Orkestrator" (`BulkUpdateDialog`) for that machine, or its
  updates when it cannot update from here.
- **Update policy (opt-in).** Settings → Machines has "Keep machines on this
  machine's version", per update channel (`get_fleet_update_policy`,
  `set_fleet_update_policy`, `system` domain, admin access, never routed to a
  node). For a channel that is on, the command node
  (`FleetUpdatePolicyRunner`, `apps/backend/src/core/nodes/fleet-update-policy.ts`)
  reads each connected leaf's `get_host_maintenance` over the node link and,
  when the leaf on that channel is older and the command node's release is one
  its channel ships, sends `request_host_update { version, drain: "when-idle",
  maxWaitSeconds: 86400 }`. It never downgrades, asks for one version at most
  once per leaf every six hours, and runs when a node connects or changes, when
  the policy changes and every ten minutes while a channel is on. **Every
  channel is off by default**, the report's "opt-in"; this default awaits the
  user's confirmation (5006 Notes). The policy is stored in
  `fleet-update-policy.json`.

`HostUpdateBanner` shows a running update on every client, with Cancel. Once
the host is back on the new version (within ten minutes of the update), it
reloads a page served by that backend, once. `BackendVersionReminder` offers
**Update backend** for an older backend whose host can update itself.

## Portable workers

A [portable worker](portable-worker.md) uses the `standalone` updater. Its
snapshot also has `worker`: the release of the container image, whether the
[update helper](portable-worker.md#update-helper) of its Docker host is on, and
whether the container is older than the backend.

- **Helper off (the default).** An update replaces the backend only. When the
  container is out of date, Settings says so and shows `ork-worker update` to
  run on the Docker host, and the machine's **Updates** button is marked.
- **Helper on.** The job carries `helper: true`, and
  [`host-helper-update.ts`](../../apps/backend/src/host-helper-update.ts) runs
  it. `downloading` covers the helper's preparation of the image, then waiting
  for idle, the countdown and Cancel work as above. In `restarting` the helper
  replaces the container, which ends this backend. The next backend finds the
  job still `restarting` and settles it from the helper's report: `succeeded`,
  with a `note` if something minor is left to do, or `failed` with the reason
  the previous worker was restored. If the helper is silent for three minutes,
  the job is settled from the running version, as for any interrupted restart.
  A helper that answers but never begins fails the job too: after seven minutes,
  or after three once the worker has restarted. Preparation has an hour.
  `targetVersion` is then the backend that runs, and `containerVersion` the
  release of the container and command, which can be older.
- **A named release.** The helper chooses the release itself. If a request
  names another one (`--release`, or "Keep machines on this machine's version"
  when a newer release is out), the backend updates itself alone as before.

The backend and the helper exchange two small files in the worker's private
runtime directory
([`portable-worker/helper.ts`](../../apps/backend/src/portable-worker/helper.ts)).
[How a request travels](portable-worker.md#how-a-request-travels) has the rest.

## CLI

`orkestrator host` has these commands:
- `status`
- `update check [--wait]`
- `update apply --yes [--release V] [--when-idle [--max-wait D]] [--wait]`
- `update cancel`
- `toolchain repair [--wait]`
- `image update [--wait]`
- `gh latest|pinned [--wait]`

`orkestrator service install|uninstall|status` manages the standalone service.
See [public-cli.md](public-cli.md).

## Qualification

Remote host maintenance was qualified against real published releases on
Linux in a disposable systemd container on 2026-11-13 (to-do 0033, retired
that day: `git show 17d28238c:docs/todo/cross-cutting/0033-remote-host-upgrades.md`). The macOS
runs (the remote desktop update between signed releases, the launchd service,
and `gh`'s zip layout) need a spare Mac account or VM and are in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

[Reopening the app during a macOS install](#if-the-app-is-reopened-during-a-macos-install)
was checked on 2026-12-31 with the real ShipIt and this updater code in a
throwaway app: its own bundle identifier, an ad-hoc signature and a local update
feed. With the earlier updater, one reopen deleted the copy being installed and
the update failed. With this one:

| Case | Result |
| --- | --- |
| Normal quit, then opened twice during the install | Both launches left at once; the update installed after 17 minutes on an overloaded Mac, and the app opened by itself on the new version |
| Normal quit, not reopened | Installed; the message closed and the app stayed closed |
| Restart by a remote update | Installed; ShipIt started the new version, which was not held back |
| Installer killed, or frozen, while copying | The app started normally and said that the installer had stopped |
| Opened during the install by a copy without this updater code, so the installer cancelled with `Code=-9` | That copy was closed by hand and the message script started: it restarted the installer once with `launchctl kickstart`, the update installed, and the app opened by itself on the new version |

Not run: signed releases, the packaged app itself, a Mac that sleeps during an
install, and an installer that is slow to begin after a quit (the last two are
covered by unit tests with stand-ins).

**How to run it.** `scripts/qualify-host-upgrades-container.ts` builds a
Debian 13 image that boots systemd as PID 1, with a user `qual` whose linger
is on, and runs everything there, on a disposable rootless Docker daemon
(never the host's):

```bash
mise run build:cli
mise run docker:disposable -- start --name q0033
eval "$(mise run docker:disposable -- env --name q0033)"
bun scripts/qualify-host-upgrades-container.ts --report output/qualification-0033/report.json
mise run docker:disposable -- stop --name q0033
```

It mounts this checkout read-only and the daemon's socket, so the service's
backend pulls the release image into that daemon (about 7 GB unpacked).
`--phases service,linger,host-tasks` selects parts. `--from` and `--to` choose
the npm releases (defaults 2.38.0-beta and 2.38.1-beta). `--engines-from` and
`--engines-to` label the private Bun upgrade fixtures and default to the same
pair. It removes its container and the images
it built or pulled; `--keep` leaves them for inspection. SIGINT or SIGTERM
stops the running Docker command and removes them the same way before it exits
(130 or 143); a second signal exits at once. It refuses a container of the
same name that is already there (a `--keep` run) rather than claim it. Every
Docker call is pinned to the validated socket with `--host`, and
`DOCKER_CONTEXT` and the TLS selectors are cleared from its environment, so
no context can send the `--privileged` container to another daemon. The image
pins Bun 1.5.0 for the host and 1.4.5 for the upgrade fixture on x64 and arm64,
using each release's `SHASUMS256.txt`.
`scripts/qualify-standalone-service.ts` is the service part on its own, for a
disposable VM or a spare macOS account.

**What it checks.**

- **service**: `qualify-standalone-service.ts` as `qual`: `service install`
  of `--from` from npm; an update cancelled during its countdown, which must
  not restart the backend; a `--when-idle --wait` self-update to `--to`, after
  which both release directories must hold the `package.json` and `bun.lock`
  their package publishes in `resources/release-runtime/`, byte for byte, with
  every installed package at its locked version, no package at any depth of
  `node_modules` that the lockfile does not list, no absent entry that a
  required dependency path reaches or whose platform limit names this host,
  and `sharp` must load from each and encode a PNG
  (`scripts/qualify-locked-release.ts`); a
  broken `<to>.990` served by a private registry, which the launcher boots
  twice and rolls back. A second service uses two private copies of the built
  CLI so the starting release already contains the new updater. Its fixture
  floor matches the starting Bun (1.4.5 in the container). The target keeps
  the build's actual floor and pins, and refuses to boot under any other Bun.
  The check requires a successful restart, a private runtime path and the
  previous runtime recorded for rollback. The broken package migrates no
  database; that rollback is covered by
  `packages/cli/tests/launcher-database.test.ts` and
  `launcher-database-faults.test.ts`, not by this qualification.
- **linger**: a service installed from npm in a TTY login session
  (`su - qual` under a pseudo-terminal, a `user`-class session) keeps running,
  with the same backend, after that session ends; a second login finds it
  active; after a reboot with nobody logged in it starts and serves. As a
  control, turning linger off stops the backend, and turning it on starts the
  unit again. systemd 256 and later list the lingering user manager as a
  `manager`-class session, which does not count as a login.
- **host-tasks**: on that service, started with a private
  `--docker-image orkestrator-v2:qualify-0033`: `host image update --wait`
  pulls `ghcr.io/orkestrator-ai/orkestrator-v2:<to>`, the private tag moves
  to the same image ID, and `host status` reports it present, compatible and
  not older than the backend; `host gh latest --wait` installs the newest
  upstream `gh` under `toolchains/gh-latest/<version>` (checksum, tar layout,
  `--version` probe) and selects it, marked `latest`; `host gh pinned --wait`
  returns to the managed pin.

**Results on 2026-11-13** (Linux host A, x64, 16 cores, Linux x64, Debian 13
container with systemd 257, disposable rootless daemon):

One run of `qualify-host-upgrades-container.ts` with its defaults, 00:51 to
00:59 UTC, passed all 32 checks (the 18 of the service part and 14 of its
own). Earlier attempts the same night found the two problems below.

| Phase | Check | Observed |
| --- | --- | --- |
| service | `service install` of 2.38.0-beta from npm (Bun 1.4.4) starts and serves | systemd user unit, data-directory connection |
| service, cancel | apply to 2.38.1-beta, cancelled during the countdown | `downloading` → `awaiting-restart` → `cancelled`; same backend generation and `current` 15 s past `restartAt` |
| service, update | `apply --when-idle --wait` to 2.38.1-beta | exits 0, receipt `succeeded`; new PID on 2.38.1-beta; `current` 2.38.1-beta, `previous` 2.38.0-beta |
| service, rollback | apply of a broken `2.38.1-beta.990` from the private registry | exits 1: "2.38.1-beta.990 did not start, so the host went back to 2.38.1-beta"; booted twice; `launcher-state.json` records the rollback |
| service, engines (historical) | a 2.29.0-beta service under Bun 1.4.3 asked for 2.38.1-beta | that older updater refused before restarting, before automatic Bun provisioning existed |
| linger | 2.38.1-beta installed and enabled in a `Class=user` login session | serves; linger `yes` |
| linger | logout, then a second login and logout | unit active throughout, same generation |
| linger | reboot with nobody logged in | unit starts and serves, no login session |
| linger, control | linger off, then on | backend stops; unit starts again |
| host-tasks | `host image update --wait` | pulled `ghcr.io/orkestrator-ai/orkestrator-v2:2.38.1-beta` (linux/amd64) in under 2 min; `orkestrator-v2:qualify-0033` has the same image ID; status: present, compatible, built for 2.38.1-beta, not older |
| host-tasks | `host gh latest --wait` | gh 2.104.0 (pin 2.102.0) under `toolchains/gh-latest/2.104.0`, `channel: latest`; `gh --version` runs |
| host-tasks | `host gh pinned --wait` | back on managed 2.102.0, `channel: pinned` |

The macOS `gh` archive was inspected, not run: `gh_2.104.0_macOS_arm64.zip`
is listed in `gh_2.104.0_checksums.txt` with the SHA-256 it has, and holds
`gh_2.104.0_macOS_arm64/bin/gh`, the path the code extracts.

**The lockfile install, 2026-11-14** (Linux host A, the same container, systemd
257, disposable rootless daemon; to-do 5022 task 2, retired that day:
`git show $(git log -1 --diff-filter=D --format=%h -- docs/todo/cross-cutting/5022-release-chain-live-evidence.md)^:docs/todo/cross-cutting/5022-release-chain-live-evidence.md`).
`qualify-host-upgrades-container.ts --phases service`, 02:13 to 02:18 UTC,
passed all 24 checks (22 of the service part, now with the lockfile checks,
and 2 of its own). 2.38.0-beta's `service install` and its updater both ran
`installRelease`, so each release directory came from that release's own
code and the published lockfile:

| Release | Published `package.json` and `bun.lock` | Packages | `sharp` |
| --- | --- | --- | --- |
| 2.38.0-beta, from `service install` | byte for byte; lockfile SHA-256 `c2ba90dd3048…3f9d` | of 145 lockfile entries, 112 installed, each at its locked version; 30 absent with a platform limit; 3 absent with none (`@emnapi/runtime`, `@img/sharp-wasm32`, `tslib`); none mismatched or unlisted at the top level | 0.35.5 with libvips 8.18.7 loads and encodes a PNG |
| 2.38.1-beta, from the 2.38.0-beta backend's `apply --when-idle --wait` | the same (both releases publish the same lockfile) | the same | the same |

A fresh resolution of the same manifest that day would have moved seven
entries (`@anthropic-ai/sdk` 1.6.0 → 1.8.0, `@babel/runtime`,
`@hono/node-server`, `encodeurl`, `express-rate-limit`, `hono` and `jose` by
a patch each); both releases had the locked, older versions installed.
Nothing failed.

That run's checker compared only top-level packages and did not judge the
absent entries. The stricter checker that replaced it the same day (nested
packages walked; absent entries judged against the host and against the
required dependency paths) was run on a frozen
`--production --linker=hoisted --ignore-scripts` install of the same lockfile
(`packages/cli/release-runtime/bun.lock`, the same SHA-256) on the same linux
x64 glibc host, not in the container: the same 112, 30 and 3, with all 30
excluded by their os, cpu or libc, the 3 reached only through `sharp`'s
optional `@img/sharp-wasm32`. Nothing that a required path reaches or that
is limited to this host was absent, and nothing the lockfile does not list was
installed at any depth. Removing `playwright-core`,
`detect-libc` or `@img/sharp-linux-x64`, or adding a nested
`sharp/node_modules/semver`, failed it. The macOS half is in the
[manual-test checklist](../todo/manual-test/7568-manual-test-checklist.md).

**What the runs found.**

- `host update apply --wait` over a data-directory connection never saw its
  own update finish: the client kept the dead backend's descriptor and
  refused every read as `connection-failed`, which `--wait` treats as the
  backend being away. The update itself had succeeded. Fixed in the client
  (`descriptorTarget` in `packages/cli/src/client/targets.ts`; see
  [public-cli.md](public-cli.md#instance-descriptor)).
- A release before 2.30.0-beta (2.29.0-beta in the historical run) publishes no
  Linux `processIdentity`, so today's client refuses a data-directory
  connection to it. `qualify-standalone-service.ts` now connects to such a
  backend by its descriptor's URL and auth file instead.

