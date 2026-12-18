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
For a worker that is already added (after a restart or update), open that
machine instead and save the address and code together as its **Connection
token** under **Address and connection**: adding it again spends the code and
is refused. The code works once for two minutes. To get a new code or start
again later, run just this.

```sh
ork-worker
```

The command is installed at `~/.local/bin/ork-worker`. Use that path in the
current shell if needed. If the command is off PATH, the installer appends a
PATH entry to `~/.zshrc`, or for Bash to `~/.bashrc` and to the login profile
Bash reads (`~/.bash_profile` or `~/.bash_login` when one exists, otherwise
`~/.profile`). If a different `ork-worker` comes first on PATH, the installer
says so and names the installed path to run instead.
Rerun the installer to refresh the command itself.

Only one `ork-worker` run works on an installation at a time. A second run
started meanwhile exits at once without touching Docker or issuing a code.
A lock left by a run that no longer exists is replaced automatically.

- `ork-worker doctor` prints the same pasteable diagnostics as a failed
  launch. Share only the delimited block. Unrecognized log lines are filtered.
- `ork-worker stop` shuts down the container and keeps its home. After
  restarting, pair the existing machine under **Address and connection**.
- `ork-worker update` pulls the newest published worker release **including
  prereleases**, checks it under the saved sandbox, and replaces the container
  on the same volume. The old container is kept aside, stopped, until the new
  one boots; if it does not, the old container and its digest are restored.
  The two never run on the volume together. Run it when idle. The retained
  backend has its [own updater](#restart-update-and-retire).

Setup and update pull the `release` tag from
`ghcr.io/orkestrator-ai/orkestrator-v2-worker`. Before that tag exists, setup
uses `2.42.1-beta`. An update will not roll back to that bootstrap image.
The command verifies the SHA-256 digest reported by Docker's pull against
the local image store. This trusts the site and registry. To select a digest
independently, follow the manual reference below.

The private directory `~/.config/ork-worker/` holds the digest, sandbox mode,
installation label, limits (2 CPUs or 1 on a single-CPU engine, 4 GiB RAM,
4096 processes), last probe results and, for relaxed mode, `seccomp.json`.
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
   trusted command node to connect to that tag over TCP 443. Give the tag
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
The worker holds the token in a private file on tmpfs. The token grants full
access to this worker for this boot. Minting another code does not revoke
existing sessions. The worker cannot register machines or accept a command
handover. A pairing code is never imported or handed over as a saved
credential, and a handed-over worker session is attached only to a saved
record on the same Tailscale address it was paired on.

The worker's volume must hold no command registry: no registered machines, no
pending handover and no forgotten machine whose detach is still pending. A
backend that finds one refuses to start before its gateway opens, and a
portable backend never opens an outgoing node link or retries a detach.

## Work and credentials

Create a Docker environment on the worker as usual. Its engine stores its
own images, networks and volumes. Start with a disposable public project
and check the restricted environment actually starts before sending data.

### GitHub access

A fresh pairing has no GitHub access. Only enable it on a host you trust.
**Anyone with admin access to the Docker host can read the token and use
its permissions.** Code running as the worker user can also read it.
Use only the repository permissions your work needs.

On the command node, open **Settings → Machines**, select the paired
worker and find **GitHub access**. Credential sharing starts off for each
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
Ordinary commands and the HTTP relay still refuse token setters.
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
off by default. Turn it on for private container clones, pushes and pull
request steps. It selects the worker's `host-cli` container credential. Every
agent in those containers can read the token. See [GitHub CLI](github-cli.md)
for container delivery and credential selection.

To revoke, turn off the trust switch and confirm **Remove GitHub access**.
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

### Other credentials

- **AI logins** stay separate. There is no provider proxy or forwarding of
  the trusted machine's provider login. Normal [command node](command-nodes.md)
  settings and usage sharing can expose account metadata such as email
  addresses. The command node refuses provider key setters, saved
  connections, ordinary GitHub token setters and the Linear key on the
  paired link and in its HTTP relay (single, batched and compressed calls),
  and the worker refuses them again for every caller, including a direct
  workspace grant. The Linear connect dialog does not offer a worker.
  Only use a worker's own
  provider login if the provider permits that use and the operator may see
  it. Such logins can persist on the volume. Otherwise leave it signed out.
- **Development tokens** can be entered manually in a requested credential
  approval on the trusted machine. Choose a temporary value, short lifetime
  and minimal use count. The supported command bindings are `GH_TOKEN`,
  `GITHUB_TOKEN`, `GITLAB_TOKEN`, `NPM_TOKEN` and `DEV_*`. HTTP grants are
  limited to `api.github.com`, `gitlab.com` and `registry.npmjs.org`.
  Saved connections cannot be transferred through this flow. See
  [agent credentials](agent-credentials.md) for revocation.
- **Every approval sends the value to the worker.** A hostile worker can
  lie about a request or retain a copy. The checks reject recognizable key
  formats but cannot classify arbitrary strings. Never put provider secrets
  in a development grant, prompt, terminal, project config or repository.
  Grant expiry, revocation and a backend restart stop further managed use.
  Revoke the underlying token at its issuer if exposure is possible.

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

For `rename.failed` or `rename.still-failing`, check the reported action.
Automatic naming uses Codex on the worker. Give the environment a name
manually if the worker should stay signed out. For a `claude-tmux`
deletion failure, check the reported session, socket or workspace access
issue before retrying deletion.

## Restart, update and retire

| Event | What to do |
| --- | --- |
| Remote Orkestrator update | Use the machine's normal [Updates](host-updates.md) controls, preferably when idle. The launcher restarts the backend only. Tailscale, the boot token and private engine stay up. Reapprove temporary grants as needed. |
| Outer container stopped or restarted | Run `ork-worker`. For a manual installation run `docker start ork-worker` if stopped, then `worker-login` again. On the existing machine under **Address and connection**, save the new Serve address and fresh code together. The controller checks the installation ID. |
| Outer image change | Use `ork-worker update` for Docker, Tailscale, OS or bundled Bun changes. For a manual installation stop the old container and replace it using the same dedicated volume, then sign in and pair again. Each boot records the new image's Bun in `service.json`, so the updater checks releases against the runtime that actually runs them. Never run two installations on one volume. |
| Retirement or suspected compromise | Withdraw tailnet access and remove the device from the admin console. Revoke all exposed credentials at their issuers. Forget the worker on the controller and stop the container. Treat retained volumes and copies as sensitive. |

The home volume keeps the installation ID, projects, backend releases and
nested engine data. A new container seeds the bundled release only for an
empty installation. The standalone updater requires the CLI package's
`dist/portable-worker-v1` compatibility marker before activating a release.
That marker is a feature check. It offers no protection against a malicious
host. The launcher retains its normal failed-boot rollback behavior.

[Tailscale ephemeral state](https://tailscale.com/docs/features/ephemeral-nodes)
and the gateway credential are recreated at every outer start. A stopped host
cannot renew either automatically. Inspect the admin console after an
unclean stop, since removal may be delayed.

## Offline verification

To exercise the installer, terminal prompts, relaunch and diagnostics against
a fake Docker client, run
`mise run test:logged -- --name worker-shell --show-output -- sh tests/unit/portable-worker/check.sh`.

From a checkout with the built image, run
`mise run test:logged -- --name portable-smoke -- bash docker/portable/smoke.sh ork-worker:local`.
It uses a disposable container with networking disabled and the standard
sandbox. It checks the profile against its baseline, probe diagnostics,
refusal before setup, offline Tailscale, pairing and replay,
leaf status, the standalone updater, launcher restart, the Bun record after
an image change, and rejection of the old token after reseeding the worker
on the same home. A second container runs `start` past preflight with only
the nested engine replaced by shims, and checks that losing a supervised
service, or a stop request, ends the session and stops the backend and
Tailscale. A successful nested environment, live tailnet and real release
upgrade still require a suitable test host.
