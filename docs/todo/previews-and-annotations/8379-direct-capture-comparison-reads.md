# Direct capture comparison reads

## Task analysis

Analysed 2026-12-12 against `main` at `1df104514`. From efficiency ticket 09 and its review: the [capture bitmap benchmark](../../development/capture-bitmap-benchmark.md) recommends passing both `toBitmap()` results straight to the unstable-region comparison, but its evidence comes from one Mac.

### Tasks

1. **Rerun the parity checks and the benchmark on Linux.** Status: open.
2. **Rerun the parity checks on Windows.** Status: open (user part in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)).
3. **Remove the two comparison copies in `comparableBitmap`.** Status: open (depends on 1).

### 1. Rerun the parity checks and the benchmark on Linux

**Problem.** Every measurement and every buffer-ownership check behind the recommendation ran on one macOS, Apple Silicon, Electron 45.4.1 machine. Electron's `toBitmap` copy semantics and the allocator's effect on peak RSS are platform code, so the recommendation is unproven on Linux.

**Context.** `mise run bench:capture-bitmaps -- --verify` runs only the parity and ownership checks in both variants (seconds); without `--verify` it also runs the timed trials. Both need a display available to Electron; on Linux use an isolated display as described in [agent testing](../../development/agent-testing.md#electron-specs-and-their-display). A headless Linux node with such a display is agent work.

**Investigation.** The checks assert distinct backing stores, unchanged snapshots after comparison and collection, mutation isolation between reads and the original images, identical and moving masks, region-cap bounds through the native, multiscale and resized paths, the timed-out and unavailable results, and redaction. The launcher fails if the two variants disagree. Its summary reports `medianGrowthMiB` only when every timed call set a new RSS peak, otherwise `growthUpperBoundMiB`.

**Decisions.**

- **What evidence is enough on Linux?**
  - **The `--verify` run plus one full benchmark run, recorded in the benchmark document (recommended).**
    - Pros: proves ownership, which is the adoption condition, and shows whether the memory saving holds.
    - Cons: one more Electron run of about ten minutes.
  - **The `--verify` run alone.**
    - Pros: fastest.
    - Cons: says nothing about whether the saving is worth the change on Linux.

### 2. Rerun the parity checks on Windows

**Problem.** As task 1, for Windows. The fleet has no Windows host, so this is human-only.

**Context.** The run is `mise run bench:capture-bitmaps -- --verify` from a checkout with dependencies installed. The item is in the manual-test checklist under Service previews and web annotations.

**Investigation.** None yet.

**Decisions.**

- **Should adoption wait for Windows?**
  - **No: adopt after task 1, and keep the Windows run as a check (recommended).**
    - Pros: Electron documents `toBitmap` as returning a copy on every platform, and the unit suite covers the comparison's read-only use.
    - Cons: a Windows-only aliasing bug would surface only through the manual run or a user report.
  - **Yes: wait for both platforms.**
    - Pros: complete evidence before the change.
    - Cons: blocks a measured saving on hardware the fleet lacks.

### 3. Remove the two comparison copies in `comparableBitmap`

**Problem.** `comparableBitmap` in `apps/desktop/electron/browser-preview-capture-image.ts` wraps both `toBitmap()` results in `Buffer.from`, adding 32,000,000 bytes at the 2,000 × 2,000 comparison ceiling.

**Context.** The comparison reads both buffers synchronously and never writes or retains them. `maskCaptureImage` must keep its own writable copy.

**Investigation.** See the [benchmark results](../../development/capture-bitmap-benchmark.md#results). `apps/desktop/tests/benchmark-capture-bitmaps.test.ts` fails once the copy sites are gone, because the benchmark rewrites exactly those sites; the adoption change retires the benchmark's direct variant at the same time.

**Decisions.**

- **How should the change be covered?**
  - **Extend the fake `CaptureImageLike` suite in `apps/desktop/tests/browser-preview-capture-unstable.test.ts` to assert the comparison neither writes nor retains the returned buffers, and keep the redaction copy's test (recommended).**
    - Pros: runs in the default suite without a display.
    - Cons: a fake cannot prove Electron's own copy semantics; tasks 1 and 2 do that.
  - **Keep the Electron benchmark as the only coverage.**
    - Pros: real images.
    - Cons: needs a display, so it is not in the default suite.

## Related

- [Capture bitmap benchmark](../../development/capture-bitmap-benchmark.md)
- [5540 capture PNG work on main](5540-capture-png-work-on-main.md)
- [Manual-test checklist](../manual-test/7568-manual-test-checklist.md) (task 2)
