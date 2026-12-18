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

- **AI logins** stay separate. There is no provider proxy or forwarding of
  the trusted machine's provider login. Normal [command node](command-nodes.md)
  settings and usage sharing can expose account metadata such as email
  addresses. Provider key setters, saved connections, GitHub tokens and the
  Linear key never reach a worker: the command node refuses them on the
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
  access. Neither environment inherits GitHub credentials from the paired
  machine. Use a public repository or a machine with access. A short-lived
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
| Outer container stopped or restarted | Run `docker start ork-worker` if stopped, then `worker-login` again. On the existing machine under **Address and connection**, save the new Serve address and fresh code together. The controller checks the installation ID. |
| Outer image change | Rebuild for Docker, Tailscale, OS or bundled Bun changes. Stop the old container and replace it using the same dedicated volume, then sign in and pair again. Each boot records the new image's Bun in `service.json`, so the updater checks releases against the runtime that actually runs them. Never run two installations on one volume. |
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
