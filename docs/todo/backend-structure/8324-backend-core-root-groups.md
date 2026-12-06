# Backend core root groups

## Task analysis

Analysed 2026-11-26 against `main` at `8950e12e2`, with the `commands` move
applied. From to-do 0012 (retired 2026-11-26), whose last step left this.
Task 1 updated 2026-12-06 against `main` at `5124c9a58`, with the `graph-*`
move applied, again against `main` at `2693e8025`, with the `linear-*`
move applied, and against `main` at `53f5e7098`, with the host model
catalogue move applied.

### Tasks

1. **Decide which remaining `core/` root groups become domain folders**, and move them one domain per pull request. Status: done (decided 2026-12-06; `graph-*` moved to `graph/`, `linear-*` with `linear-files/` to `linear/`, and the host model catalogue to `host-model-catalog/`, all on 2026-12-06).
2. **Add the lint patterns five existing folders lack**: `capabilities/`, `credentials/`, `linear-files/`, `push/` and `rich-interactions/`. Status: done (2026-12-03).

### 1. Decide which remaining `core/` root groups become domain folders

Decided 2026-12-06 (the recommended option below) and done: `graph-*`,
`linear-*` and the host model catalogue each moved in their own pull request
(see "Assumptions and decisions"). The decision covered those three groups
only; the mixed groups stay at the root (see "What stays at the root").

**Problem.** To-do 0012 moved every prefix group it planned into a
lint-enforced domain folder, but its goal was a `core/` root that holds only
the shared kernel and the composition root. The root still holds 289 source
files and 271 tests, and several of them form groups as large as the domains
that moved: nothing shows or enforces their public surface, so any file can
still import their internals.

**Context.** The procedure, the codemod and the way a folder's surface and
exceptions are chosen are in
[`backend-domain-folders.md`](../../development/backend-domain-folders.md);
the boundary rules are in [`linting.md`](../../development/linting.md)
("Module boundaries"). Thirty-seven domain folders exist, each with an
`index.ts`; all 37 have both lint patterns, and `host-model-catalog/`, the
38th, has had both since it was created on 2026-12-06 (the first 36 since task 2,
2026-12-03, and `graph/` since it was created on 2026-12-06).
`linear-files/` became `linear/` on 2026-12-06, when the `linear-*` root
files joined it. 0012 settled two placements before it was
retired: `keyed-record-format.ts` and `pi-model-catalog-seeding.ts` stay at
the root (the second beside `pi-catalog-probes.ts` and the
`host-model-catalog-*.ts` files), and `auto-pipeline*.ts` stays at the root.

**Investigation.** Counted on 2026-11-26 (source files without `test` in the
name, by first prefix segment): `graph-*` 58 (with 58 tests), `agent-*` 39,
`host-*` 11, `project-*` 8, `linear-*` 8 (beside the existing `linear-files/`
folder), `claude-*` 8, `worker-*` 7, `backend-*` 7, `validation-*` 6,
`bridge-*` 6, and smaller groups of four or fewer. `graph-*` is one subsystem
(the composable graphs of [`graphs.md`](../../architecture/graphs.md)).
`agent-*` is not one domain: it splits into `agent-tools*` (9),
`agent-branch-*` (6), `agent-mail-*` (3), `agent-provider-*`, `agent-voice-*`,
`agent-sign-*` and single files. `host-*` mixes the host model catalogue,
host maintenance and the suspend detector. No importer or dependency counts
were taken; they go stale within a day, so each slice measures its own.

**Decisions.**

- **How far should the root be split?**
  - **Move the cohesive groups one at a time, largest first: `graph-*`, then `linear-*` (into or beside `linear-files/`) and the host model catalogue (`host-model-catalog-*`, `host-catalog-seeds.ts`, `pi-model-catalog-seeding.ts`, `pi-catalog-probes.ts`) (recommended).**
    - Pros: each is a real subsystem with its own architecture doc or owner, so its `index.ts` is a meaningful surface; the codemod and the exception method are proven; one domain per pull request keeps conflicts small.
    - Cons: the root keeps the mixed groups (`agent-*`, `host-*` maintenance, `backend-*`) for longer.
  - **Declare what is left the shared kernel and stop.**
    - Pros: no churn; the planned domains, the busiest ones, are already enforced.
    - Cons: 289 files is not a kernel; `graph-*` alone is larger than most moved domains and keeps no boundary.
  - **Move every remaining prefix into a folder.**
    - Pros: matches 0012's goal literally.
    - Cons: `agent-*` and `host-*` are not domains; folders named after a word in a file name would group unrelated code and make the boundary meaningless.

### 2. Add the lint patterns five existing folders lack

Done 2026-12-03: see "Assumptions and decisions" below.

**Problem.** `capabilities/`, `credentials/`, `linear-files/`, `push/` and
`rich-interactions/` each have an `index.ts`, but neither `.oxlintrc.json`
override has a pattern for them, so a deep import into any of them is not
reported. [`linting.md`](../../development/linting.md) asks every new domain
folder to start with both patterns.

**Context.** They were created outside 0012's waves. To-do 7800 (retired
2026-11-11) did the same for `permission-rules/`, `opencode2/` and
`self-improvement/`, and 0012's task 6 for four earlier folders.

**Investigation.** Found on 2026-11-26 by checking every folder under
`apps/backend/src/core/` for an `index.ts` and a `**/<folder>/*` pattern;
the other 31 folders have both. `capabilities/index.ts` re-exports from
`commands/agent-support.ts`, an exception module of the commands domain. Importers outside each folder were not
counted.

**Decisions.**

- **How to add them?**
  - **One change for the five: point production importers at each `index.ts`, add both patterns, and name an exception wherever routing an importer through `index.ts` closes a runtime cycle (recommended).**
    - Pros: the same procedure and validation as task 6 of 0012 and to-do 7800; no file moves, so little conflict risk.
    - Cons: five folders' exception searches in one review.
  - **One change per folder.**
    - Pros: smaller reviews.
    - Cons: five full validation runs for what is mostly specifier rewrites.

## Assumptions and decisions

### Task 1: the user's decision, and the `graph-*` move

On 2026-12-06 the user took the recommended option: move the cohesive root
groups into domain folders one per pull request, largest first: `graph-*`,
then `linear-*`, then the host model catalogue. The first slice, against
`main` at `5124c9a58`, did `graph-*`:

- **What moved.** All 125 `core/graph-*.ts` files (67 sources, test support
  included, and 58 tests) moved to `core/graph/` with the prefix dropped
  (`graph-run-service.ts` is `graph/run-service.ts`), by
  `scripts/move-backend-modules.ts --prefix graph- --into graph`. Sub-prefixes
  stay flat in the file names (`graph/run-*.ts`, `graph/system-*.ts`), as
  earlier slices kept theirs. No `graph-*` file is left at the `core/` root;
  the graph stores stay in `storage/` and the graph commands in
  `commands/registry-graph*.ts`, which own them.
- **Surface.** `graph/index.ts` re-exports by name what production code
  outside the folder uses. Twenty production files import it, the
  composition root and the graph command registries included.
- **Exceptions.** Eight importers would close a runtime import cycle through
  `graph/index.ts`, because the graph runtime reaches them again: confirmed
  one at a time with oxlint, routing each alone through `index.ts` gave 6 to
  401 `import(no-cycle)` errors (`storage/graph-runs.ts` 401,
  `storage/graph-vocabulary-upgrade.ts` 234, `coordinator/status-wakes.ts`
  128, `coordinator/graph-actions.ts` 126, `capabilities/registry.ts` 24,
  `capabilities/manifest-signing.ts` 19, `capabilities/index.ts` 14,
  `review/graph-projection.ts` 6). They keep deep imports, so the six modules
  they use are named exceptions: `agent-builtins.ts`, `agent-state.ts`,
  `run-coordinator-status.ts`, `run-errors.ts`, `run-launch.ts` and
  `template-signing.ts`. The importer was kept deep rather than the module
  left out of `index.ts`, because the iterative module rule would have
  excluded nearly every module (the storage layer is reached by the whole
  graph runtime) and left `index.ts` without a surface; this is the
  `linear-files/` precedent. `run-errors.ts` and `run-launch.ts` stay
  re-exported for their other importers. No `tests/unit` file imports the
  domain, so that pattern has no exception.
- **Test support renamed.** `review/graph-interleaving-support.ts` became
  `review/graph-interleaving-test-support.ts`. It is test-only and imports
  four `graph/*test-support*` modules, which `index.ts` must not re-export;
  with the new name the `*test-support*` lint exemption covers it, so no
  test support had to become a named exception.
- **References.** The codemod rewrote paths in code, tests and docs; bare
  file names in comments and living docs were rewritten by hand (siblings
  inside `graph/`, `graph/<name>.ts` elsewhere in the backend and docs, the
  full backend path in protocol comments). Flake records, plans and dated
  reports keep the old names, as earlier slices left them.

### Task 1: the `linear-*` move, into one `linear/` folder

The second slice, against `main` at `2693e8025`:

- **Shape: one `linear/` folder, `linear-files/` folded in.** The eight
  `core/linear-*.ts` sources and their three tests and the ten
  `linear-files/` files (index, six sources, three tests) are all in
  `core/linear/`, moved with a `--map` file by
  `scripts/move-backend-modules.ts`. `linear.ts`, the GraphQL client, is
  `linear/client.ts`; the other root files drop the prefix
  (`linear-merged-label.ts` is `linear/merged-label.ts`); the
  `linear-files/` modules take a `files-` sub-prefix
  (`linear-files/service.ts` is `linear/files-service.ts`), except
  `issue-files.ts`, which keeps its name. `linear-files/index.ts` became
  `linear/index.ts`, so its importers moved with it.
  - Options: (a) a `linear/` folder beside `linear-files/`; (b) the root
    files moved into `linear-files/` under that name; (c) one `linear/`
    folder holding both (chosen).
  - (a) keeps `linear-files/` untouched, but leaves two Linear domains, the
    files one importing the other's client and boards. (b) is one folder,
    but its name says "files" for a domain that is mostly the client,
    boards and write drains. (c) gives one domain with one surface, at the
    cost of renaming ten files that had just been given a boundary.
  - (c) was chosen because the ticket asked for one clear Linear domain and
    `linear-files/` already depended on `linear.ts` and `linear-boards.ts`.
    A flat folder with a `files-` sub-prefix follows the layout rule in
    [`backend-domain-folders.md`](../../development/backend-domain-folders.md)
    (a sub-prefix stays in the file name rather than becoming a subfolder).
- **Surface.** `linear/index.ts` re-exports by name what production code
  outside the folder uses: the client, boards, completion comments, merged
  labels, the write drain and relay, the sync state and the file service.
  Eleven production files import it, the composition root, the three Linear
  command registries, the backend runtime, the PR monitor runtime, the
  GitHub completion comments, the node Linear sync and the three OpenCode 2
  modules.
- **Exceptions.** Only the two `linear-files/` already had, renamed:
  `linear/files-authorization.ts` and `linear/files-tool.ts`, for
  `agent-tools.ts`. Rechecked with oxlint: routing its
  `files-authorization.ts` import through `linear/index.ts` still gives 34
  `import(no-cycle)` errors. No other importer closes a cycle (with all
  eleven routed through `index.ts`, oxlint reports no `import(no-cycle)`
  error); the storage layer imports nothing from the Linear modules. No
  `tests/unit` file imports the domain.
- **Lint.** The `linear-files/` patterns in both `.oxlintrc.json`
  overrides became `linear/` patterns; the folder count stays at 37.
- **References.** The codemod rewrote paths in code, tests and docs; bare
  file names in comments and living docs were rewritten by hand. The
  runtime directory `.orkestrator/linear-files/`, the protocol module
  `@orkestrator/protocol/linear-files` and the
  `build-pipeline/linear-files.test.ts` file keep their names: they are not
  the backend folder. Flake records, plans and dated reports keep the old
  names, as earlier slices left them.

### Task 1: the host model catalogue move, into `host-model-catalog/`

The third and last slice, against `main` at `53f5e7098`:

- **What moved.** Five sources and four tests, with a `--map` file by
  `scripts/move-backend-modules.ts`, into `core/host-model-catalog/`, named
  after the group the decision named:
  `host-model-catalog-refresh.ts` is `refresh.ts`,
  `host-model-catalog-seed.ts` is `seed.ts`,
  `host-model-catalog-stale-refresh.test.ts` is `stale-refresh.test.ts`,
  `host-catalog-seeds.ts` is `seeds.ts` (it holds `HostCatalogSeeds`),
  `pi-model-catalog-seeding.ts` is `pi-seeding.ts` and
  `pi-catalog-probes.ts` is `pi-probes.ts`, with their tests beside them.
  This reverses 0012's placement of `pi-model-catalog-seeding.ts` at the
  root, which it made because the model catalogue had no folder.
  `codex-live-model-catalog.ts` and `models.ts` stay at the root: the
  decision did not name the first, which reads an environment's
  already-running Codex bridge for the model commands rather than starting a
  host probe, and the second is shared by every domain.
- **Surface.** `host-model-catalog/index.ts` re-exports the refresher, the
  seed and stale-refresh functions and the Pi probe. Four production files
  import it: `agent-accounts/accounts.ts`, `commands/registry.ts`,
  `commands/registry-types.ts` and `commands/registry-projects.ts`.
- **Exceptions.** `seeds.ts` and `pi-probes.ts`, for
  `local-server-runtime.ts`, which owns the runtime's `catalogSeeds` and
  `piCatalog`. Routing it through `index.ts` gives 33 `import(no-cycle)`
  errors with oxlint, because `index.ts` reaches `commands/servers.ts`,
  which imports `local-server-runtime.ts` at runtime; with it deep, none.
  Both modules are leaves with no backend imports and no other production
  importer outside the folder, so `index.ts` does not re-export them (the
  `linear/files-tool.ts` precedent). No `tests/unit` file imports the
  domain.
- **References.** The codemod rewrote paths in code and tests; bare file
  names in comments and living docs were rewritten by hand. Two flake
  records the codemod rewrote were reverted, and dated reports and to-do
  records of finished work keep the old names, as earlier slices left them.

### What stays at the root

The decision named three groups. The other root groups were not moved and
are not planned: `agent-*`, `host-*` maintenance, `backend-*` and the
smaller prefixes are not one domain each (the third option above), and
`keyed-record-format.ts` and `auto-pipeline*.ts` stay where 0012 placed
them. A later group that grows into a real subsystem gets its own to-do.

### Task 2: one change for the five folders, four exceptions

Chosen the recommended option: one change that adds both patterns
(`apps/backend/src/**` and `tests/unit/**`) for `capabilities/`,
`credentials/`, `linear-files/`, `push/` and `rich-interactions/`, and points
the 22 production files that deep-imported them (the composition root
included) at each folder's `index.ts`.
`capabilities/`'s pattern uses `**` so it also covers `provider-adapters/`;
the other four have no subfolder and use `*` like the earlier domains.

The exceptions were found by applying each importer's rewrite alone and
counting `import(no-cycle)` errors, then confirming the combined set at zero:

- `capabilities/native-ownership.ts` and `capabilities/security.ts`, for
  `portable-inputs.ts` (routing it through `capabilities/index.ts` closed five
  cycles). They are left out of `index.ts`, which still re-exports
  `CapabilityError` from `security.ts` for the command registry.
- `linear-files/authorization.ts` and `linear-files/tool.ts` (since
  2026-12-06 `linear/files-authorization.ts` and `linear/files-tool.ts`), for
  `agent-tools.ts` (34 cycles, the service reaching the agent tools server
  again). `authorization.ts` is still re-exported from `index.ts` for the
  OpenCode 2 modules; `tool.ts` is not, since `agent-tools.ts` is its only
  importer.

`credentials/`, `push/` and `rich-interactions/` needed no exception: the
storage layer imports their record stores and layouts through `index.ts`
without a cycle. No `tests/unit` file imported any of the five, so that
override has no exception. Each folder's `index.ts` header and
[`linting.md`](../../development/linting.md) name the exceptions.

## Constraints and rationale

- Pure moves only: no behaviour, command, contract or persisted-data change,
  and no back-compat shims or re-export stubs at old paths.
- One domain per pull request, merged quickly, because every slice rewrites
  import paths that open branches touch.

## Related

- [`backend-domain-folders.md`](../../development/backend-domain-folders.md):
  the layout, the codemod, the exception method and the type-level cycle
  measurements, with the decisions of 0012's last step.
- To-do 0012 (retired 2026-11-26; read it with
  `git show 8950e12e2:docs/todo/backend-structure/0012-backend-core-domain-folders.md`).
