# A Docker-only Orkestrator worker

This experimental image runs a standalone leaf, a private rootless Docker
engine for its environments and userspace Tailscale. A trusted command node
running a build with portable pairing support manages it. Nothing needs to be
installed as a service on the Docker host.

**Assume the operator and anyone with full Docker access can read and change
everything on the worker.** That includes the live tailnet identity, session
token, project files, provider sessions and every value you approve. Docker
cannot protect you against its administrator. If those people must never see
a credential or your source, keep it off this machine. Use a separately
trusted machine for that work. See [Docker daemon security](https://docs.docker.com/engine/security/).

## Quick start

Use a private, unrecorded terminal on a Mac or Linux host running Docker.
First [restrict tailnet access](#limit-access-before-signing-in), enable MagicDNS
and HTTPS, and confirm the operator permits access to `/dev/net/tun`. Leave
the names `ork-worker` and `ork-worker-home` free. Then paste this once.

```sh
curl -fsSL https://orkestrator.dev/worker.sh | sh
```

The [installer](../../apps/web-public/public/worker.sh) checks the standard
sandbox first. If it fails, **only answer y if the operator approves weaker
isolation**. The fallback allows extra namespace and mount operations through
the image's seccomp profile and removes Docker's masking and read-only
protection of sensitive system paths. This applies to the offline check and
the running worker. Seccomp stays active. Neither mode uses the host Docker
socket, privileged mode or a published host port.

Approve the Tailscale link on a trusted device. Verify the name, tag and
tailnet. When the backend is ready, open **Settings → Machines → Add machine**
on the trusted command node, choose **Tailscale / HTTPS** and paste the two
values into the matching fields. Clear **Also save on this device** if shown.
The code works once for two minutes. The worker then keeps its sign-in and
pairing on its volume, so later restarts and updates need neither. To start
the worker again later, run just this. It asks for a sign-in or pairing only
when one is missing.

```sh
ork-worker
```

The command is installed at `~/.local/bin/ork-worker`. Use that path in the
current shell if needed. If the command is off PATH, the installer appends a
PATH entry to `~/.zshrc`, or for Bash to `~/.bashrc` and to the login profile
Bash reads (`~/.bash_profile` or `~/.bash_login` when one exists, otherwise
`~/.profile`). If a different `ork-worker` comes first on PATH, the installer
says so and names the installed path to run instead.
`ork-worker update` also refreshes the command itself. Rerunning the installer
does the same for an older command.

Only one `ork-worker` run works on an installation at a time. A second run
started meanwhile exits at once without touching Docker or issuing a code.
A lock left by a run that no longer exists is replaced automatically.

- `ork-worker doctor` prints the same pasteable diagnostics as a failed
  launch. Share only the delimited block. Unrecognized log lines are filtered.
- `ork-worker limits` shows the saved [worker limits](#worker-limits) and how
  to change them.
- `ork-worker ssh` shows the saved [Tailscale SSH setting](#optional-tailscale-ssh).
  New and existing installations default to off.
- `ork-worker stop` shuts down the container and keeps its home, including
  the sign-in and pairing.
- `ork-worker pair` signs in if needed and prints a new code, for another
  command node or one that lost its token. For a worker that is already
  added, open that machine and save the address and code together as its
  **Connection token** under **Address and connection** (select the heading if
  the section is folded): adding it again
  spends the code and is refused.
- `ork-worker reset` removes the saved sign-in and pairing after you confirm
  ([Reset access](#reset-access)).
- `ork-worker update` brings the container, the backend and this command to
  the newest release of the machine's update channel
  ([Full update](#full-update)). **It interrupts running agents and
  terminals**, so run it when idle.
- `ork-worker helper on` lets the machine's **Updates** settings do that same
  update. It is off by default and gives a second container
  [administrator access to this Docker host](#update-helper).

Setup pulls the `release` tag, the newest release including prereleases, from
`ghcr.io/orkestrator-ai/orkestrator-v2-worker`. Before that tag exists, setup
uses `2.42.1-beta`. An update follows the update channel instead.
The command verifies the SHA-256 digest reported by Docker's pull against
the local image store. This trusts the site and registry. To select a digest
independently, follow the manual reference below.

The private directory `~/.config/ork-worker/` holds the digest, sandbox mode,
installation label, limits, SSH setting, last probe results and, for relaxed mode, `seccomp.json`.
With the [update helper](#update-helper) on, it also holds the helper's settings, its last request and
the command itself (`bin/ork-worker`, which `~/.local/bin/ork-worker` then links to).
Keep this directory and the dedicated `ork-worker-home` Docker volume.
Relaunch reuses the running or stopped container, resumes a paused one, or
recreates a missing or dead one, or one whose image differs from the saved
digest, with those settings. It skips sandbox selection. The image still
performs its own safety check at boot, and every start, attended or not,
waits for that boot to finish and fails with diagnostics if the worker exits.
If setup stops after creating `ork-worker-home` but before saving settings,
the next run resumes with the same installation label. Relaxed mode is
offered only for namespace, mount and private-engine failures; a missing
`/dev/net/tun`, a full disk or a timeout fails without asking.

For an approved unattended setup, append `-s -- --accept-relaxed` to the
first command's `sh`. Without an interactive terminal the launcher never
asks for approval, signs in or prints a code. Run `ork-worker` interactively
to finish pairing.

## Full update

`ork-worker update` compares the container image, the backend release on the
volume and the installed command separately, and updates whichever is behind.
Nothing is ever downgraded: a backend that Orkestrator already updated past
the worker image keeps its newer release.

It installs the newest release that the machine's own update channel accepts,
which is the channel in its **Updates** settings:

| Channel | Installs | Image tags tried |
| --- | --- | --- |
| Stable | stable releases | `latest` |
| Beta | beta and stable releases | `beta`, `release` and `latest`; the newest accepted release among them |
| Unstable | every release | `release` |

The tag only finds a candidate. The version inside the pulled image decides
whether the channel accepts it. Beta compares all three tags because `beta` can
be missing or behind after a failed promotion. If the channel cannot be read, or
was never saved, the update checks Stable releases only and says so. It never
derives a channel from the installed release.

The update runs in this order:

1. Pull the image, check its version, and probe it under the saved sandbox and
   limits. Up to here the running worker is untouched.
2. Note which container environments run, then stop the old container and set
   it aside. If the private engine cannot list them, the update ends here with
   the worker still running. `ork-worker stop` followed by the update goes on
   without starting them again.
3. In a one-off container without a network, activate the image's bundled
   backend release on the volume. This uses the same release directories,
   links and lock as the [standalone updater](host-updates.md). The release
   directory is always copied from the image again, so a retry never reuses a
   damaged copy. Then write the saved SSH choice into the sign-in on the volume.
4. Start the new container, and wait for it to boot and for the backend to
   answer as the expected release. A new release may first download its agent
   tools, so this can take several minutes (30 at most).
5. Save the new digest, which commits the update. Then remove the old
   container, install the command that the image contains, start the noted
   environments again and reapply the saved SSH choice. Environments that were
   stopped stay stopped. Agents and terminals that ran are not resumed.

If step 3 or 4 fails, the previous container and backend release come back with
the same sign-in and pairing, and the command exits with an error. It says
`Restored` only once the previous backend answers. If that does not come up
either, or Docker cannot remove the failed replacement, the error says so and
the next `ork-worker` run continues from the saved record. Nothing is restored
while a replacement may still run on the volume. An update of the backend alone
works the same way without replacing the container.

If only the last part fails or is interrupted, so that the new worker runs but
the command is still the old one, every later `ork-worker` run except `doctor`
and `ssh` tries to install it again.

An interrupted update leaves a record in `~/.config/ork-worker/`. The next
`ork-worker` run of any kind except `doctor` and `ssh` reads it first. It
finishes the update if the new worker is already running and ready, and
otherwise restores the previous container and backend. The two containers never
run on the volume together, and neither does the one-off container. Because of
that, such a step may take over an activation lock that a killed one left
behind: its holder's PID belongs to a container that is gone.

**The first update from a release without saved access needs one last sign-in
and pairing.** Those releases kept both in memory only, and the update says so
before it starts. An image from before full updates can still be installed by
an update, but then only the container changes.

### What is stored on the volume

| Path in `/home/bun` | Content |
| --- | --- |
| `.ork-worker/tailscale/` | The Tailscale device identity, its sign-in and its HTTPS certificate |
| `.ork-worker/gateway-auth.json` | The pairing token that command nodes use |
| `.ork-worker/paired` | A SHA-256 hash that notes the token was redeemed |

Only the worker's own user can read these files, and neither secret appears in
logs, `ork-worker` output, `ork-worker doctor` or Docker metadata.

**A copy or backup of the `ork-worker-home` volume is a copy of the worker's
access.** Whoever has it can join your tailnet as this worker and control the
worker with its token, in addition to the projects and provider logins it
holds. Protect backups like a credential, and never run two workers from
copies of one volume. If a copy may have leaked, [reset access](#reset-access)
and remove the device in the Tailscale admin console.

At each start the worker checks both. A file that is damaged, a link, owned by
someone else or readable by others is not used. It is removed, the worker
still starts, and `ork-worker` asks for a new sign-in or pairing, whichever is
affected. If the volume cannot hold the files safely, they last until the next
restart only. A sign-in is also removed when Tailscale itself twice exits on it
or answers without its key. If Tailscale only gives no answer, for example on a
busy host, the sign-in stays and the start goes on.

### Reset access

`ork-worker reset` asks for confirmation (`--yes` skips the question), signs
the device out of Tailscale if it is online, and removes the saved sign-in and
the pairing token. The old token stops working. Projects, settings and provider
sign-ins stay. In a terminal it then signs in and pairs again. Because it
restarts the worker, it interrupts running agents and terminals. An interrupted
reset is finished by the next `ork-worker` run, before the worker starts.

The device can stay listed in your tailnet. Remove it under **Machines** in the
Tailscale admin console.

## Update helper

A worker cannot replace its own container: it has no access to the host's
Docker, on purpose. The optional update helper is a second small container on
the Docker host, `ork-worker-helper`, that runs `ork-worker update` when the
machine's **Updates** settings ask for it. The container, the backend and the
command are then updated together, with no sign-in or pairing.

```sh
ork-worker helper on     # turn it on for this Docker host
ork-worker helper        # show whether it is on and running
ork-worker helper off    # remove it; nothing else changes
```

**It is off by default. Turning it on gives a container the Docker socket of
this host, which is effectively administrator access to it**: whoever controls
that socket can start a container that mounts any file of the host (with
rootless Docker, any file of the user that runs it). `ork-worker` already has
that access when you run it. The helper keeps it for as long as it is on.
Leave it off if you prefer to run `ork-worker update` yourself: Settings then
updates the backend only, and shows that command when the container is out of
date.

### What the helper can reach

| | Helper | Worker |
| --- | --- | --- |
| Docker socket of the host | yes, at `/run/ork-worker-docker.sock` | no, whether or not the helper is on |
| Host files mounted | `~/.config/ork-worker/` only | none |
| Network | none (`--network none`), no published ports | as before |
| Runs agents or project code | never | yes |

It uses the worker's own image and runs one shell script from it, with a
read-only root, no capabilities, `no-new-privileges`, 512 MB and 256 processes.
It runs as your user, or as root in the container where the socket needs that.
On an SELinux host it also gets `label=disable`, without which the socket is
unreadable. Downloads are done by the Docker daemon.

`helper on` looks for the socket behind the current Docker context: the
context's own path first, then `/var/run/docker.sock`, which is where Docker
Desktop offers it to containers. It then starts a trial container with exactly
the settings above, which must reach the same Docker engine and write to the
private directory. A context over TCP or SSH, a socket that no trial can use,
or a worker image without the helper is refused with the reason, and nothing
is changed.

### How a request travels

1. Settings asks the worker's backend for an update, as for any machine
   ([host updates](host-updates.md#portable-workers)). The backend writes one
   line to its private runtime directory: `update=<job id> restart=no`.
2. The helper runs `worker-helper` in the worker through `docker exec` every
   few seconds and reads that line. The worker has no way to reach the helper.
   A file that is anything but the one line `update=<id> restart=no|yes`, at
   most 200 bytes, is ignored, so a request **cannot name a version, an image
   or a command**.
3. The helper reads the machine's update channel, picks and pulls the release
   as `ork-worker update` does, checks it and probes it under the saved sandbox
   and limits. The worker keeps running. It keeps the digest of that image in
   its private directory and reports `ready` with the version, `current`, or
   `failed` with the reason. One download may take 30 minutes and one sandbox
   check 15. The backend waits an hour in total.
4. The backend applies the choice between updating now and waiting until idle,
   including its time limit, then counts down 60 seconds. Canceling up to here
   replaces nothing: it withdraws the request, and a helper that is still
   preparing stops within seconds and frees the lock. Then the backend writes
   the same line with `restart=yes`.
5. The helper runs the [full update](#full-update) to the digest that it
   prepared, once per request. It does not look at the channel's tags again, so
   a release published during the wait is left for the next update. If the image
   is gone, or the worker has moved past it meanwhile, the request fails and
   nothing is replaced. If the update fails, the previous worker comes back.
6. The backend that is running afterwards reads the outcome from the helper
   and settles the job, so Settings shows the result or the failure's reason.
   A backend that was already newer than the image stays, and Settings names
   both releases.

If the worker restarts by itself after step 4 but before the helper has read
that line, the line is lost with the runtime directory. The backend that comes
up withdraws the request and fails the job, and nothing is replaced.

A worker that asks again and again cannot keep itself restarting. The helper
prepares at most one request every 30 seconds. After a restart it refuses
another for 5 minutes, and the wait doubles with each restart of the last 24
hours, up to a day. `ork-worker update` on the host is never held back.

### Lock, interruption and restarts

The host command and the helper share the lock in `~/.config/ork-worker/`, and
each names itself in it. A process ID means nothing on the other side, so:

- The host command asks Docker whether the helper container named in the lock
  still runs. If it does, the command exits and says so. If not, the lock is a
  leftover and is replaced.
- The helper never removes a lock of the host command. It waits up to five
  minutes, then fails the request and says to run `ork-worker` on the host,
  which clears a leftover lock.

A helper that is killed during an update continues from the
[saved record](#full-update) when Docker restarts it, and so does the next
`ork-worker` run on the host. Either way the job counts as done only once the
`ork-worker` command is updated too.

The helper starts again with Docker (`--restart unless-stopped`). It never
starts a worker that is stopped: after `ork-worker stop` it waits. The one
exception is finishing or undoing an update that was interrupted.

### How the helper updates itself

After an update the helper still runs the previous release. It tries the new
image with its own settings, then starts `ork-worker-helper-next` from it. That
container waits for the lock, checks that it is the expected successor, removes
the old helper and takes its name. If the new release's trial fails, the old
helper stays. If any step is interrupted, whichever helper runs, or the next
`ork-worker` run on the host, finishes it. `ork-worker update` on the host
replaces the helper too.

## Worker limits

The worker, its private Docker engine and all its environments share one
budget. New workers default to unlimited CPU, memory and processes within
Docker's available capacity. Existing workers keep their saved limits across
restarts and updates. To remove an older worker's 4 GiB cap, run
`ork-worker limits default` on its host while idle.

**Settings → Container → No limits** removes the
individual environment budget only. The capacity shown there accounts for
the worker's shared limits.

Run these commands on the Docker host. If the installed launcher predates
`limits`, refresh it first with
`curl -fsSL https://orkestrator.dev/worker.sh | sh -s -- limits`.
This displays the saved limits without restarting the worker.

| Command | Shared worker budget |
| --- | --- |
| `ork-worker limits unlimited` | Omit all three caps. The worker can use the Docker engine's available resources. |
| `ork-worker limits 8 24g 8192` | 8 CPUs, 24 GiB of RAM and 8192 processes |
| `ork-worker limits unlimited 16384m 4096` | No CPU cap, 16 GiB of RAM and 4096 processes |
| `ork-worker limits default` | Restore the unlimited default for all three resources |

Each value accepts `unlimited` or a positive whole number. CPU cores range
from 1 to 512, memory from 512 MiB to 4096 GiB (append `m` or `g`), and
processes from 256 to 4194304. You can also pass the limits command to
the installer on first setup.

**Change limits while idle.** Changing the budget restarts the worker and
interrupts its sessions. Before stopping the worker, the launcher probes the
pinned image with the saved sandbox. A capped worker needs a private cgroup
namespace. The probe and the replacement both check each requested finite
limit against the kernel's cgroup files. If Docker ignores a cap or the
probe cannot read it, the launcher reports `limit-not-enforced` and leaves
the current worker running.

The launcher keeps the home volume and restores the previous worker if boot
or saving the settings fails. After an interruption it checks the replacement's
image and limits against the saved settings, even if the previous container
was missing. The restarted worker keeps its sign-in and pairing.

## Manual reference

Use the following steps instead of the installer for a manually managed
worker. The command does not take over existing containers or volumes.

## Get the worker image

Use the digest from a successful [Publish portable worker](../../.github/workflows/publish-worker.yml)
run on the trusted repository. The workflow publishes a Linux image for both
amd64 and arm64 to `ghcr.io/orkestrator-ai/orkestrator-v2-worker`. The
development image `orkestrator-v2` is a separate package used inside the
worker.

On the target machine, replace the placeholder with the 64 hexadecimal digits from the
run summary. Keep this shell open for the preflight and start commands.

```sh
image='ghcr.io/orkestrator-ai/orkestrator-v2-worker@sha256:REPLACE_WITH_DIGEST'
docker pull "$image"
```

GHCR packages initially default to [private access](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
If an anonymous pull fails, avoid signing in to GHCR on the untrusted host.
Use the archive option below, or pull the target platform on a trusted machine
and transfer it with `docker save` and `docker load`.

### Alternative build from a checkout

Build on a trusted checkout using the repository's pinned Bun and Docker.
The second argument writes a self-contained build context for transfer.

```sh
bash docker/portable/build.sh ork-worker:local worker-build.tar.gz
```

Copy just `worker-build.tar.gz` to the target and build the Linux image
there. The build needs outbound access to the registries
and package repositories. No Tailscale API key, auth key or user login is
involved.

```sh
docker build -t ork-worker:local - < worker-build.tar.gz
image=ork-worker:local
```

## Check the host first

For either image, run this only if the operator permits TUN device access.
Use a fresh anonymous Docker volume at the same path as the deployed worker.
This keeps the private engine's data off the outer container's writable layer.
An overlay mount on that layer can fail with `invalid argument` even after the
daemon starts. Docker [removes the anonymous volume](https://docs.docker.com/engine/storage/volumes/#remove-anonymous-volumes)
with the test container. Leave the real worker's data volume out of this check.

```sh
docker run --rm --pull=never --network none --device=/dev/net/tun \
  --mount type=volume,dst=/home/bun "$image" start --check
```

**Stop on any error.** Standard Docker sandboxes commonly block nested
namespaces. A missing device, blocked namespace operation, daemon failure or
failed child probe means the worker cannot run here. A refusal without the
device can be tested with `docker run --rm "$image" start --check`.
Do not attach the host socket, turn off seccomp or use privileged mode.
Ask the operator for a runtime suitable for nesting or use another machine.
[Docker's rootless nesting example](https://docs.docker.com/engine/security/rootless/tips/)
requires privileges this recipe deliberately avoids.

Startup repeats the check. It checks the non-root identity, private runtime
directory and daemon address, exercises RootlessKit and slirp4netns, verifies
the daemon reports rootless mode, then imports a local BusyBox and runs it
without networking. Only a zero exit with `Private engine ran an isolated
container.` qualifies. TUN is for nested Docker networking. Tailscale itself
uses userspace networking. The check does not prove registry access, the
environment firewall, storage capacity or the host's trustworthiness.

### Optional offline test on Docker Desktop

Only with operator approval, try this if the standard sandbox refuses
namespace creation and the nested runtime cannot mount `/proc`. The
[custom seccomp profile](https://docs.docker.com/engine/security/seccomp/#pass-a-profile-for-a-container)
replaces the daemon's profile for this container. It starts from a pinned
[Moby default](https://github.com/moby/profiles/blob/4b8214fc4971e06172938a1f1554ccff6647ee80/seccomp/default.json)
and [allows additional namespace and mount operations](../../docker/portable/seccomp.jq).
It keeps `clone3` and `keyctl` denied with ENOSYS so the runtime can fall back.
Preflight checks for an active filter. It cannot authenticate the policy.

The separate [system paths exception](https://docs.docker.com/reference/cli/docker/container/run/#security-opt)
removes Docker's usual masking and read-only restrictions on sensitive paths
in the outer container. It weakens isolation even with seccomp active. Omit
that flag if the runtime can mount the child's `/proc` without it.

The Docker client needs a local file. Extract only the public policy from
the same verified image and remove it on exit. No host directory is mounted.

```sh
(
  set -eu
  profile=$(mktemp)
  trap 'rm -f "$profile"' EXIT
  docker run --rm --pull=never --network none "$image" \
    cat /usr/local/share/worker-seccomp.json > "$profile"
  test -s "$profile"
  docker run --rm --pull=never --network none --device=/dev/net/tun \
    --security-opt "seccomp=$profile" --security-opt systempaths=unconfined \
    --mount type=volume,dst=/home/bun "$image" start --check
)
```

Stop after the offline check. The normal deployment below assumes the
standard sandbox passed. Review any exceptions separately before allowing
network access or signing in. If the private daemon lacks cgroup support,
set memory, CPU and PID limits on the outer worker.

## Limit access before signing in

1. Enable MagicDNS and HTTPS certificates for [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve).
   Pick a non-sensitive hostname. Certificate names can appear in public
   transparency logs.
2. Define `tag:ork-worker` and restrict who can assign it. Allow only your
   trusted command node to connect to that tag over TCP 443. Keep TCP 22
   closed unless you opt into [Tailscale SSH](#optional-tailscale-ssh). Give the tag
   no permission to start connections to your other machines. Remove any
   overlapping broad grants, including the default allow-all rule, and
   verify the effective policy. The worker cannot enforce this for you.
3. Use a dedicated volume and unique names. Never share another node's
   home directory, Docker socket, agent config, SSH agent or environment
   file. No host port is published.

```sh
docker run -d --name ork-worker --hostname ork-worker \
  --device=/dev/net/tun --stop-timeout 60 \
  --mount type=volume,src=ork-worker-home,dst=/home/bun \
  "$image"
docker logs --tail 20 ork-worker
```

Wait for the prompt to run `worker-login`. Run this in a private interactive
terminal with recording disabled.

```sh
docker exec -it ork-worker worker-login
```

Approve the sign-in link on a trusted device. Check the machine name, tag and
tailnet before proceeding. Serve forwards tailnet HTTPS on port 443 to the
loopback gateway at `127.0.0.1:38443`. The helper prints a single-use code.
If the backend is still provisioning tools, the code expires or pairing
fails, issue a new code with `docker exec -it ork-worker worker-pair`.
Only the latest code works, for up to two minutes. A wrong code leaves the
pending one usable, and a code issued while another is being redeemed stays
redeemable exactly once.

On the **trusted command node**, open **Settings → Machines → Add machine**.
Register the machine on that node. Enter the exact HTTPS address Serve
printed, with one enabled route and no custom port, and paste the code in
**Gateway token of that machine**. Clear **Also save on this device** if
shown. A second direct connection cannot reuse a consumed pairing code.
The command node checks the address, name and machine limit first, so a
registration it would refuse anyway does not use up the code.
Avoid device-only registration. Verify the address independently before
sharing credentials. A `.ts.net` suffix alone cannot identify your tailnet.

The command node exchanges the code over HTTPS without following redirects
and stores the resulting bearer token in its normal sensitive registry.
The worker keeps the token in a private file on its volume and hands each
boot a copy on tmpfs. The token grants full access to this worker until
`ork-worker reset`. Minting another code does not revoke existing sessions. The worker cannot register machines or accept a command
handover. A pairing code is never imported or handed over as a saved
credential, and a handed-over worker session is attached only to a saved
record on the same Tailscale address it was paired on.

The worker's volume must hold no command registry: no registered machines, no
pending handover and no forgotten machine whose detach is still pending. A
backend that finds one refuses to start before its gateway opens, and a
portable backend never opens an outgoing node link or retries a detach.

## Agent shell over HTTPS

[Remote access](remote-access.md) lets a command node agent request a shell
inside this worker over its paired HTTPS route. It defaults to off. Pairing
with a single-use code also trusts the command machine's
[controller key](remote-access.md#controller-keys) and lifts a block on that
machine. The installed desktop app keeps its key across restarts. When the key
does change, pair again before using shells or changing their settings from the
command desktop. A machine
shell has the same account access as the SSH shell below. A shell targeting a
container environment runs as uid 1000 inside that environment. The two
access settings are independent.

## Optional Tailscale SSH

SSH opens a shell as `bun` inside the portable worker. This account controls
the private Docker engine and can read the worker's credentials and every
environment. Give access only to people you trust with all of that data.
No port is published on the Docker host.

1. In your [Tailscale policy](https://tailscale.com/docs/features/tailscale-ssh),
   allow only trusted operators to reach `tag:ork-worker` on TCP 22. Add a
   matching SSH rule for those operators with `bun` as the only destination
   user. Choose `check` to require periodic approval. Check for broader
   grants and remember that a rule for this tag can cover multiple workers.
2. On the Docker host, run `ork-worker ssh on`. If the launcher predates
   this option, refresh it with the installer first. The command updates
   the running worker without a restart or a new pairing code. For a stopped
   worker the setting is written to its volume and takes effect when it next
   starts.
3. From an allowed device, run `ssh bun@ork-worker`, substituting the actual
   Tailscale name if different. To inspect the nested containers, run
   `docker ps`. On a worker from an older image that does not find `docker`, run
   `/opt/engine/docker -H unix:///dev/shm/ork-worker/docker.sock ps`.
4. Run `ork-worker ssh off` on the Docker host to disable SSH. Revoke the
   corresponding tailnet grants when access is no longer needed.

The launcher writes the saved choice to the volume before it starts a worker,
also when an update rolls back, so Tailscale never comes up with an earlier one.
If that fails, the worker is not started. It confirms the choice again on the
running daemon and at sign-in. `ork-worker ssh` and `ork-worker doctor` report the saved
preference. On a running worker, `ork-worker ssh` also checks the daemon's
current setting. Only a JSON boolean from a query that succeeded counts: any
other answer, or a query that failed or timed out, is reported as `unknown`,
and nothing else from the daemon's preferences leaves the worker. If a live
change fails, the preference is still saved. Retry the
command and treat access as potentially still open until disabling succeeds.
Enabling SSH does not change your tailnet policy.

For a manual installation, use `docker exec -it ork-worker worker-login --ssh`
to opt in. Omitting the flag disables SSH. The choice is saved with the
sign-in. To change it without signing in again, run
`docker exec ork-worker tailscale --socket=/dev/shm/ork-worker/ts.sock set --ssh=true`
or use `--ssh=false` to turn it off.

## Work and credentials

Create a Docker environment on the worker as usual. Its engine stores its
own images, networks and volumes. Start with a disposable public project
and check the restricted environment actually starts before sending data.

### Tools for local environments

Local setup runs directly on the worker as `bun`. In a checkout you trust,
run `mise trust` from the project root, then `mise install` and the
project's own install task if it defines one. The worker links its
bundled Bun into mise and activates mise in interactive zsh. There is no
blanket trust for the home volume or other projects.

- Playwright includes Chromium, its headless shell and system libraries.
  Projects using the matching Playwright version share `/ms-playwright`.
  Other versions may need to download their own browser revision.
- The shell uses Starship and `en_US.UTF-8`. The image includes ripgrep,
  fzf, git-delta, less, man-db, nano, vim, dnsutils, inotify-tools and
  python3 (the standard library, without pip or venv).
- Native code compiles without installing anything: `build-essential` (gcc, g++,
  make and the linker), `pkg-config` and `libssl-dev` (the OpenSSL headers and
  library). Language toolchains such as Rust are not included.
- Installers can use xz-utils, zip, unzip, wget and gnupg2. The sudo package
  is installed without granting `bun` passwordless root access.
- `docker` is the worker's own client and talks to the worker's private engine,
  never to the Docker host.
- `bubblewrap` (`bwrap`) and `socat` are what Claude's
  [command sandbox](#command-sandbox) needs.

All of these tools are available in login shells too: in terminals, in the shells
agents start, in the test commands of a pipeline (`bash -lc`) and in SSH sessions.
Debian's `/etc/profile` replaces `PATH` in every `sh` and `bash` login shell, which
would drop `/opt/engine` (Docker), `/usr/sbin` and `/sbin`. The image therefore
writes its own `PATH` to `/etc/profile.d/ork-worker.sh`. An SSH session starts without
the image's environment, so the file also sets, where they are missing, the other
variables these tools need: `DOCKER_HOST`, `PLAYWRIGHT_BROWSERS_PATH`,
`STARSHIP_CONFIG`, `MISE_SELF_UPDATE_AVAILABLE` and the locale. A `zsh` login shell
reads the file too, but keeps the `PATH` it inherits when that has every folder of
the image. Otherwise it gets the image's `PATH`, after any other entries it inherited.
To add a folder for the whole worker, change `ENV PATH` in the
[Dockerfile](../../docker/portable/Dockerfile): the file is generated from it.

`bun` cannot install system packages. When a project needs one that the image
lacks, the owner of the Docker host can add it to the running worker from that
host. Replace `PACKAGE` with the Debian package name:

```sh
docker exec --user root --env HOME=/root ork-worker sh -c \
  'apt-get update && apt-get install -y --no-install-recommends "$@"' sh PACKAGE
```

This is a stopgap. The package lives in the container, not on the home volume,
so it survives a restart but not a new container. An update that replaces the
container, from `ork-worker update` or the helper, removes it, and so does a
change of [limits](#worker-limits). Install the package again afterwards.

### Command sandbox

Claude can run its shell commands in a sandbox, which on Linux is
bubblewrap with a `socat` bridge for its proxy. Orkestrator asks for it on
read-only turns and where a session's execution policy sets
`sandbox: "provider"`; other sessions run their commands without it. It starts
inside a portable worker, and it needs no setting beyond those the worker itself
runs with:

| Settings of the worker's container | The worker's own check | `bwrap` |
| --- | --- | --- |
| Standard: the [documented run command](#limit-access-before-signing-in) under Docker's default seccomp profile | refused, no user namespace | refused, no user namespace |
| The image's seccomp profile, without `systempaths=unconfined` | refused, its child container cannot mount `/proc` | starts, but cannot mount `/proc` |
| Relaxed: that profile and `systempaths=unconfined` | passes | starts, with a second user namespace inside it, as Claude's helper needs |

This was seen on 2026-12-30 with Docker 29.9.2 on Linux (amd64, no
AppArmor): each time both were refused for the same reason, or both passed.
bubblewrap needs the same namespaces and mounts as the private engine, so a
host that can run a worker is expected to run the sandbox as well. Where the
standard sandbox lets a worker run, that should need no exception either, but
no such host was at hand to confirm it. Do not relax a container further to
get the sandbox: the backend checks whether it can start
([how](coordinator.md#claudes-sandbox-on-linux)) and runs read-only turns
without it where it cannot.

This is about sessions that run on the worker itself. A container environment
on the worker uses the development image, which has neither program: there
[the container is the sandbox](coordinator.md#claudes-sandbox-on-linux).

### GitHub access

A fresh pairing has no GitHub access. Only enable it on a host you trust.
**Anyone with admin access to the Docker host can read the token and use
its permissions.** Code running as the worker user can also read it.
Use only the repository permissions your work needs.

On the command node, open **Settings → Machines**, select the paired
worker and find **GitHub access**. Once access is on and synced, the section
shows one line with an **Edit** button; while it is off, pending or failing it
shows the sync state and every option. Credential sharing starts off for each
worker, and it is the only way a worker gets GitHub access: the worker
refuses `start_github_cli_login` for every caller, so a workspace grant
cannot sign it in behind the command node's back or replace the login the
command node manages and revokes.

**Trust this host with GitHub access** enables credential transfer. Choose
**Command node** (the default) to follow its selected GitHub CLI login or
saved token, or **Dedicated token** to use a separate personal access token
(for example one limited to specific repositories). Confirm with **Trust
host and share**. The command node saves the choice per installation in its
sensitive machine registry (`NodeRecord.workerGitHub`). Only the dedicated
option stores a token in that record. The machine list exposes just the
choice and sync state. A stored choice that no longer reads fails closed as
a pending removal. Changes to the selected command credential are checked on
settings sync, reconnect and heartbeat. Only a definite answer that the
command node has no credential clears the worker copy; a failed lookup
(a `gh` timeout, for example) reports a failed sync and leaves the worker as
it was. Check Settings for a pending or failed sync.

Credential transfer uses a private POST on the authenticated paired HTTPS
link. The worker checks the attached controller, installation and backend
generation before issuing a short-lived, single-use transfer grant. The
grant answer also says whether a transferred login is still present, so a
heartbeat notices a login the worker lost without a new link or generation
and sends it again; an unchanged, present login is not resent.
Ordinary commands and the HTTP relay still refuse GitHub token setters.
A fresh pairing clears the worker login.
A saved transfer choice can sync again for the same installation ID.
It does not travel in a command handover.

The worker keeps the login in its owner-only `worker-github/` directory on
the volume: `hosts.yml` for `gh`, `owner.json` naming the command node that
transferred it, and `gitconfig`, which adds a github.com credential helper and
SSH-to-HTTPS rewrites. Every process the worker starts reads the directory
through `GH_CONFIG_DIR` and a Git `include.path`. `gitconfig` is empty while
no login is transferred, so an untrusted worker keeps its own SSH remotes and
credential helpers, and they return after removal. Local Git and `gh` use the
login for fetch, push and pipeline pull request work, including creation,
checks and conflict resolution. **Share with containers** is separate and
off by default in Settings. When copying a github.com project to an
untrusted worker, the copy dialog offers the same per-worker setting with
container sharing preselected. **Trust host and copy** saves it and waits
for sync before cloning. **Copy without sharing** tries the clone without
granting access. Manage or revoke either choice in Settings → Machines.
Turn sharing on for private container clones, pushes and pull
request steps. It selects the worker's `host-cli` container credential. Every
agent in those containers can read the token. See [GitHub CLI](github-cli.md)
for container delivery and credential selection.

To revoke, choose **Edit** if the section shows its one-line summary, then turn
off the trust switch and confirm **Remove GitHub access**.
If the worker is offline, the command node keeps the removal pending until
the worker confirms it on a later sync. Whenever sharing stops (a removal,
or a replacement for local use only), the worker first commits container
sharing `none` with a new delivery intent, then changes the live login, so a
failure part way still withdraws the token from containers (delivery replays
the intent on startup) and the unconfirmed removal is retried. Running
containers update in the background and stopped ones reconcile on start.

A worker can have several attached command nodes. A login belongs to the one
that transferred it (the latest transfer wins): another command node's
removal, or detaching another command node, leaves it in place. Detaching
the owner clears it. That cleanup runs on every detach request, retries
included, and at startup, so a failed clear is finished later. Removal cannot
recall copies already taken or invalidate the token on GitHub. Revoke the
token or authorization on GitHub if exposure is possible.

### Provider sign-in and other credentials

After pairing, open **Settings** on the command node, select the worker in
the machine picker and open the provider’s page. Check the machine name
before entering a key. The selected worker signs in just like another leaf.
Pairing alone never copies the command node’s provider logins. No terminal
or browser on the worker host is needed.

**Only use credentials you trust this host to hold.** The worker is the
outer container. Its home and backend data live on the `/home/bun` volume.
An administrator of the Docker host or code running as the worker user can
read credentials there or intercept them in use. Protect backups too.
Use separate, narrowly scoped accounts when possible.

| Provider | In the client | On the worker |
| --- | --- | --- |
| Claude | Sign in again or add an account, open the link and paste the returned code. | Claude writes its login to the host or added account home. |
| Codex | Add an account and enter the displayed device code in the browser. | Codex writes its login to the added account home. |
| Grok Build | Open the verification page and confirm the displayed code. | Grok polls for approval and saves its login in its home. |
| Cursor | Open the link and approve in the browser, or save an API key. | The SDK login or saved key lives in the worker’s application data. |
| OpenCode | Choose Provider sign-in, then a headless method or provider key. | OpenCode stores it in its host database and updates the container hand-off file. |
| Pi | Choose a provider ID and follow its device or paste-back instructions, or save a key. | Pi’s SDK updates the provider entry in `~/.pi/agent/auth.json`. |
| Antigravity | Open the link and paste the authorization code. | The CLI uses its own keyring or fallback file. This platform supports local environments only. |

Make an added Claude or Codex account active to use it for new launches.
Return to the same Settings page to see a pending browser step. For OpenCode,
a browser method that requires a callback on the worker’s localhost will
not work in a remote browser. Choose a device or paste-back method when
offered. For providers without a compatible flow, use a supported key.
Pi's `openai` and `google-ai-ultra` sign-ins end on an address on the worker
that will not load in your browser; paste that whole address back. Pi keys
are saved as literal text. Pi key setups that ask for more than one value
(Amazon Bedrock, Cloudflare, Google Vertex) are refused in Settings; use
`/login` in a Pi terminal tab. Grok and Pi sign-in from Settings is refused
when `GROK_HOME` or `PI_CODING_AGENT_DIR` moves the store away from the one
new containers are staged from. Cancelling waits for the sign-in to stop: if
the provider had already saved the login, Settings reports it as saved.
These limitations also apply to ordinary leaves.

Local launches use the worker’s selected account or provider store. New
containers receive the usual [provider inputs](container-lifecycle.md)
for enabled platforms, subject to the same sharing and isolation settings
and refresh-token restrictions as on a normal leaf. A configured key and
a browser login can be separate sources. See [agent accounts](agent-accounts.md).

Select the worker when connecting **Linear** or saving a connection. The
Linear integration uses its own stored key. [Saved connections](agent-credentials.md)
use the worker’s vault (normally owner-only files on a headless worker).
Agents still need a scoped grant to use a saved connection. Approving a
manual value sends it to the worker. Neither the Linear key nor the saved
connections are automatically handed to agents as environment variables.

**To remove access**, sign out on that machine’s provider page or clear
the saved key. Signing out of the worker's own Claude or Codex login starts a
new login generation before it reports success, so a container hand-off
already queued with the old login is not delivered. Switch away from an added account before removing it.
For Pi and OpenCode remove each provider separately. Disconnect Linear,
revoke grants and delete saved connections separately. Any other credential
source, including an environment variable, can still authenticate a new
launch. Unpairing does not erase the volume. Sign-out stops new launches
using that credential but cannot recall copies already delivered. Revoke
exposed credentials at the issuer.

## Diagnose a failed environment

Open the environment and read **Setup output** above **Retry setup** and
**Skip setup**. The last lines include the failed step and exit code when
a setup command ran. Check the project configuration and fix the failing
step before retrying. Treat the output as sensitive.

- **Container environments** clone again inside the container, normally
  over HTTPS, with interactive Git prompts disabled. A successful project
  copy to the worker does not establish access inside the container. Check
  the repository URL and anonymous read access. An authentication error
  alone does not establish that a repository is private.
- **Local environments** create a worktree from the worker’s checkout.
  Fetching branches, submodules or private dependencies may still require
  access. Neither environment has GitHub credentials unless the command node
  trusts this host with them ([GitHub access](#github-access)); a container
  also needs **Share with containers**. Otherwise use a public repository or
  a machine with access. A short-lived
  development token approved for a requested command applies only to that
  grant. It does not authenticate automatic clones or setup.

On the Docker host, run `docker logs ork-worker`. The backend writes to
the container’s standard streams. Look for the environment ID and
`setup.failed` or `lifecycle.failed`. Setup command failures include a step
number, a recognized command name when available and the exit code. The
log omits command arguments and terminal contents.

### `bun install` fails with EACCES

Worker images up to 2.43.5-beta left a root-owned Bun cache in the home
volume. Local setup then stops with
`cannot write files to cache directory "/home/bun/.bun/install/cache/": EACCES`.

1. When the worker is idle, run `ork-worker update` on the Docker host. For
   a manual installation, replace the container with a newer image on the same
   volume ([outer image change](#restart-update-and-retire)). The machine's
   **Updates** controls include this fix only with the
   [update helper](#update-helper) on. Otherwise they change only the backend.
2. If `ork-worker` prints a new code, save it on the existing machine under
   **Address and connection**. A worker that already saved its access
   reconnects by itself.
3. Open the failed environment and choose **Retry setup**. It does not need
   to be recreated.

Each start checks the cache before the backend launches. The highest
root-owned directory among `~/.bun`, `~/.bun/install` and
`~/.bun/install/cache` is renamed in place, for example to
`~/.bun.root-owned-<id>`, and Bun creates a new cache on the next install.
`docker logs ork-worker` reports the exact path. The worker stays unprivileged
and nothing else in the home changes.

Only a root-owned tree that holds nothing beside the cache is moved. An
unwritable cache in any other layout stays where it is: one behind a symbolic
link, beside other files, or with files of another user. The log then says
`Left the unwritable Bun cache … alone` and why. Inspect the named path as
root, correct its owner or move the other files out, then restart the worker.

The old copy (about 35 MB) is unused, and `bun` cannot delete it. To reclaim
the space, find the path that this worker logged and look inside it on the
Docker host:

```sh
docker logs ork-worker 2>&1 | grep 'Moved a root-owned Bun cache aside to'
aside='<the exact path from that line>'
docker exec ork-worker find "$aside" -maxdepth 3
```

It should hold only the cache: `install/cache`, `cache` or the cached packages
themselves, depending on which directory was renamed. If so, delete that one
path:

```sh
docker exec --user root ork-worker rm -rf -- "$aside"
```

Do not use a wildcard, which could match your own files. If the log line is
gone, for example after another image update, leave the copy in place.

### Automatic naming and deletion

For `rename.failed` or `rename.still-failing`, check the reported action.
Automatic naming uses the worker’s active Codex account, including for
container environments. Check that the signed-in account is active on the
worker. Pending renames retry in the background while the environment is
running. Give the environment a name manually if the worker should stay
signed out. For a `claude-tmux`
deletion failure, check the reported session, socket or workspace access
issue before retrying deletion.

## Restart, update and retire

| Event | What to do |
| --- | --- |
| Remote Orkestrator update | Use the machine's normal [Updates](host-updates.md) controls, preferably when idle. The launcher restarts the backend only. Tailscale, the pairing token and private engine stay up. With the [update helper](#update-helper) on, the same controls do the [full update](#full-update) instead. Reapprove temporary grants as needed. |
| Outer container stopped or restarted, or host rebooted | Run `ork-worker`. For a manual installation run `docker start ork-worker`. The worker returns with the same Tailscale device, address and pairing token, and the command node reconnects. Container environments that were running stay stopped unless `ork-worker` itself stopped them for an update, a limits change or a reset. |
| Outer image change | Use [`ork-worker update`](#full-update) for Docker, Tailscale, OS or bundled Bun changes. It also updates the backend and the command. For a manual installation stop the old container and replace it using the same dedicated volume. Only the first replacement of an image without saved access needs a new sign-in and pairing. Each boot records the new image's Bun in `service.json`, so the updater checks releases against the runtime that actually runs them. Never run two installations on one volume. |
| Retirement or suspected compromise | Withdraw tailnet access and remove the device from the admin console. On a host that you keep, run [`ork-worker reset`](#reset-access). Revoke all exposed credentials at their issuers. Forget the worker on the controller and stop the container. Treat retained volumes and copies as sensitive. |

The home volume keeps the installation ID, projects, backend releases and
nested engine data. A container start seeds the bundled release only for an
empty installation. Activating it over an older one is a step of
`ork-worker update`. The standalone updater requires the CLI package's
`dist/portable-worker-v1` compatibility marker before activating a release.
That marker is a feature check. It offers no protection against a malicious
host. The launcher retains its normal failed-boot rollback behavior.

The worker is an ordinary device in your tailnet, not an
[ephemeral](https://tailscale.com/docs/features/ephemeral-nodes) one, so it
stays listed while the host is off. If the device is removed or its key
expires, `ork-worker` asks for a new sign-in. The pairing stays valid, but save
the address again if it changed.

## Offline verification

To exercise the installer, terminal prompts, relaunch, diagnostics, the
`ork-worker ssh` switch and status query, `worker-login` argument handling,
full updates and reset against a fake Docker client and fake Tailscale, run
`mise run test:logged -- --name worker-shell --show-output -- sh tests/unit/portable-worker/check.sh`
(append `setup`, `setup-relaxed`, `setup-options`, `updates`,
`update-channels`, `rollbacks`, `failures`, `interruptions`, `helper`,
`helper-requests`, `helper-failures`, `helper-recovery`, `helper-releases` or
`helper-interruptions` for one part, and then `dash` or `bash` to run it under
this shell instead of `/bin/sh`). The fixture's own commands, such as the fake
`docker`, run under dash where it is installed, because they start thousands of
times. The test suite runs the parts from
`tests/unit/portable-worker*.integration.test.ts`, several files so that they can
go side by side, and stops one that has been silent for a minute or has run for
two and a half. One that has not ended 25 seconds after that is killed. After it
stopped one, the rest of that file gets only what is left of four and a half
minutes, so that a rerun of the file can still end with a verdict. The
output of a failed check ends with the step that failed, and names the round of
one that kills. The suite
runs every part that kills processes under both shells and without a terminal:
`sh` is dash on Debian, Ubuntu and in the worker image. A host
without dash or ShellCheck skips those tests. There, run
`mise run test:logged -- --name worker-shell-container -- sh tests/unit/portable-worker/in-container.sh`,
which needs only Docker and runs all of these files with both installed.
`check.sh` also kills `ork-worker` around
every Docker call of an update (also in relaxed mode), a limits change and a
reset, and checks that the next run recovers to one worker with the command and
seccomp policy of its image, and that no start had another SSH setting than the
saved one. The helper parts cover its settings, hostile requests, the lock
against the host command, stop and restart, its own replacement, which release
it installs, withdrawn and hanging preparations, and a kill around every Docker
call of an update that it runs.

From a checkout with the built image, run
`mise run test:logged -- --name portable-smoke -- bash docker/portable/smoke.sh ork-worker:local`.
It uses disposable containers with networking disabled and, but for the
command sandbox check below, the standard sandbox. It runs a local mise setup
offline, checks interactive zsh and trust isolation, checks the tools and locale, and launches Chromium as
`bun`. It opens `bash`, `sh` and `zsh` login shells, with and without the image's
environment, and names any folder of the image's `PATH`, or variable its tools
need, that one of them lost.
It compiles, links and runs small C, C++ and OpenSSL programs, and names
a build tool that is missing. It also checks the profile against its baseline,
probe diagnostics, refusal before setup, offline Tailscale and its SSH switch, pairing and replay,
leaf status, the standalone updater, launcher restart, the Bun record after
an image change, the same token after reseeding the worker on the same home,
and its rejection after a reset. A second container runs `start` past preflight with only
the nested engine replaced by shims, and checks that losing a supervised
service, or a stop request, ends the session and stops the backend and
Tailscale. It runs on a fresh home volume and on one with a root-owned Bun
cache. After a start and a restart on each, a real `bun install` of a local
package must write to the cache as `bun`. Homes with other layouts (links,
other files or owners) must stay unchanged, with the reason in the log. Two
more containers in turn check that a made-up offline Tailscale login, the SSH
choice and the token survive a new container, that an SSH choice made while
stopped is in force at the next start, that a slow or once failing Tailscale
keeps its sign-in, and that damaged, linked or exposed files are discarded.
Another activates the bundled release over an older one, restores it, lets the
real launcher reject a release that does not start, and retries that release
after its files were damaged. One more freezes a step at the moment
it holds the activation lock, kills it there, makes the lock name PID 1 and
recovers in new containers. PID 1 is alive in every container, so the ordinary
reclaim of a dead holder's lock cannot hide a broken recovery. After these, one
container runs the worker's own check and then, where that passes, a small
[command sandbox](#command-sandbox) under the same settings: it must keep a
file outside its folder unwritten, nest a second user namespace and reach a
`socat` socket. If a worker can run and the sandbox cannot, the test fails. On
a host whose standard sandbox refuses a worker, set `ACCEPT_RELAXED=1` to
consent to relaxed mode for that container. On a host that refuses a worker in
every mode tried, `SANDBOX_OPTIONAL=1` reports `NOT CHECKED` instead of failing.
That takes two signs of a refusal: the worker's own check names denied
namespaces or a denied `/proc` mount, and plain `unshare` is refused under the
same settings. Any other failure, such as a timeout, a private engine that does
not start, a failed image import or a profile that Docker rejects, fails the
test whatever is set. The publish workflow sets both variables, because a hosted
runner may refuse nesting, and then shows `NOT CHECKED` as a warning on the
run's page. The smoke test
also checks the helper's files, and that the helper refuses to run without
Docker. A successful nested environment, a live tailnet and an update between
two published releases still require a suitable test host. So does Tailscale SSH beyond the
offline preference switch: an authorized `bun` session over the tailnet, the
rejection of a user the policy does not allow, and new connections failing
after `ork-worker ssh off`.

`bash docker/portable/helper-live.sh ork-worker:local` runs the update helper
with a real Docker engine and is not part of any suite. It pushes made-up
releases of that image to a registry on loopback, under names of its own, and
drives one disposable worker without a tailnet through its backend: an update,
a release that does not start, a refused quick repeat, a cancel, a helper
killed mid-update, a host run at the same time, stop and restart, and
`helper off`. It removes what it created. On a host whose standard sandbox
check fails, `ACCEPT_RELAXED=1` consents to relaxed mode for that worker.

### Live checks still needed

Not yet run on a real tailnet or between two published releases. Use a
disposable worker, and repeat the first two on an arm64 host. Replacing the
container and starting its environments again was checked once with a real
nested engine (amd64, relaxed mode, two restricted environments): the one that
ran came back behind its egress gateway with its files, and the stopped one
stayed stopped.

1. On a worker from a release without saved access, run `ork-worker update` in
   a terminal. It says that one last sign-in and pairing is needed, and the
   command node connects afterwards.
2. Start one container environment, leave a second one stopped, and run
   `ork-worker update` once a newer release is on the worker's channel. No
   sign-in link or code appears, the Tailscale name and address stay the same,
   and the command node reconnects by itself. The first environment runs again
   and the second stays stopped.
3. Reboot the Docker host and run `ork-worker`: same device, address and
   pairing. Repeat with `ork-worker ssh on` saved, and connect over SSH.
4. Press Ctrl-C while an update waits for the backend, then run `ork-worker`.
   One worker runs and the command node reconnects.
5. Run `ork-worker reset`. The command node's saved token is refused, and
   projects and provider sign-ins are still there.
6. With `ork-worker helper on`, update a paired worker between two published
   releases from **Settings → Machines → Updates**. Repeat the turning on and
   one update with Docker Desktop on macOS, where the socket and the file
   owners differ, and on arm64. With rootless Docker only the turning on and
   off was checked, so an update there is still open too.
