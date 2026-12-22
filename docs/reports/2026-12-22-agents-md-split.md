# Root AGENTS.md split

Status: Reference — where each section removed from the root `AGENTS.md` went,
and which rules were corrected on the way. Written 2026-12-22 against `main` at
`27af89592`. Keep it until the pull request that made the split has been
reviewed and merged, then delete it.

The root file had been split into area files, then refilled by the next merge an hour later. At
`27af89592` it was 142,354 bytes, repeated most of the area files and had
fallen behind them. It is now under 32 KiB (32,768 bytes), Codex's documented
default for project instructions. Read the old file with
`git show 27af89592:AGENTS.md`.

Each removed section was compared, sentence by sentence, with its destination
before it was deleted. Where the destination already held the rule, its copy
stayed. Where the root held something the destination lacked, it was added.

## Where each section went

| Section of the old root file | Now in |
| --- | --- |
| Show every visual change as an image (details) | The rule stays in the root; how to render, save and embed is in [visual-previews.md](../development/visual-previews.md) |
| Merging `main` into a branch | Short rule in the root; merge drivers and simulation in [git-workflow.md](../development/git-workflow.md) |
| Releases | [releasing.md](../development/releasing.md), "Rules for an agent cutting a release" |
| OpenCode | [agent-engines.md](../architecture/agent-engines.md#maintaining-the-opencode-integration) |
| Choosing validation for a change; Documentation-only merge-conflict resolution | [testing-guide.md](../development/testing-guide.md#choosing-validation-for-a-change) |
| Updating Bun and lockfiles | [upgrade-agents.md](../development/upgrade-agents.md#updating-bun-and-lockfiles) |
| Formatting, Linting and Typechecking (details) | [linting.md](../development/linting.md); the everyday commands stay in the root |
| Application Version Bumps | [releasing.md](../development/releasing.md) |
| Public CLI contract | [public-cli.md](../architecture/public-cli.md), "Rules when changing it" |
| Key Files: Frontend | [apps/web/AGENTS.md](../../apps/web/AGENTS.md) |
| Key Files: Claude bridge | [bridges/claude-bridge/AGENTS.md](../../bridges/claude-bridge/AGENTS.md) |
| Key Files: Codex bridge | [bridges/codex-bridge/AGENTS.md](../../bridges/codex-bridge/AGENTS.md); the rules every bridge shares (activity, dispatch, attach) in [bridges/AGENTS.md](../../bridges/AGENTS.md) |
| Key Files: Pi bridge | [bridges/pi-bridge/AGENTS.md](../../bridges/pi-bridge/AGENTS.md) |
| Key Files: Cursor bridge | [bridges/cursor-bridge/AGENTS.md](../../bridges/cursor-bridge/AGENTS.md) |
| Tab close and conversation retention | [bridges/AGENTS.md](../../bridges/AGENTS.md) |
| Native slash commands | [bridges/AGENTS.md](../../bridges/AGENTS.md) and [native-agent-commands.md](../architecture/native-agent-commands.md) |
| Coordinator qualification | [coordinator.md](../architecture/coordinator.md#changing-qualification) |
| Coordinator shell allowlist | [bridges/claude-bridge/AGENTS.md](../../bridges/claude-bridge/AGENTS.md) |
| Key Files: Backend | Root "Stack and Layout"; stores in [storage.md](../architecture/storage.md); preloads in [renderer-security.md](../architecture/renderer-security.md) |
| Key Files: Docker; Docker Base Image; Playwright; Environment storage and lifecycle; Network Isolation | [docker/AGENTS.md](../../docker/AGENTS.md) |
| Configuration Storage | [storage.md](../architecture/storage.md); the data directory stays in the root |
| Testing; Parallelism; `mock.module()` rules; snapshot-and-restore pattern | [testing-guide.md](../development/testing-guide.md) |
| Flaky Test Tracking | [flaky-tests/0000-index.md](../tests/flaky-tests/0000-index.md) and [testing-guide.md](../development/testing-guide.md); the short rule stays in the root |
| Driving the app with the `orkestrator` CLI | [cli-testing.md](../development/cli-testing.md) |
| Required frontend-to-browser test cycle | [agent-testing.md](../development/agent-testing.md) |
| Development Commands | Root "Task Runner"; the image build in [docker/AGENTS.md](../../docker/AGENTS.md) |
| UI Components; Loading states; State Management | [apps/web/AGENTS.md](../../apps/web/AGENTS.md) |
| Sorting to-dos | [docs/README.md](../README.md#sorting-to-dos) |

These stay in the root in full: pull request policy, background-work
invariants, unhandled rejections, class splitting, "Production Orkestrator
shares this host" (processes and Docker), secrets, reporting checks, decision
records, keeping references current, and the `## Orkestrator` section, which is
unchanged.

## Rules that were corrected

Two copies disagreed, or the code disproved the text. The code decided.

| Rule | Old text | Now |
| --- | --- | --- |
| Claude: what marks a control as draining | Root: `closeTurnInput()` is the one place | The two places the area copy names, `drainClaudeRuntime()` and `takeQueryControls` |
| Codex and shared bridge rules: dispatch answers `lost` and `absent`, policy amendments | Root copy older and shorter | The fuller area copies |
| Pi: cancelling during preflight | Root named an SDK version | The area copy, which describes the behaviour |
| Cursor: when the saved state outgrows its limit | Area copy was the weaker one | The root's wording: transcripts are cut oldest-touched first, and a publication that cannot fit fails with an error |
| Coordinator shell allowlist | Root copy older | The area copy, which matches the parser |
| Docker: capabilities a runtime lacks | Root omitted `NET_RAW` | Dropped as well |
| Docker: where GitHub's address ranges come from | Area copy: always resolved live | Hourly seed under a day old, then a live fetch, then a copy under a week old, else the firewall fails closed |
| Docker: default allowed domains | Area copy omitted mise | Listed |
| `mock.module()` scope | Root: global across test files | Bun 1.5 isolates mocks between files; within one file they persist |
| Test runner's worker plan and kept output | Root and guide both behind the code | As `planWorkers` computes it; the head, the tail and failure reports are kept |
| OpenCode outside an agent-test profile | Root and guide: falls back to `PATH` | Managed toolchain only, as for Cursor, Grok and Antigravity |

## The size guard

`mise run guards` checks every `AGENTS.md`
([linting.md](../development/linting.md#instruction-file-sizes)). The root is
fixed at 32,768 bytes. Each area file that existed has a recorded ceiling at
its size after this change; new ones get 32,768 bytes. The update command only
lowers a ceiling. Raising one takes a hand edit of
`tests/source-guards/instruction-file-limits.json`, which shows in the diff.
