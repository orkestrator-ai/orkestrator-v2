# Agent Capabilities follow-ups

## Task analysis

Analysed 2026-11-19 against `main` at `fb2c01e83`; updated 2026-11-22 against `main` at `dd1391427`; updated 2026-11-26 against `main` at `8950e12e2`; updated 2026-12-06 against `main` at `5124c9a58`. Created by the Agent Capabilities build ([agent-capabilities-management.md](../../architecture/agent-capabilities-management.md)).

### Tasks

1. **Live provider conformance for capability installs**: done for Claude Code 2.1.326, Codex 0.169.0, OpenCode 2.3.1, Grok Build 1.0.88 (`grok inspect --json`) and the Pi SDK 1.5.2 (2026-11-19), and for the Cursor SDK 1.4.1 in an authenticated `dev:test` run (2026-11-22). See [Assumptions and decisions](#assumptions-and-decisions).
2. **Isolated provider homes for exclusive session selections**: done for Claude through session-private delivery (2026-11-19), for Pi skills through the SDK's per-session `additionalSkillPaths` (2026-11-26) and for Pi prompt templates through `additionalPromptTemplatePaths` (2026-12-06, Pi SDK 1.8.0; see [Task 2: Pi prompt templates per session](#task-2-pi-prompt-templates-per-session)); open for Grok: Grok Build 1.0.100 documents a per-session `_meta.pluginDirs` on `session/new`, not built yet (see [Task 2: Grok through per-session plugin directories](#task-2-grok-through-per-session-plugin-directories)); Codex 0.173.0, the Cursor SDK 1.5.3 and OpenCode 2.4.4 remain blocked (re-checked 2026-12-06: no per-session channel; see [Tasks 2, 6 and 8: per-session channels in the pins (re-checked 2026-12-06)](#tasks-2-6-and-8-per-session-channels-in-the-pins-re-checked-2026-12-06)).
3. **Merge for local changes**: done (2026-11-19; see [Assumptions and decisions](#assumptions-and-decisions)).
4. **Package registries and signed team manifests**: done (2026-11-19; with lockfile format 2 for mixed revisions; see [Assumptions and decisions](#assumptions-and-decisions)).
5. **Command-node handover of capability state**: done (2026-11-19; with leaf launch authority; see [Assumptions and decisions](#assumptions-and-decisions)).
6. **Native plugin lifecycle beyond Claude**: Codex enablement done (2026-11-19), and Claude managed installs restored from immutable artifacts; OpenCode and Pi remain blocked (structured unsupported reasons; re-checked 2026-12-06: OpenCode 2.4.4 has no plugin install or enable route, and Pi extensions would still run inside the bridge process); open for Grok (depends on task 2's Grok item: Grok Build 1.0.100's per-session `_meta.pluginDirs` is the safe channel, its machine-wide `grok plugin install` is not used). See [Tasks 2, 6 and 8: per-session channels in the pins (re-checked 2026-12-06)](#tasks-2-6-and-8-per-session-channels-in-the-pins-re-checked-2026-12-06).
7. **Container delivery through portable inputs**: done (2026-11-19; with project delivery into local worktrees and added-account verification; see [Assumptions and decisions](#assumptions-and-decisions)).
8. **Runtime proof (`load-confirmed`, `observed-in-use`)**: done for Claude sessions and Grok's machine listing (2026-11-19), `load-confirmed` for Pi sessions' private skills (2026-11-26) and private prompt templates (2026-12-06; Pi has no skill tool, so no `observed-in-use`); Codex 0.173.0, the Cursor SDK 1.5.3 and OpenCode 2.4.4 blocked (re-checked 2026-12-06: none reports which session-owned skill bytes a session loaded); open for Grok (depends on task 2's Grok item). See [Assumptions and decisions](#assumptions-and-decisions).
9. **Running work keeps shared deliveries frozen**: done (2026-11-19). See [Assumptions and decisions](#assumptions-and-decisions).
10. **Qualification on real separate machines**: delivery, offline catch-up and handover done between a Mac and omarchy-hp with isolated backends (2026-11-22, `scripts/qa-capabilities-two-machine.ts`); a leaf launch resolved across two isolated backends (separate processes on one machine) with a fake-model Pi session done (2026-11-26, `scripts/qa-capabilities-leaf-launch.ts`); open: a third machine moving with the handover (depends on an HTTPS route both test backends trust; see [Task 10: a third machine moving with the handover](#task-10-a-third-machine-moving-with-the-handover)), and the run on your real fleet (in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)). See [Assumptions and decisions](#assumptions-and-decisions).

### 1. Live provider conformance for capability installs

**Problem.** The support matrix marks several operations `unqualified` (Codex prompts, Cursor commands, OpenCode commands and agents), and `supported` skill installs are proven by unit and integration tests over real files, not by a pinned provider binary listing the installed skill.

**Context.** `BASELINE_CAPABILITY_SUPPORT` in `packages/protocol/src/capability-resources-support.ts`; the verification ladder stops at `present` without runtime evidence, so nothing claims readiness falsely today. Live runs belong with the batching index in [0031](0031-live-provider-and-platform-qualification.md).

**Investigation.** Each provider's command catalogue (`native-agent-commands.md`) already lists skills for Claude, Codex, Grok and Pi; the session chip records `advertised` evidence from a `ready` catalogue. A conformance spec can install a skill through the executor into an isolated profile's home and assert the catalogue lists it.

**Decisions.**

- **How to qualify.**
  - **One isolated `dev:test` profile spec per provider that installs, reads the catalogue and removes (recommended).**
    - Pros: proves the pinned binary; reuses the agent-testing harness.
    - Cons: needs credentials for the providers that start only signed in.
  - **Unit fixtures of each provider's directory layout only.**
    - Pros: cheap.
    - Cons: proves nothing about loading.

### 2. Isolated provider homes for exclusive session selections

**Problem.** A selection that should reach only one agent (for example Claude only) cannot be enforced where other providers read the same directory; the UI reports `cannot-enforce-without-isolated-home` instead.

**Context.** `planCapabilityLocations` and the shared-location table; Claude and Codex account homes already link shared directories (`agent-accounts/homes.ts`).

**Investigation.** A per-session overlay home (a temporary `CLAUDE_CONFIG_DIR` or `CODEX_HOME` with only the selected skills linked) would make exclusion real, but changes the credential and account-home rules and must preserve the OAuth refresh safeguards. Claude got a per-session inline plugin instead (2026-11-19) and Pi the same staged directory as per-session skill paths (2026-11-26); see [Task 2: Pi through per-session skill paths](#task-2-pi-through-per-session-skill-paths).

**Decisions.**

- **Approach.**
  - **Per-session overlay homes for the providers whose launcher already sets a config directory (recommended).**
    - Pros: real enforcement; no change to the user's own directories.
    - Cons: touches launchers and account-home linking; needs task 1's qualification.
  - **Keep reporting the limitation.**
    - Pros: no risk.
    - Cons: exclusive selections stay advisory.

### 3. Merge for local changes

**Problem.** Local changes can be kept, adopted or replaced, but not merged.

**Context.** `resolveCapabilityDrift` in `apps/backend/src/core/capabilities/service.ts`.

**Investigation.** A three-way merge needs the base revision's bytes, which the artifact cache keeps for the previous five revisions and for older revisions still pinned by a toolkit.

**Decisions.**

- **Merge model.**
  - **Text three-way merge per file, conflicts shown for manual resolution (recommended).**
    - Pros: covers SKILL.md edits, the common case.
    - Cons: binary files cannot merge.
  - **Leave merge to the user's editor.**
    - Pros: nothing to build.
    - Cons: no guided path.

### 4. Package registries and signed team manifests

**Problem.** The `registry` source kind is defined but refused ("No package registry is configured"), and team manifests are not signed.

**Context.** `PackageSource` in `capability-resources.ts`; graph template sharing already has signing keys (`storage/graph-templates.ts`, item 405).

**Investigation.** Reusing the graph-sharing key pair would sign `orkestrator.capabilities.lock.json`.

**Decisions.**

- **Signing.**
  - **Reuse the installation's graph-sharing key pair and trusted keys (recommended).**
    - Pros: one trust model.
    - Cons: the key's scope widens beyond graphs.
  - **A separate capabilities key.**
    - Pros: separate revocation.
    - Cons: a second trust list to manage.

### 5. Command-node handover of capability state

**Problem.** The executor refuses an older epoch, but `handOverCommand` does not yet transfer the `capabilities` store or raise its epoch.

**Context.** `nodes/node-service.ts` (`previewHandover`, `handOverCommand`, `acceptHandover`) and `CapabilityState.epoch`.

**Investigation.** The store and the artifact cache would travel with the handover bundle; the receiving node sets `epoch + 1`.

**Decisions.**

- **Transfer.**
  - **Include the store and referenced artifacts in the handover bundle and bump the epoch on accept (recommended).**
    - Pros: leaves follow the new authority at once; the old one is refused.
    - Cons: larger handover bundles.
  - **Re-import from a Git export after handover.**
    - Pros: no handover change.
    - Cons: loses operations, receipts and drift decisions.

### 6. Native plugin lifecycle beyond Claude

**Problem.** Only Claude marketplace plugins install; Codex, Grok, OpenCode and Pi plugins are discovery only.

**Context.** The OpenCode mirror strips user plugins and the Pi bridge excludes extensions by design (they would run inside the bridge process).

**Investigation.** Codex plugin enablement is a `config.toml` flag that `mcp-management/toml-edit.ts` could edit; the others need bridge changes first.

**Decisions.**

- **Order.**
  - **Codex enablement first, behind task 1's qualification (recommended).**
    - Pros: smallest change with an existing safe editor.
    - Cons: install still happens through Codex.
  - **Bridge plugin loading for OpenCode and Pi.**
    - Pros: full lifecycle.
    - Cons: security review of in-process extensions.

### 7. Container delivery through portable inputs

**Problem.** The executor writes into this machine's provider homes. A container environment receives provider resources only through its staged portable inputs, so a capability added after the container was created reaches it only on a rebuild, and the Capabilities page does not yet show a container's installed revision or offer the refresh.

**Context.** `portable-inputs.ts` stages provider resources and shared skills into containers with bounded copies and withholds credentials; `describeCapabilitySupport` already reports native plugin lifecycles as unsupported in a container.

**Investigation.** The container's inputs revision label (`DOCKER_LABEL_INPUTS_REVISION`) can carry the manifest digest; the environment card can compare it with the environment's current effective manifest and offer the existing rebuild action.

**Decisions.**

- **Delivery.**
  - **Stage the effective manifest's artifacts into the portable inputs and compare digests on the environment card (recommended).**
    - Pros: reuses the bounded staging and the rebuild flow; no writes into a running container.
    - Cons: a change needs a rebuild of the inputs.
  - **Write into running containers with `docker exec`.**
    - Pros: immediate.
    - Cons: a second writer inside the container boundary; conflicts with the in-container firewall and ownership rules.

### 8. Runtime proof

**Problem.** The verification ladder had `load-confirmed` and `observed-in-use` in its vocabulary, but nothing produced them: Test re-read files only, and a catalogue name cannot prove which bytes loaded.

**Context.** `CapabilityPreflight.verify`, the Claude bridge's `system/init` handling (`plugins[]` with directories, `skills[]`), session-private plugins in content-addressed directories (`session-delivery.ts`), and Grok's `grok inspect --json`.

**Investigation.** The pinned Claude Code 2.1.326 reports each loaded plugin's directory in `init`; the session plugin's directory name is a digest of its exact revisions, so a match binds the bytes and the query generation. Grok 1.0.88 lists each discovered skill with its `SKILL.md` path without a login.

**Decisions.**

- **Where the evidence comes from.**
  - **The provider's own report, on a no-touch bridge route (recommended).**
    - Pros: never inferred from what was sent; never touches liveness.
    - Cons: Claude only for per-session evidence.
  - **The command catalogue names.**
    - Pros: available for more providers.
    - Cons: names cannot prove the loaded revision.

### 9. Running work keeps shared deliveries frozen

**Problem.** A write into a shared provider home reached every session of that provider at once, so running work could gain, lose or change a capability mid-task.

**Context.** `planNode` and `CapabilityReconciler.passOnce`; environments persist `agentActivityState` from every activity observer.

**Investigation.** Provider homes are shared per OS user, so freezing them per session is impossible without isolated homes (task 2); holding the write while readers work is the safe equivalent for running work.

**Decisions.**

- **How to protect running work.**
  - **Hold writes at locations a busy provider reads, report Queued until idle, apply the latest revision afterwards (recommended).**
    - Pros: running work never changes; offline-style convergence onto the latest state.
    - Cons: a machine whose agents never go idle delays shared changes.
  - **Apply immediately.**
    - Pros: fastest delivery.
    - Cons: changes running work (plan sections 3.4, 5 and 7).

### 10. Qualification on real separate machines

**Problem.** Multi-machine reconciliation, offline catch-up, unknown outcomes and command-node handover are proven on the in-memory node network and on two backends over loopback, not on separate machines.

**Context.** `tests/capabilities-two-node.integration.test.ts`, `handover.test.ts`, `launch-authority.test.ts`; plan scenarios 4, 5 and 20.

**Investigation.** Needs two enrolled machines (macOS and Linux) running this build; the batching index for live runs is [0031](0031-live-provider-and-platform-qualification.md). The leaf launch needed an agent session on the leaf; a Pi session on a fake OpenAI-compatible model gives one without credentials (2026-11-26). Handover transfers only HTTPS routes to a non-loopback name and SSH routes (`remoteRoutes` in `nodes/node-service.ts`), so a third machine moving with it needs such a route between test backends.

**Decisions.**

- **How to run it.**
  - **A scripted run across the release Linux builder and the Mac (recommended).**
    - Pros: real processes, routes and clocks.
    - Cons: needs both machines on the same build.
  - **More loopback cases.**
    - Pros: automatic.
    - Cons: cannot move routes or separate OS processes.

## Assumptions and decisions

### Task 3: diff3 implementation

- **Options.**
  - **A small in-repo diff3 (`capabilities/merge.ts`) over a bounded Myers diff (chosen).**
    - Pros: no new dependency; pure and unit-tested (clean merge, conflict, identical changes, deletions, CRLF, binary refusal, large rewrites); line-ending and executable-bit rules fit capability files.
    - Cons: ours to maintain; a rewrite past 2,000 edits becomes one conflict instead of a finer merge.
  - **`diff` (jsdiff 8), already in `bun.lock`.**
    - Pros: maintained.
    - Cons: only a transitive dependency of the Pi SDK, so the backend would add it directly; version 8 has no three-way merge, so diff3 chunking would still be ours.
  - **`node-diff3`.**
    - Pros: complete diff3.
    - Cons: a new dependency for about 200 lines of logic.

### Task 3: merge base and scope

- The base is the revision the machine's copy was installed from (the receipt's package digest), read from the artifact cache, which keeps the previous five revisions and older toolkit pins. When it is gone the merge is refused with "keep, adopt or replace instead"; no older base is guessed.
- A merge (and an adoption) covers every open local change to the package on that machine, so a multi-component package is published whole. Two copies of one component that differ (for example `~/.claude/skills` edited one way and `~/.agents/skills` another) are refused until one is kept or replaced.
- Binary files (NUL, or not UTF-8) and conflicted files over 256 KiB changed on both sides are not merged; the dialog offers keep, adopt or replace. MCP server and plugin configuration drift stays keep or replace only.
- A merge always publishes the package's next revision (it already contains the configured revision), never a local variant.

### Task 3: conflict resolution

- **Options.**
  - **Return each conflicted file's base, local and configured text, the marked-up merge and hunk lines; the user edits the resolved text and submits it with the merge's basis digest (chosen).**
    - Pros: the command node re-runs the merge, refuses a moved side or leftover markers, and inspects the result like any authored source (secrets included) before the usual preview and approval.
    - Cons: large conflicted files (over 256 KiB) are not editable in the dialog.
  - **Resolve per hunk with "take local / take configured" buttons only.**
    - Pros: simpler UI.
    - Cons: cannot combine both sides; deletion conflicts need a separate path anyway.

### Task 3: identity when adopting local changes

- **Options.**
  - **The user chooses: the package's next revision, or a separate package (local variant) (chosen).** Next revision is the default for authored packages, a variant for anything with an outside source, following the identity rule (a local variant has its own identity unless explicitly adopted as the next revision).
    - Pros: explicit; Git packages are never rewritten silently.
    - Cons: two flows to explain.
  - **Always the next revision.**
    - Pros: one flow.
    - Cons: silently rewrites a Git or registry package's identity.
- A variant is a new `managed` package with `derivedFrom`; it replaces the original in every setup that selected it, re-keying component choices and exceptions. Its installs carry `takeoverFrom`, and the executor lets it take over only copies the original owns; the original's removal then settles as "another package now manages this item". A leaf on an older build ignores `takeoverFrom` and reports a collision until updated.

### Task 3: divergence from an upstream source

- Adopting or merging into a Git, registry or marketplace package records `diverged` (upstream revision and digest, reason, time) and sets provenance `managed`. Pending proposals made against the replaced revision are deleted so the next check proposes the upstream head again.
- The update checker compares the remote head with the upstream revision (an unchanged upstream is not news), marks the proposal `diverged`, always requires approval and never auto-applies, even for a trusted source. Approving it applies the upstream revision, replacing the local changes, and clears `diverged`.

### Task 5: how the state travels with a handover

- **Options.**
  - **Push the state and its artifacts from the old command node over the handover's own transport before `accept_command_handover`, then install on accept (chosen).**
    - Pros: uses the link the handover already holds (a leaf cannot call its command node); reuses the content-addressed chunked bundle and its digest check; the install runs inside `acceptHandover` after the machines are adopted, so a refused accept (no room, not a controller) installs nothing and the old node can safely stay the authority.
    - Cons: a large state and artifact cache lengthen the handover; a new internal command (`stage_capability_node_handover`).
  - **Carry the state in `accept_command_handover`'s arguments.**
    - Pros: one call.
    - Cons: unbounded request size; the nodes contract would change, and its decode drops undeclared keys on older targets.
  - **Re-import a Git export after the handover.**
    - Pros: no handover change.
    - Cons: loses operations, receipts, drift decisions and the epoch.
- Inspections and import previews stay behind (short-lived; the new authority makes its own). Every artifact the state references and the old node holds travels; one it no longer holds is not required on arrival.
- The receiver's new epoch is `max(bundle epoch, its state epoch, its executor epoch) + 1`, and its own executor moves to it; the old node moves its executor to the bundle epoch + 1 with the target as controller once the target accepted, so even its own executor refuses its stale plans.

### Task 5: crash safety and idempotency

- Every step is keyed by the handover journal's id (`pendingHandover.id`): artifact chunks are content-addressed, the state bundle is staged under the id and digest, and an install already done answers `installed`, so the journal's retry (on restart or a repeated `hand_over_command`) resumes a lost answer without a second epoch.
- The old node is non-authoritative from the first byte sent (`sending`), not only after the accept: otherwise a mutation between export and accept would be lost.
- A transfer that fails on a fresh handover rolls the registry back and clears `sending` (nothing was offered to accept); a failure during the journal's retry keeps the journal, as an accept failure does.
- A target from before capability management may take command only when the state carries nothing (no package, receipt or operation in flight); otherwise the handover is refused with "update it, then hand over again".

### Task 5: what happens to machines and nodes left behind

- Capability authority moves as a whole. Machines the user leaves with the old command node keep what they last applied but receive no new plans (the old node is no longer an authority) until they join the new command node. Splitting authority per machine would need two live epochs, which the single-writer rule forbids.
- A node that handed over stays non-authoritative even when standalone ("manage capabilities from the command node") until command is handed back to it, which installs that node's state again at a higher epoch. Resuming automatically could not prove no machine saw the newer epoch.

### Task 5: leaf launch authority channel

- **Options.**
  - **The leaf emits `node-capability-launch-requested` on its own event stream; the command node, which already follows that stream, resolves, records and answers with `answer_capability_node_launch` (chosen).**
    - Pros: no new credential (links only run command node to leaf); the answer is admitted by the executor's epoch, so a stale or competing controller is ignored; the command node records the launch at once.
    - Cons: launch waits for a round trip (bounded at five seconds, skipped when no command node has been in contact for three heartbeats); the event carries ids and digests of the leaf's managed copies.
  - **Push each leaf a resolution snapshot (setups, packages, receipts) on every reconcile and resolve locally.**
    - Pros: no launch latency; works offline.
    - Cons: the leaf would hold a copy of the authority's state that can be stale at launch, and the launch record reaches the command node only later.
  - **A leaf-to-command-node link.**
    - Pros: a direct call.
    - Cons: the leaf would need a credential for its command node and a route back, which today's attachment does not have.
- The leaf sends its own managed copies (component, location, digest, drifted) so the command node does not observe the leaf again during the launch; the leaf re-checks the required copies against its own bytes when the answer arrives.

### Task 5: when the command node is unreachable

- A cached answer stands in only for the same logical session and target (including template, graph node, worktree and ceiling digest), when under six hours old, from the leaf's current controller and epoch, and when this machine's applied installations (a digest of the executor's applied keys) and the required copies' bytes are unchanged. It is persisted in the leaf's capability store (bounded to 100), so it survives a restart.
- Otherwise the launch fails closed when the last answer said something is required on this machine (or the cached answer for the target had required components), and only warns when not. A leaf that never had an answer does not block: it cannot know whether anything is required, and blocking every launch on a leaf of an unreachable command node would stop users who use no required capabilities.
- A launch resolved from the cache is not recorded on the command node; the leaf's own record names the controller whose answer it used.

### Task 5: launch delivery enforcement

- The resolver's `requiredDelivery` needs one matching observed copy; launch now also requires every machine-wide copy of a required component that the provider reads (its receipts for that provider and revision) to be observed, managed, unchanged and equal to its receipt digest. A copy only other providers read may change without blocking. Worktree and account-scoped copies keep their own rules (`scoped-delivery`).
- The launch record lists exactly the observed copies (`deliveries`: package, component, location, digest).

### Task 5: proof

- In-memory network (real `NodeService`, `NodeLink`, handover journal and capability services; fake `fetch`): transfer and epoch advance, the old controller refused by a leaf and by its own executor, a pending operation resuming on the new authority with only the latest revision, an interrupted transfer abandoned and retried, a lost accept answer recovered without a second epoch, digest and epoch checks on staging, leaf launches answered, recorded and enforced, cache rules and fail-closed behaviour.
- Two real `OrkestratorBackend`s behind real gateways on loopback (`tests/capabilities-two-node.integration.test.ts`): enrolment and delivery, offline leaf catching up with the latest revision only, a leaf launch resolved and recorded over the real event stream, handover to the leaf with epoch 2 and the old controller refused over HTTP. Not covered: a third machine moving with the handover (loopback routes are not handed over) and separate OS processes (`scripts/two-node/harness.ts` could host that as a weekly check).

### Task 4: registry index format and identity

- **Options.**
  - **An Orkestrator JSON index (`orkestrator-capability-registry`, version 1) mapping qualified ids to versions, each naming a Git repository, subpath and full commit, or an HTTPS tarball with its SHA-256 and subpath (chosen).**
    - Pros: every version names immutable content, so the artifact digest a lockfile pins can always be re-fetched and checked; Git versions reuse the safe Git fetch; a static file on any HTTPS host is a registry; bounded and validated in the browser-safe protocol (`capability-registry.ts`).
    - Cons: a new format publishers must produce; no search API, so the Add dialog lists from the whole index (at most 2,000 packages, 2 MiB).
  - **Reuse an existing ecosystem registry (npm, OCI).**
    - Pros: existing tooling and hosting.
    - Cons: install scripts, mutable tags and authentication flows that capability inspection must never run or depend on; a client per ecosystem.
- Identity is `registry:<registryId>/<qualifiedId>` (the `/` replaced the unused `:` separator), so `forbiddenSources` forbids a whole registry with the prefix `registry:<id>/` (or `registry:<id>`). The check runs before any fetch: inspection, update discovery and listing are refused, and a version whose Git repository is forbidden is refused too. The resolver already blocks forbidden packages in setups.
- The revision is the registry version; the artifact digest is the inspected tree's. Republishing a version with different bytes is caught by the lockfile digest on import; update discovery follows only `latest` moving to a new version name.
- Registries are stored in the capabilities store (`settings.registries`, at most 16) through `set_capability_registry`; saving fetches the index once and records the package count or the error, never refusing the save, so a registry that is briefly down can still be configured.
- Registry access is unauthenticated. An index or tarball behind credentials is out of scope (no credential may enter the capabilities store).

### Task 4: tarball extraction

- **Options.**
  - **An in-memory tar reader in `registry.ts` (ustar, pax `path`, GNU long names; gzip through `node:zlib` with `maxOutputLength`) (chosen).**
    - Pros: nothing touches the disk before inspection; the SHA-256 is checked before a byte is unpacked; every entry type other than a regular file or directory (links, devices, FIFOs, unknown types) and every absolute, drive-letter or `..` path refuses the whole archive; size, per-file and entry-count limits apply while reading; the result goes through `validatePackageFiles` like an upload.
    - Cons: ours to maintain; sparse and base-256 size entries are refused rather than read.
  - **The system `tar` binary into a temporary directory, then `readPackageTree`.**
    - Pros: complete format support.
    - Cons: platform-dependent flags for refusing links and absolute paths; extraction writes before anything is checked.
- HTTPS fetches follow redirects by hand (at most three, each https without credentials) and are bounded in size and time (`boundedHttpsGet`); tests inject `fetch`.

### Task 4: manifest signing

- Reuses the graph-sharing key pair and trusted keys (the recommended option above): one trust list, and an untrusted signer can be trusted from the import preview with the same `graph_sharing_key_trust` command graph bundles use. The key's scope now covers capability manifests as well as graphs.
- The signature lives in the lockfile (`signature`: algorithm, key id, public key, intent digest, value) and covers the lockfile as written minus the value, as canonical JSON, plus the SHA-256 of the validated intent. Signing the parsed intent rather than its YAML text keeps comments and formatting free to change; any semantic edit to either file invalidates the signature.
- A signed lockfile is always format 2, so an installation that does not know signatures refuses it instead of importing it unverified.
- **Require signed project manifests** (`settings.requireSignedManifests`, `set_capability_manifest_policy`) applies to every import, pasted or from a project checkout. The preview records its signature status, and the import refuses a preview that was not trusted when the policy is on at import time.

### Task 4: lockfile format 2 and when to write it

- **Options.**
  - **Write format 1 whenever it suffices (one revision per package, unsigned) and format 2 otherwise (chosen).**
    - Pros: teams with installations from before this change keep exchanging ordinary exports; those installations refuse a format 2 file cleanly ("Expected format version 1") instead of misreading it.
    - Cons: two writers (format 2 is the in-memory shape; format 1 is a projection of it in `capabilityLockfileDocument`).
  - **Always write format 2.**
    - Pros: one writer.
    - Cons: every export from this version breaks importing on older installations, even when nothing needs format 2.
- Format 2 lists a package once per (id, artifact digest); each setup names its entry. Import creates a new package at its first entry (export orders the library's current revision first, then earlier ones newest first), keeps the others as earlier revisions with their inventories, and pins each setup's selection to its entry (by digest when two entries share a revision name). A revision the library already keeps, current or earlier, imports as unchanged; any other revision of an existing package is still a conflict for the update or rollback workflow. Earlier revisions count toward the five kept for rollback.
- Proof: unit tests for the validators (format 2 round trip, format 1 read and written, refs to missing entries, duplicate refs, secrets and host paths) and service tests across two installations: two toolkits pinned to two registry revisions export as format 2 and import to the same (package, digest) pins; a format 1 export imports; signed exports verify as trusted, untrusted and invalid, and the policy blocks unsigned and untrusted ones.

### Task 1: which listing proves a delivery

- **Options.**
  - **Each provider's own credential-free listing against a fresh isolated home (chosen).** Claude's `-p` `init` event (printed before it reports "Not logged in", `apiKeySource: none`), `claude plugin list --json`, `codex debug prompt-input` and `codex plugin list --json`, and `opencode debug agents --standalone`.
    - Pros: proves the pinned binary loads the delivered bytes; no sign-in, no credentials, no network writes; runs in seconds.
    - Cons: the `init` event and `prompt-input` are diagnostic surfaces that a provider release can change; they are pinned along with the binary.
  - **A signed-in `dev:test` profile per provider (the original recommendation).**
    - Pros: the full Orkestrator session path.
    - Cons: needs credentials, which these runs must never use.
- **Binaries.** `ORKESTRATOR_CONFORMANCE_<TOOL>` or the mise install of exactly the pinned version, checked with `--version`; never Orkestrator's own toolchain directory, so a run cannot touch its data. The environment is minimal (no inherited session variables), so no credential or messaging token reaches the child.
- **OpenCode.** `debug agents` without `--standalone` starts the shared background service on a fixed port and leaves it running; the test uses a private server instead. OpenCode subagents and commands stay `unqualified`: the binary lists the agent, but the session configuration mirror Orkestrator launches OpenCode 2 with is not covered, and there is no credential-free command listing.
- **Result (2026-11-19, Linux x64).** 7 passed, 1 skipped (Grok, Pi, Cursor): Claude skill listed and removed; Claude plugin install, replay, update, removal with an external plugin kept, and `<plugin>:<skill>` in the session catalogue; Codex skill listed and removed; Codex plugin switched off and on; OpenCode agent listed.

### Task 1 and 6: Claude plugins from immutable artifacts

- **Options.**
  - **An Orkestrator-owned directory marketplace serving each approved artifact from a digest directory, registered and installed with Claude's own CLI, verified by reading `claude plugin list --json` back (chosen).**
    - Pros: Claude writes its own settings and registry; the bytes Claude reads are the approved bytes, by path and by digest, both in place (`readFromFolder`) and in its cache (`installPath`).
    - Cons: one more directory in the Claude home; Claude caches by the manifest version, so an update must uninstall (keeping data) and install again.
  - **Editing `settings.json`, `known_marketplaces.json` and `installed_plugins.json` directly.**
    - Pros: no CLI process.
    - Cons: those files are Claude's internal formats; a second writer races Claude.
  - **`claude plugin install name@marketplace` from the source marketplace.**
    - Pros: simplest.
    - Cons: the mutable identifier this task exists to avoid.
- **Ambiguous outcomes.** A non-zero exit, timeout or unreadable answer is settled by the read-back; the write is not repeated in the same pass. The reconciler settles an unanswered plan from the inventory, which now reports managed plugins at `plugin:claude` with the digest Claude reads.
- **Ownership.** Only `<name>@orkestrator-managed` is ever uninstalled. An enabled external plugin of the same name blocks delivery; Adopt is accepted only when its installed bytes equal the approved digest, and the adopted copy is never removed. A same-named marketplace Orkestrator did not register fails the install untouched.
- **Parts and hooks.** For Claude, a delivered plugin carries its dependent components, which are not delivered again (they would load twice); a required part is satisfied by the plugin's receipt. Hooks are only ever installed inside an approved plugin revision.
- **Not done.** Bare `name@marketplace` packages stay unsupported for delivery (no reviewed bytes); fetching and pinning a marketplace entry's source is a separate change.

### Task 6: Codex plugin enablement

- **Verified on Codex 0.169.0.** `codex plugin add` writes `[plugins."<id>"] enabled = true` to `config.toml`; setting it to `false` is honoured by `codex plugin list --json` and removes the plugin's skills from `codex debug prompt-input`.
- **Options.**
  - **Flip only `enabled` with MCP management's format-preserving TOML editor (chosen).** Refuses a plugin Codex does not list as installed, a missing entry (never added), inline or dotted layouts, linked or oversized files; checks the re-parsed document differs only in that flag; keeps the file mode; compare-and-swap on the bytes read; confirms with Codex's list.
    - Pros: no second TOML writer; comments and formatting kept.
    - Cons: a writer that changes the file between the check and the rename is not excluded (MCP management's lock is not shared).
  - **`codex -c plugins."<id>".enabled=false` per session.**
    - Pros: no file edit.
    - Cons: a per-launch override, not the persisted state the user sees in Codex.
- **Surface.** `set_capability_plugin_enabled` (admin, on the machine that answers), the web client function, and an "Enable <plugin>" switch in Capabilities → Installed on this machine → Plugins → Codex (disabled with its reason for another machine, a plugin without a reported marketplace, or a failed/pending one; `AgentPluginsBrowser.test.tsx`). Claude answers `unsupported` (managed plugins follow setups; external ones are switched in Claude); other providers answer `unsupported`.

### Task 7: where the container's manifest is recorded

- **Options.**
  - **Reuse the inputs revision label only, with the record in the revision's `manifest.json`.**
    - Pros: no new label.
    - Cons: the digest is not visible on the container without reading the revision directory.
  - **A dedicated `orkestrator-capabilities-digest` label plus the per-component record under `extensions.capabilities` in the revision's `manifest.json` (chosen).**
    - Pros: `docker inspect` shows the digest; the record ties to the exact revision the container binds; a label that does not match its record proves nothing, so launch refuses rather than trusting either alone.
    - Cons: two places to read.
- **Staging point.** `stagePortableInputs` gained `StagingOptions.beforeCommit`, run in the partial revision before its manifest is written and the revision renamed into place, so the capability files are as atomic as the rest of the inputs; a stage the hook creates (no host files of that kind) still gets its mount. A hook failure never stops container creation: the container is created without a capability label and its card says "Rebuild to update".
- **What is staged.** Everything the container target resolves to (My setup, machine-wide toolkits, project and environment setups), not only the project's packages: the container's homes are its own. File kinds only; MCP servers keep arriving through the staged provider configuration and are reported as not staged.
- **Current versus installed.** The current digest is computed with the providers and stages recorded at staging, so enabling a provider later does not make every container look stale; a container staged before this change has no record and is reported stale.

### Task 7: project delivery into local worktrees

- **Options.**
  - **Keep refusing project-only delivery until isolated homes exist (task 2).**
    - Pros: nothing new.
    - Cons: imported project setups reach no machine.
  - **Write into the worktree's own provider directories (chosen).**
    - Pros: the providers already read them, scoped to that checkout; one copy per environment.
    - Cons: other providers in the same worktree may read the same directory, which `alsoVisibleTo` reports.
- **Git.** Paths go into `info/exclude` of the Git common directory in a block per environment (`# >>> orkestrator capabilities env-<id> >>>`); blocks of environments this machine no longer has are dropped. `git ls-files` decides tracked collisions; if it fails, nothing is written (a directory outside any repository is written without an exclude). The tracked `.gitignore` is never edited.
- **Which packages.** Only packages a project or environment setup selects, minus what the machine-wide copies already give that provider at that revision, so Claude does not see the same skill twice.
- **Locations.** Project paths follow the providers' documentation (OpenCode, Pi and Codex docs checked through Context7; Claude Code, Cursor and Grok as `acp-provider-config.ts` and the bridges read them). Coverage counts only documented readers; `mayAlsoRead` (Cursor and Grok for `.claude/skills` and `.agents/skills`, Pi for `.claude/skills`) only widens `alsoVisibleTo`.
- **Scope.** The command node's own local worktrees at first; worktrees on other machines followed (see "Task 7: project delivery into worktrees on other machines").

### Task 7: added-account verification

- **Options.**
  - **Keep refusing required packages for an added account.**
    - Pros: nothing new.
    - Cons: an account whose directories are linked (the normal case) is refused for no reason.
  - **Check each linked entry and give a private one its own copy (chosen).**
    - Pros: the linked case uses the host receipt; a private directory gets real, verified delivery; credentials are never involved.
    - Cons: a private directory receives only what the machine-wide installations hold (setups are not per account).
- **Re-linking.** A receipt whose directory is linked again is forgotten without touching files, because the path now reaches the host's copy.

### Task 5 and 7: launch deliveries for targets with their own copies

- **Problem.** `verifyLaunchDeliveries` checked the host's copies for every target, so a container whose staged record matched was blocked by a drifted host copy it never reads.
- **Options.**
  - **Ask `scopedRequiredDelivery` first and skip the host check when the target reads no host copy (container, private account directory) (chosen).**
    - Pros: one rule shared with the resolver; the staged record's refusal (with "rebuild") is the blocker; deliveries name the copy actually read (`container:<location>`, `account:<location>`, project location ids).
    - Cons: a worktree still checks host copies (below).
  - **Skip the host check for every scoped target, worktrees included.**
    - Pros: simpler.
    - Cons: a false pass. Claude ranks a personal skill above a project one (Claude Code skills docs, "Resolve skills that share a name"), so a drifted `~/.claude/skills` copy of the same revision is what a worktree session runs.
- A worktree's verified project copy is recorded in `deliveries`; host copies of the same revision the provider reads must still match. A personal copy at another revision with the same name also shadows the project copy in Claude; that is not detected yet.
- **Leaves.** The leaf's launch request carries the target's own copies (worktree managed copies, or its container's record and label; ids and digests, reasons stripped) as `scoped`; the command node maps them onto its receipts as scoped evidence, and the leaf re-checks scoped deliveries against a fresh report.

### Task 7: project delivery into worktrees on other machines

- **Which environments live where.** The command node's federation read model (node summaries: environment id, project id, type, deletion state) lists each machine's local worktrees; environments it holds receipts for are always asked about too. A node never read yet answers `null` and nothing changes.
  - **Alternative: the machine lists its environments in the observation.** Pros: never stale. Cons: needs a second round trip before the plan can be probed for collisions. The machine's answer is authoritative anyway (`missing` releases receipts), so the read model's staleness only delays.
- **Transport.** Two `internal` commands instead of widening `apply_capability_node_plan`: an older leaf answers `unknown-command` and nothing is written, and the machine-wide plan keeps its strict location table. Keys must start with `<that node>|env:<environment>|` and locations must be project locations; the worktree path never travels.
- **One pass, two places.** `runScopedPass` takes an IO (observe, apply): local for this machine, remote for another. The remote IO marks receipts `outcomeUnknown` before writing; the next pass settles them from the observation (planned digest → confirmed; previous digest → restored; anything else → planned afresh, with the executor's ownership rules deciding).
- **Triggers.** After each machine's reconcile pass (`afterNodePass`), and after every applied change (`reconcileScoped`), since a project toolkit's change has no machine-wide target. A recheck is scheduled after an unknown outcome.
- **Environment cards (done).** The window already asks its command scope; the command node answered "none" for any environment not in its own store. It now finds the environment in its read model and answers from its receipts and plan for that machine (`environment-authority.ts`); a container's staged record is read from the machine that owns it (`get_capability_node_container_delivery`).
  - **Option: the window asks the environment's own node, which proxies to its command node.** Pros: the container's record is local to the answer. Cons: every card needs a leaf→command round trip on the event channel and a leaf with no command node in contact shows nothing.
  - **Option: the command node answers for every machine (chosen), and a leaf's own window proxies.** Pros: one read for the usual window (on the command node); receipts and setups never leave the command node; a leaf's own window still gets the command node's view, or its own record with a notice. Cons: one extra link call for a container's record; a just-created environment is unknown until the read model refreshes.

### Container staging on a leaf

- **Problem.** A leaf staged a new container from its own store, which holds no setups: nothing was staged and required components always blocked.
- **Options.**
  - **The leaf asks on its event stream (`node-capability-leaf-requested`, kind `container-staging`); the command node stages the plan's artifacts on the leaf, then answers (`answer_capability_node_request`) (chosen).**
    - Pros: the launch channel's direction (command node to leaf) and epoch admission; artifacts arrive through the existing verified chunked transfer before the leaf copies anything; the plan is computed where the setups are, and its digest is computed the same way on both sides, so the card's comparison holds.
    - Cons: container creation waits up to 20 seconds when the command node is slow; a first large transfer can exceed it (the late answer is cached).
  - **The command node pushes every container plan to its leaves after each change.** Pros: no wait at creation. Cons: the command node does not know which containers a leaf is about to create (providers and stages depend on the image and the enabled platforms), so it would push plans for every combination; still stale whenever the push was missed.
  - **Reuse `node-capability-launch-requested` / `answer_capability_node_launch` with a `kind`.** Pros: no new contract. Cons: an older command node would read a container request as a malformed launch; the names would lie.
- **When the command node is away.** The last plan cached for that container target (environment, project, providers, stages) is staged if every artifact it names is still in the leaf's cache; otherwise nothing, with a record (`unstaged: command-node-unreachable`) that the card shows as "Capabilities not staged: command node unreachable" and that blocks required components with that reason until a rebuild. No age limit on the cached plan: the launch check on the command node still refuses an older revision than the one required.

### Task 7: project MCP servers

- **Options.**
  - **Write through MCP management's environment target and the provider's project source (chosen).**
    - Pros: its editors (format-preserving JSON and TOML), revisions, symlink and root checks, and ownership fingerprints; project trust comes from the same model the MCP servers settings show.
    - Cons: the target must exist on the machine that owns the worktree (it does for local environments).
  - **Write the JSON ourselves like file components.**
    - Pros: no dependency on MCP management's targets.
    - Cons: a second editor for the same files; TOML (Codex, Grok) would need another.
- **Which file.** A fixed table (`PROJECT_MCP_LOCATIONS`) of the file and the source id MCP management gives it; delivery requires that source, so OpenCode with an `opencode.jsonc` is reported unsupported instead of writing a second file.
- **Ownership of the file.** Recorded on the executor's MCP ownership (`createdFile`): a file Orkestrator created is excluded from Git and deleted once its last server is removed and it holds only an empty server map; an untracked file the user had is edited in place and kept; a tracked one is a collision.
- **Credentials.** As for machine-wide MCP: env and header keys only, `needs-auth` until the user's own definition supplies them; nothing is written for such a server.
- **Proof.** `project-mcp.test.ts` over the real `McpManagementService` and a real Git worktree.

### Administrator policy editing

- **Options for the read.**
  - **Fold the policy into `list_capability_registries`.**
    - Pros: no new read; the Setups view already loads it.
    - Cons: mixes organisation policy into the registry list and its revision (the whole store's), so any change elsewhere looks like a policy conflict.
  - **A dedicated `get_capability_admin_policy` / `set_capability_admin_policy` pair with its own revision (chosen).**
    - Pros: compare-and-swap only conflicts on a policy change (`settings.policyRevision`); the view can list what the policy blocks now.
    - Cons: two more commands in the contract.
- **Edit shape.** Whole-list replacement per list (chosen) rather than add/remove operations: the CAS already serialises administrators, and the form sends the list it showed.
- **Validation.** One browser-safe parser (`capability-admin-policy.ts`) used by the form and the command: Git addresses canonicalised like package ids, `registry:<id>` gains its slash, component entries are a kind (`kind:hook`), a component id or a package id. `kind:` entries are new; the resolver checks them through the same `capabilityPolicyDenial`.
- **Effect.** Activity (`admin-policy`) and `reconcileAll("admin-policy")`, so forbidden copies are removed on the next pass.
- **Proof.** `admin-policy.test.ts` (normalisation, refusals, CAS conflict, Activity, a forbidden source and a forbidden kind blocking on a machine's plan), `AdminPolicySection.test.tsx`, and the policy check in `e2e/CapabilitiesAccessibility.spec.ts`.

### Task 2: how a selection reaches one session alone

- **Options.**
  - **Per-session overlay homes (a temporary `CLAUDE_CONFIG_DIR` or `CODEX_HOME` with only the selected skills linked).**
    - Pros: one mechanism shape for Claude and Codex.
    - Cons: the bridge is one process per environment, so a home is per process, not per session; an overlay home also moves the login, `.claude.json` and the OAuth refresh safeguards (`agent-accounts/homes.ts`) for every session in that environment.
  - **An Orkestrator-owned inline plugin per session, passed on that session's turns (chosen, Claude).**
    - Pros: the SDK already takes inline plugins per query (the coordinator skill mirrors use the same channel); no home, login or account rule changes; skills are namespaced (`orkestrator-session:<name>`), so nothing shadows them; content-addressed and recorded at launch, so a running session's set never changes; the pinned binary lists it only when passed (live conformance).
    - Cons: Claude only; a skill appears under the plugin's namespace rather than its bare name; read-only turns do not load it.
- **Scope.** Only kinds a Claude plugin carries (skills, commands, prompts, subagents), only when no copy of the component exists for the target (a drifted or older shared copy keeps blocking), never hooks, MCP servers, native plugins or a native plugin's parts, never a container.
- **Leaves.** The command node sends each selected artifact over the node link before answering a leaf's launch, and the leaf stages the plugin itself; a failed transfer drops an optional item and blocks a required one.
- **Other providers.** Codex, Cursor, Grok and OpenCode keep reporting launch-only selections as unsupported: their pinned bridges take no per-session skill set. Codex app-server reads skills from its home and the repository. Pi's SDK takes `additionalSkillPaths`, which was built on 2026-11-26 (see [Task 2: Pi through per-session skill paths](#task-2-pi-through-per-session-skill-paths)), and `additionalPromptTemplatePaths`, built on 2026-12-06 (see [Task 2: Pi prompt templates per session](#task-2-pi-prompt-templates-per-session)). Grok Build 1.0.100 added a per-session channel; see [Task 2: Grok through per-session plugin directories](#task-2-grok-through-per-session-plugin-directories).

### Task 1: qualifying Pi without a binary

- **Options.**
  - **Download the pinned `pi` bundle into a temporary directory for the live suite.**
    - Pros: the binary itself.
    - Cons: a network fetch in a test; Pi's CLI still has no credential-free listing.
  - **The pinned Pi SDK's own resource loader, the one a session's attach and the bridge catalogue use (chosen).**
    - Pros: the SDK and the binary are the same version (`version-drift.test.ts`); no credential, network or model; runs in the default tier (`bridges/pi-bridge/src/capability-delivery-conformance.test.ts`).
    - Cons: proves the bridge's loading path, not the CLI's (which Orkestrator does not use for sessions).
- **Findings, fixed in the same change.** The Pi bridge disabled every skill and template, user ones included, unless the session enabled project resources, so a delivered Pi skill never loaded in a default host session; it now loads user-level ones and keeps the project's behind project trust. The location table and the skill browser said Pi reads `~/.claude/skills`; the SDK never does, so both were corrected.

### Task 6: Grok, OpenCode and Pi plugins

- **Decision.** Report discovery and a structured reason for each other operation, rather than load them: Grok manages its own plugins and needs a restart Orkestrator does not trigger; the OpenCode 2 mirror strips user plugins; Pi extensions and packages would run inside the shared bridge process, where they could answer another session's approvals (`bridges/pi-bridge/AGENTS.md`). The plan allows a structured reason where no safe path exists; a plugin's portable parts still reach these providers as separate components.
- **Next step, if wanted.** A per-session OpenCode plugin path in the configuration mirror, and Pi extensions in a separate process, each needing a security review first.
- **Re-checked 2026-12-06.** Grok Build 1.0.100 now loads a plugin for one session from `_meta.pluginDirs` on `session/new`, trusted automatically and not persisted, so Grok's plugin lifecycle moves with task 2's Grok item rather than staying blocked by this decision. Its `grok plugin install`/`enable`/`disable`/`uninstall`/`update` commands write the user's `~/.grok/plugins` for every project and still need a restart Orkestrator does not trigger, so they stay unused. OpenCode 2.4.4 and Pi are unchanged; see [Tasks 2, 6 and 8: per-session channels in the pins (re-checked 2026-12-06)](#tasks-2-6-and-8-per-session-channels-in-the-pins-re-checked-2026-12-06).

### Task 8: runtime proof grading

- **Chosen.** A session-private component is `load-confirmed` when the session's latest query loaded the `orkestrator-session` plugin from the directory its launch record names, and `observed-in-use` once its skill was invoked through the `Skill` tool; a shared copy listed by name is `advertised` at most; Grok's listing of the installed `SKILL.md` path is `advertised` for the next session. Each grade is kept as a runtime observation.
- **Why.** Only a content-addressed directory binds the loaded bytes; a name does not. The bridge route is no-touch and answers unknown sessions in band, like `/activity`.

### Task 9: what counts as running work

- **Chosen.** The persisted `agentActivityState` of local environments, with the providers of their native sessions; terminal-only Claude work holds Claude; a working environment with no identifiable session holds every provider; containers are ignored. Each machine reports its busy providers in its own observation, and the reconciler re-checks every 15 seconds while anything is held.
- **Why.** That state is authoritative and backend-owned (fed by every activity observer), so a hold never depends on a mounted renderer. Erring towards holding keeps running work unchanged.

### Task 1: qualifying the Cursor SDK in an authenticated run

- **Options.**
  - **An isolated `dev:test` profile spec that installs through the capability commands, asks a short authenticated Cursor run, then removes (chosen; the task's recommendation).**
    - Pros: the full path: capability commands, executor, the profile's Cursor bridge and the pinned SDK 1.4.1; the login is the profile's restricted copy of the host's, read-only.
    - Cons: billed (two short turns); the model's reply is the only listing.
  - **A bridge-level live test calling the SDK directly with an isolated HOME.**
    - Pros: no profile to start.
    - Cons: would need the production data directory's Cursor key outside the profile seeding; skips the executor and the backend.
- **What the reply proves.** The skill's name carries a fresh random suffix (`ork-cq-<hex>`) and the prompt names only the prefix, with tools forbidden. A reply naming it can only come from the skill list the SDK gave the run; a turn that used any tool fails as inconclusive. After removal, a new session asked the same question must not name it.
- **Finding, fixed in the same change.** An agent-test backend wrote capabilities into `<dataDir>/capability-test-home`, which no agent in the profile reads, so no profile run could see a delivered capability. `agentTestCapabilityHomes` (`native-ownership.ts`) now uses the profile's own isolated HOME, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_CONFIG_HOME` when the backend is marked isolated (`ORKESTRATOR_AGENT_TEST_ISOLATED=1`) and every one of them is inside the data directory; anything else (the two-node integration test, the harness backends) keeps `capability-test-home`. The host's homes are never chosen.
- **Result (macOS arm64, profile `cap-cursor-review-8314`, `--agent-platforms cursor`).** The plan placed the skill at `cursor-user-skills` (`installed-next-session`). The first session named it exactly, removal completed and deleted the directory, and a fresh session answered `NONE`. Neither turn used tools or approvals. The earlier `cap-cursor-live` run recorded an inconclusive post-removal reply.
- **Matrix.** No level changed: Cursor skill install, update and remove were already `supported` on unit evidence and now have live evidence; runtime inventory stays `unsupported` (the bridge reports none). Cursor commands stay `unqualified`: a command is invoked by a user, not listed to the model, and the bridge has no command catalogue, so a run cannot show one loaded.

### Tasks 2, 6 and 8: per-session channels in the pins (re-checked 2026-11-22)

- **Codex app-server 0.169.0.** `skills/extraRoots/set` takes one list per app-server connection, and the bridge runs one app-server for all sessions of an environment, so it would change every session at once, not one. `plugin/install` and `plugin/uninstall` now exist (the matrix reason that said there was no install method was corrected); they install into the shared `CODEX_HOME`, which is machine-wide delivery, not per session, and are not called or qualified yet. No per-thread skill set.
- **Cursor SDK 1.4.1.** `local.dirs` adds workspace folders whose project skills load, but only with the `project` setting source, which on the host also loads the repository's rules and MCP servers and is off unless the environment trusts project resources. Not a session-private channel.
- **Grok Build 1.0.88 (ACP SDK 2.7.0)** and **OpenCode 2.3.1** take no per-session skill or plugin set: Grok reads its homes, OpenCode loads plugins per configuration location, and the mirror strips user plugins.
- **Pi SDK 1.5.2.** `additionalSkillPaths` on the session's resource loader is per session; the bridge already passes it for a coordinator's project skills. Carrying a staged session set through it is a Pi bridge change (request body, staging, a no-touch route reporting loaded skill paths for runtime proof), with its own conformance test. Not built in this run: the prompt allowed implementing only where a pinned bridge already has the channel, and Pi's bridge does not. Built on 2026-11-26 (see [Task 2: Pi through per-session skill paths](#task-2-pi-through-per-session-skill-paths)).
- **Decision.** Keep tasks 2, 6 and 8 blocked for Codex, Cursor, Grok and OpenCode, and leave task 2 open for Pi pending that bridge change (since built, 2026-11-26). Options: build the Pi path now (pros: real exclusion for Pi; cons: a bridge and backend change outside this run's scope, with its own review); or record and wait (chosen; pros: no unreviewed bridge surface; cons: Pi selections stay unsupported until then).

### Task 10: two real machines without touching either install

- **Options.**
  - **Two isolated backends of the same commit, one per machine, linked through an SSH local forward the script owns (chosen).**
    - Pros: separate OS processes, filesystems and clocks and a link that crosses the network, while neither machine's Orkestrator, data directory or provider homes is touched: both backends run from the same `git archive` of a single resolved commit, with isolated HOME, XDG directories, TMPDIR and Bun cache. They use the `agent-test` runtime without provider credentials or toolchains and listen on free loopback ports outside 34121, 34122 and 45507. Taking the forward down is a real network outage for the link.
    - Cons: the route the command node holds is a loopback origin on the Mac, so a handover that moves a machine's route, or a third enrolled machine, is not exercised; no agent runs, so no leaf launch.
  - **Two `dev:test` profiles, one per machine, joined over the tailnet.**
    - Pros: the full desktop stack on both sides.
    - Cons: a profile's gateway listens on loopback; reaching it from another machine needs a non-loopback bind or the same forward, and the Linux profile needs a full desktop install and build there.
  - **Enrol real nodes of the user's fleet.**
    - Pros: real routes and the real handover.
    - Cons: changes which node is in command on the user's installs; not allowed for this run. It is in the manual-test checklist.
- **Result (2026-11-22, commit `3f36f102c`, macOS arm64 command node, omarchy-hp Linux x86_64 leaf, both 2.39.11-beta; clock skew 3 ms).** All nine checks passed on the fourth attempt; the first three were setup faults in the new script, each fixed: Bun's `spawnSync` takes no `"buffer"` encoding, the SSH session stalled sending the uncompressed 177 MB archive (now gzip, 50 MB), and a backend-only filtered install missed root dependencies such as `tar-stream` (now a full `--ignore-scripts` install, 7 s). Enrolment over the forward; a skill authored on the command node reached the leaf's capability home (read on the remote over SSH, independent of the link); with the forward down for 54 s and two newer revisions published, the leaf kept revision one and after reconnect all observed copies converged to revision three; each revision had its own artifact; `hand_over_command` moved the state to the leaf with epoch 2; the old command node then refused `author_capability_package` ("This machine follows a command node"), and the leaf refused the old controller's `get_capability_node_observation` ("follows a newer command node"). The remote directory, backend process and the forward were removed afterwards.
- **Review recheck (2026-11-22, commit `a74fe5ed3`).** All nine checks passed from the same archive on macOS arm64 and Linux x86_64. The leaf converged to revision three after 51 seconds offline. Handover reached epoch 2 with the latest artifact digest and the command node's setup assignments. Both isolated directories were removed. The script uses convergence as its claim because its file snapshots cannot establish which intermediate revisions were applied.
- **Cleanup and isolation.** The remote run uses a locally generated directory name and verifies an ownership marker before touching a PID file or deleting the directory. It checks PID identity and session exit, retries failed cleanup, and reports the exact run path on a nonzero exit if the host is unreachable. Remote worker timeouts bound process lifetime after a hard disconnect. A live fixture confirmed that the install uses private XDG and Bun settings and that `--keep` stops its worker and removes its token while retaining the directory. Live SIGINT checks during install and while waiting for the leaf to go offline each exited 130 and removed both test directories. An unrelated persistent SSH master stayed up. An earlier attempt lost the SSH route, reported the run path and exited 2. The directory was removed after the route returned.
- **Not covered.** A leaf launch resolved across machines (needs an agent session on the leaf: a fake-model Pi or Claude on the remote backend would do it without credentials; done between two local backends on 2026-11-26, see [Task 10: a leaf launch across two backends](#task-10-a-leaf-launch-across-two-backends)), a third machine moving with the handover (needs a non-loopback route between test backends; still open, see [Task 10: a third machine moving with the handover](#task-10-a-third-machine-moving-with-the-handover)), and an unknown write outcome interrupted by the outage (the forward went down between passes, not mid-write).

### Task 2: Pi through per-session skill paths

- **What was built (2026-11-26).** A launch-only Pi skill selection (session, graph node or template, on a host) is staged into the same content-addressed session directory as Claude's (`session-delivery.ts`; Pi takes `skill` only) and recorded at launch. Every Pi prompt of that session carries it as `capabilityPlugins` (`http-bridge/prompt-body.ts`, `native-agent/prompt-dispatch.ts`, `agent-branch-runner.ts`, `GraphAgentBranchHost.capabilityPlugins`, which now passes the branch's provider rather than always Claude). The Pi bridge (`bridges/pi-bridge/src/capability-skills.ts`) accepts a directory only from inside `ORKESTRATOR_CAPABILITY_SESSION_PLUGINS_DIR`, as its own content-addressed child that is not a link, and passes its `skills/` to that session's resource loader as `additionalSkillPaths`. Nothing is written into `~/.pi/agent` or `~/.agents/skills`.
- **Request body: reuse `capabilityPlugins` (chosen) or add a Pi-specific field.**
  - Reuse: pros: the backend's per-turn lookup, frozen launch record, re-staging, pruning and leaf staging are shared unchanged, and the directory is the same bytes; cons: Pi uses only the plugin's `skills/` folder, so the field name says "plugin" for a skill set.
  - A Pi field (for example `capabilitySkillPaths`): pros: a name that matches what Pi loads; cons: a second staging layout and record for the same selection, and the backend would pass bridge-internal paths.
- **When the set takes effect: rebuild at a turn's start when it differs (chosen), or apply on every attach only.**
  - Rebuild: pros: Pi fixes skills when it builds the session, so a detach at the turn boundary is the only reliable way, the same rule the MCP fingerprint uses; a prompt that names none holds none, so the set never outlives what the backend sends; cons: the first turn after a bridge restart or an attach that preceded the prompt builds the session twice (the leaf run showed generation 2).
  - Attach only: pros: no extra build; cons: an attach before the first prompt (`ensure_native_agent_session`, a status read) would build without the set, and the session would keep it.
- **Validation copy: in the Pi bridge (chosen) or shared in `@orkestrator/protocol/node`.** The Claude bridge has the same thirty-line check. Pros of a copy: no change to the Claude bridge or the protocol package exports in this ticket; cons: two copies to keep equal. Move both to the protocol package if a third bridge takes session plugins.
- **Runtime proof.** The Pi bridge refreshes the loaded `SKILL.md` paths on attach and command reload. The no-touch evidence route answers an unknown session in band as `missing`. The backend compares the full path under the owning backend's canonical staging root. The report prioritises staged paths and marks incomplete evidence so an omitted path leaves the load unconfirmed. A bridge answering 404 or 405 cannot report what loaded. Pi has no skill tool, so nothing reaches `observed-in-use`.
- **Isolation of names: prefer the staged copy in the owning session (chosen).** The loader uses Pi's discovery rules and merges the selected private skill ahead of a shared namesake. This keeps the approved bytes and lets the turn run. Refusing the turn would preserve both files but block an otherwise valid selection. Namespacing would rewrite the approved frontmatter.
- **Proof.** `capability-session-skills-conformance.test.ts` (real router, Pi SDK and pi-ai's faux model): the owning session's system prompt lists the skill at its staged path, the evidence route reports it, the other session and the shared homes do not see it, the session's command catalogue lists `/skill:<name>` for that session only, the same set keeps the build, a turn naming none rebuilds without it, read-only turns and refused paths load nothing. `capability-skills.test.ts` covers validation and the evidence body; `session-delivery.test.ts` and `runtime-proof.test.ts` cover the backend (Pi eligibility, a required session-only skill reaching that Pi session alone, an unchanged machine-wide Pi selection, grading and the unsupported answer).
- **Not built.** Pi prompt templates per session (the SDK has `additionalPromptTemplatePaths`; the session plugin keeps prompts in `commands/`, which Pi does not read); since built, 2026-12-06 (see [Task 2: Pi prompt templates per session](#task-2-pi-prompt-templates-per-session)). Containers keep their portable inputs.

### Task 10: a leaf launch across two backends

- **Options.**
  - **Two isolated backends of this checkout as separate processes on this machine, a native Pi session on the leaf with a fake OpenAI-compatible model the script serves on loopback (chosen).**
    - Pros: a real leaf launch over the real node link and event stream, the real Pi bridge and SDK, and the real staging; no credentials, no billed turn, no other machine and no network change; runs in about a minute.
    - Cons: one machine, so not separate filesystems or clocks (the 2026-11-22 two-machine run covered those); the leaf's toolchain holds a `pi` stub (below).
  - **Run the leaf on omarchy-hp through `qa-capabilities-two-machine.ts`.**
    - Pros: separate machines.
    - Cons: this run was not allowed to reach other machines.
  - **Pi's in-process faux provider.**
    - Pros: no HTTP server.
    - Cons: needs code inside the bridge process; the leaf backend starts the production bridge entry point.
- **Script.** `bun scripts/qa-capabilities-leaf-launch.ts [--report <file>] [--keep] [--skip-build]` builds the Pi bridge, starts both backends through `two-node/harness.ts` (temporary data directories, HOMEs and loopback ports outside 34121, 34122 and 45507, `agent-test` runtime, constructed environment), writes the leaf's isolated `~/.pi/agent/models.json` (a `fake` provider at the script's loopback endpoint with a dummy key) and `settings.json`, enrols the leaf, creates a local project and environment there, and on the command node authors a required skill, adds it to a setup and assigns that setup to one leaf session key. It then launches that session on the leaf (`ensure_native_agent_session`, `dispatch_native_agent_intent`).
- **Finding: the capability inventory requires the `pi` binary.** An agent-test backend counts Pi as present only when a `pi` binary is in its managed toolchain (`inventory.providers` in `capabilities/index.ts`), and the command node refused the first launch with "Pi is not installed on this machine", although the native session runs on the bridge's SDK and the bridge did start. The script puts a stub that only answers `--version` in the leaf's toolchain. Options: count Pi as available like Cursor, since Orkestrator ships the SDK in its bridge (pros: a machine with native Pi but no CLI gets deliveries; cons: machine-wide writes into `~/.pi/agent` on machines where only the bridge reads them, and a behaviour change outside this ticket); or keep the gate (recommended for now: production toolchains provision `pi` with the platform, and the change deserves its own review).
- **Result (2026-11-26, backend and bridge code at commit `ee178e2c1`, Linux x86_64, both backends 2.39.14-beta).** All seven checks passed in the final run. The first three attempts stopped on setup faults in the new script, each fixed (a project needs an origin remote, `assign_capability_setup` needs `expectedRevision`, and the `pi` stub above); one later run replaced a check that read the command node's component row (which says "Will be delivered", because the private record stays on the leaf) with the launch manifest the command node recorded. The command node enrolled the leaf; the leaf's launch was resolved by the command node, which sent the artifact, and the leaf staged `<digest>/skills/ork-leaf-launch/SKILL.md` under its own `capability-session-plugins`; the fake model received the leaf session's system prompt listing the skill at that staged path; nothing was written into the leaf's `~/.pi/agent/skills` or `~/.agents/skills`; a second Pi session on the leaf was not told about it; the command node's session view carries the launch manifest it recorded; and **Test** on the command node, which asks the leaf for the session's own report, graded the skill `load-confirmed` ("Loaded from this session's own skill directory …, generation 2"). Both backends and their bridges stopped and the run directory was removed.

### Task 10: a third machine moving with the handover

- **Investigation (2026-11-26).** `handOverCommand` passes the receiving node only routes that mean the same machine from anywhere (`remoteRoutes` in `nodes/node-service.ts`): HTTPS origins whose host is not loopback, and SSH routes without their identity file. A plain `http://` origin is dropped, whatever its address, so binding test backends to this machine's non-loopback addresses (`docker0` or a LAN address) does not exercise the move.
- **What it needs.** An HTTPS route to the third backend that both the old and the new command node trust: a Tailscale `serve` name (needs a Tailscale approval) or a private CA whose certificate the harness hands both backends (the harness builds their environment and currently passes no CA variable), or an SSH route (needs an SSH server and keys on the target). None is available here without a network or configuration change, so the step is left open.
- **Decision.** Leave it open rather than widen `remoteRoutes` for the test (pros of widening: runs on loopback; cons: would hand over routes that mean another machine from elsewhere, which is the bug the filter prevents). The real-fleet run in the manual-test checklist covers it with real routes.

### Tasks 2, 6 and 8: per-session channels in the pins (re-checked 2026-12-06)

Re-checked on 2026-12-06 against the pins PR #2629 set, from each pin's installed package, generated protocol, embedded guide or tagged source; no provider binary was run and no provider was signed in.

- **Codex app-server 0.173.0** (generated protocol under `bridges/codex-bridge/src/app-server/generated/`).
  - Task 2: none. `skills/extraRoots/set` still takes one list for the whole app-server connection, and the bridge runs one app-server for every session of an environment. A thread's `skills.config` can only disable skills, not add any.
  - Task 6: unchanged. Enablement is done (2026-11-19). `plugin/install` takes a `marketplacePath` and installs into the shared `CODEX_HOME`, so it is machine-wide delivery from an app-server the backend does not run; it existed in 0.169.0 and stays unused.
  - Task 8: none. `skills/list` returns each skill's path, but for a working directory, not for a thread, and no thread or turn type names the skills it loaded.
- **Cursor SDK 1.5.3** (installed package types and README).
  - Task 2: none. `local.dirs` still loads project skills only with the `project` setting source (which also loads the repository's rules and MCP servers). `systemPrompt` replaces Cursor's whole prompt and is enabled per account, so it is not a skill channel.
  - Task 6: none. The `plugins` setting source loads plugins from Cursor's shared locations; there is no per-agent plugin list and no install call.
  - Task 8: none. The run reports no loaded skills; the SDK's skill listing is internal and not exported.
- **Grok Build 1.0.100** (pinned macOS arm64 binary, hash matching the pin; ACP SDK 2.12.1).
  - Task 2: **a channel exists.** The binary's embedded plugins guide documents `_meta.pluginDirs` on `session/new` (and on `session/load` on the native shell route): it loads plugins (`skills/`, `commands/`, `agents/`, hooks, `.mcp.json`) for that session only, trusted automatically and not persisted. Not built in this run; see [Task 2: Grok through per-session plugin directories](#task-2-grok-through-per-session-plugin-directories).
  - Task 6: the same channel is the safe one. `grok plugin install`/`enable`/`disable`/`uninstall`/`update` exist but write the user's plugins for every project.
  - Task 8: unknown until the channel is built. ACP's unstable schema has a `Skill` with a `path`, but nothing showed Grok sending it per session, and `grok inspect --json` lists the machine, not a session.
- **OpenCode 2.4.4** (source at tag `v2.4.4`).
  - Task 2: none for skills. Skills are registered per location (`GET /api/skill`), `POST /api/experimental/session/:id/skill` only activates a registered skill by id, and a prompt's `skills` attachments carry only an id. The per-session instruction entries (`PUT /api/experimental/session/:id/instructions/entries/:key`, since 2.2.6) are already used for system instructions; they are text, not skills, so a skill sent through them would not be a skill to OpenCode.
  - Task 6: none. The plugin routes list, check and update plugins per location; nothing installs or enables one.
  - Task 8: partial. Activating a skill records a `Session.Message.Skill` row with the skill's name and the text OpenCode gave the model (the trimmed `SKILL.md` body and its base directory). That shows which shared copy a session used, but only after the skill was used, only for the body as OpenCode renders it, and only for shared, mutable copies, which [Task 8: runtime proof grading](#task-8-runtime-proof-grading) caps at `advertised`. Verified from source only.
- **Pi SDK 1.8.0.** Task 2's remaining item, prompt templates, was built; see [Task 2: Pi prompt templates per session](#task-2-pi-prompt-templates-per-session). Task 6 is unchanged: extensions still run inside the bridge process.
- **Decision: OpenCode skill rows.**
  - **Record them and keep task 8 blocked for OpenCode (recommended).**
    - Pros: grading stays as decided (a shared copy is `advertised` at most); no evidence path built on an experimental shape verified from source alone.
    - Cons: an OpenCode session's use of a shared skill stays unshown.
  - **Grade shared copies from the rows.**
    - Pros: some evidence for OpenCode.
    - Cons: would reverse the task 8 grading decision; binds a rendered body, not the file; appears only after use.

### Task 2: Pi prompt templates per session

- **What was built (2026-12-06).** A launch-only Pi prompt template selection is staged into the session's own content-addressed directory as `commands/<name>.md` (`session-delivery.ts`: Pi now takes `skill` and `prompt`). The Pi bridge (`capability-skills.ts`, `capabilitySessionResourcePaths`) takes that folder from an accepted plugin and passes it to the session's resource loader as `additionalPromptTemplatePaths`. A linked `skills` or `commands` folder refuses the whole plugin. A change to either set rebuilds the session at the turn's start, as for skills. Nothing is written into `~/.pi/agent/prompts`.
- **Folder: reuse the plugin's `commands/` (chosen), or add `prompts/`.**
  - Reuse: pros: the staged layout, digests, pruning and leaf staging stay the same for every provider, and Claude already reads prompts from `commands/`; cons: the folder name says "commands" for Pi templates. Pi takes no `command` kind, so the folder holds only templates.
  - A `prompts/` folder: pros: Pi's own name; cons: a second layout for the same kind, and Claude's plugin would need both.
- **Name collisions: put the staged template first through `promptsOverride` (chosen), let Pi's order decide, or refuse the turn.**
  - Override: pros: Pi keeps the first template of a name and reads additional paths last, so without it a shared `~/.pi/agent/prompts` namesake would run instead of the approved bytes; this keeps the selection's bytes, as the skill path does. Cons: Pi 1.8 does not export its template loader, so the bridge parses a staged file the way Pi's `loadTemplateFromFile` does (name from the file, description from frontmatter or the first line, `argument-hint`, body via Pi's exported `parseFrontmatter`) and reuses Pi's own object whenever Pi loaded the file. A Pi bump could change that parsing; the conformance test runs the real SDK, so a drift shows there.
  - Pi's order: pros: no parsing in the bridge; cons: the session runs the shared copy, and runtime proof would rightly fail.
  - Refuse: pros: never runs other bytes; cons: blocks a valid selection over a name the user cannot see from the session.
- **Runtime proof.** The evidence route adds `loadedPrompts` (`{name, path}`, with `loadedPromptsIncomplete`), sharing the skills' byte budget, private entries first. The backend grades a prompt `load-confirmed` only when its exact staged `commands/<file>.md` is reported (`runtime-proof.ts`); an older bridge with no `loadedPrompts` leaves it unconfirmed. Templates are expanded by Pi without a tool call, so nothing reaches `observed-in-use`.
- **Proof.** `capability-session-skills-conformance.test.ts` (real router, Pi SDK 1.8.0, faux model): the owning session expands `/ork-private-prompt` from the staged file, its evidence and command catalogue list it, an unrelated session does not, nothing is written to the shared prompts folder, a turn naming no set drops it, the staged copy wins over a shared namesake (also after `/commands/refresh`) while another session expands the shared one, and a read-only turn loads none. Removing `promptsOverride` makes the collision test fail. `capability-skills.test.ts`, `session-delivery.test.ts` and `runtime-proof.test.ts` cover validation, staging and grading.

### Task 2: Grok through per-session plugin directories

- **Finding (2026-12-06, Grok Build 1.0.100).** Quoted from the binary's embedded plugins guide: "The `_meta.pluginDirs` field on `session/new`, and on `session/load` on the native shell route, loads plugins for a single session; because the caller supplies the directory, those plugins are trusted automatically and do not persist after the session." On the daemon (leader) route a daemon must report `grok_session_plugin_dir_hooks.v1`, "Only their hooks load there", and `session/load` ignores the field. The binary also carries an `x.ai/pluginDirs` string, so the exact `_meta` key needs a live check.
- **Not built in this run.** A signed-out Grok ends `session/new` with "Authentication required", and this run could not sign in, so nothing could show the pinned binary loading a staged plugin; a fake ACP agent would only prove what the bridge sends.
- **Design for the build.**
  - Backend: add `grok` to `CAPABILITY_SESSION_PLUGIN_PROVIDERS` and `PRIVATE_KINDS_BY_PROVIDER` for the kinds Grok's plugin layout reads (skills, commands, subagents; never hooks or MCP servers, which the staged plugin never carries).
  - ACP bridge: accept `capabilityPlugins` on a Grok prompt only from inside `ORKESTRATOR_CAPABILITY_SESSION_PLUGINS_DIR` (move the Claude and Pi bridges' validation into `@orkestrator/protocol/node`, as [Task 2: Pi through per-session skill paths](#task-2-pi-through-per-session-skill-paths) planned for a third bridge), and pass the directories in `_meta.pluginDirs` on the deferred `session/new`. A changed set needs a new binding: on the native route through `session/load`, otherwise refused with an unsupported reason. In leader mode (off unless the user enables it) only hooks load, so report the selection unsupported there.
  - Proof: a fake ACP agent conformance test that the directories reach only that session's `session/new`, then a signed-in qualification run (a manual-test checklist item, since it needs the user's Grok login) that the skill is listed for that session alone. Runtime proof only if Grok reports a session's loaded skill paths.
- **Options.**
  - **Build it in a follow-up with the fake-agent test, then qualify it signed in (recommended).**
    - Pros: the bridge work is agent work; the live step needs one short signed-in session.
    - Cons: Grok selections stay unsupported until then.
  - **Build it now and mark it supported on the fake-agent test alone.**
    - Pros: sooner.
    - Cons: the key name, leader-mode behaviour and reload behaviour are unverified; a wrong key fails silently and a session would run without the approved skill while the UI says delivered.
  - **Install through `grok plugin install`.**
    - Pros: a documented command.
    - Cons: machine-wide, not per session, and needs a restart Orkestrator does not trigger.

## Related

- [Agent Capabilities management](../../architecture/agent-capabilities-management.md)
- [MCP management](../../architecture/mcp-management.md)
- [0031](0031-live-provider-and-platform-qualification.md)
