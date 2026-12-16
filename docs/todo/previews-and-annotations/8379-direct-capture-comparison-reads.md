# Direct capture comparison reads

## Task analysis

Analysed 2026-12-12 against `main` at `1df104514`. From efficiency ticket 09 and its review: the [capture bitmap benchmark](../../development/capture-bitmap-benchmark.md) originally recommended passing both `toBitmap()` results straight to the unstable-region comparison, when its evidence came from one Mac.

### Tasks

1. **Rerun the parity checks and the benchmark on Linux.** Status: done.
2. **Rerun the parity checks on Windows.** Status: open (user part in the [manual-test checklist](../manual-test/7568-manual-test-checklist.md)).
3. **Remove the two comparison copies in `comparableBitmap`.** Status: done.

### 1. Rerun the parity checks and the benchmark on Linux

**Problem.** Initially every measurement and every buffer-ownership check behind the recommendation ran on one macOS, Apple Silicon, Electron 45.4.1 machine. Electron's `toBitmap` copy semantics and the allocator's effect on peak RSS are platform code, so the recommendation was unproven on Linux.

**Context.** `mise run bench:capture-bitmaps -- --verify` ran the parity and ownership checks for both variants at `5c9024ac5`. Omitting `--verify` added the timed trials. Both need a display available to Electron; on Linux use an isolated display as described in [agent testing](../../development/agent-testing.md#electron-specs-and-their-display). A headless Linux node with such a display is agent work.

**Investigation.** The checks assert distinct backing stores, unchanged snapshots after comparison and collection, mutation isolation between reads and the original images, identical and moving masks, region-cap bounds through the native, multiscale and resized paths, the timed-out and unavailable results, and redaction. Both commands passed on 16 December 2026 under disposable Xvfb. The variants agreed on all masks. At the ceiling, median peak RSS fell from 244.11 to 213.54 MiB and time from 30.23 to 24.52 ms. See [Linux commands, machine and figures](../../development/capture-bitmap-benchmark.md#linux). Its summary reports `medianGrowthMiB` only when every timed call set a new RSS peak, otherwise `growthUpperBoundMiB`.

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

**Investigation.** Open. Run the shipping helper and record the Windows and Electron versions, exit status and printed `parity` line here. Compare with the [expected masks](../../development/capture-bitmap-benchmark.md#ownership-and-parity).

**Decisions.**

- **Should adoption wait for Windows?**
  - **No: adopt after task 1, and keep the Windows run as a check (recommended).**
    - Pros: Electron documents `toBitmap` as returning a copy on every platform, and the unit suite covers the comparison's read-only use.
    - Cons: a Windows-only aliasing bug would surface only through the manual run or a user report.
  - **Yes: wait for both platforms.**
    - Pros: complete evidence before the change.
    - Cons: blocks a measured saving on hardware the fleet lacks.

### 3. Remove the two comparison copies in `comparableBitmap`

**Problem.** `comparableBitmap` in `apps/desktop/electron/browser-preview-capture-image.ts` formerly wrapped both `toBitmap()` results in `Buffer.from`, adding 32,000,000 bytes at the 2,000 × 2,000 comparison ceiling.

**Context.** The comparison reads both buffers synchronously and never writes or retains them. `maskCaptureImage` must keep its own writable copy.

**Investigation.** Both native and resized paths now return the snapshots directly. The [fake-image tests](../../../apps/desktop/tests/browser-preview-capture-unstable.test.ts) detect a copy of either input and check read-only use, independent geometry, invalid lengths, timeout and redaction. The launcher now benchmarks the shipping helper alone. Verification and 40 timed trials passed under Xvfb after the change.

**Decisions.**

- **How should the change be covered?**
  - **Extend the fake `CaptureImageLike` suite in `apps/desktop/tests/browser-preview-capture-unstable.test.ts` to assert the comparison neither writes nor retains the returned buffers, and keep the redaction copy's test (recommended).**
    - Pros: runs in the default suite without a display.
    - Cons: a fake cannot prove Electron's own copy semantics; tasks 1 and 2 do that.
  - **Keep the Electron benchmark as the only coverage.**
    - Pros: real images.
    - Cons: needs a display, so it is not in the default suite.

## Assumptions and decisions

### Task 1. Linux evidence

Use the pre-change launcher for the paired measurements. Only two of ten direct 800 × 500 trials set a new RSS peak, so the growth figure for that case is an upper bound.

### Task 3. Ownership and coverage

Adopt direct reads for all sizes after Linux parity passed. Keep the writable redaction copy and the Electron ownership checks for Windows. The fake tests inspect the returned geometry and overwrite the inputs after comparison because garbage collection timing proved unreliable in repeated tests.

## Related

- [Capture bitmap benchmark](../../development/capture-bitmap-benchmark.md)
- [5540 capture PNG work on main](5540-capture-png-work-on-main.md)
- [Manual-test checklist](../manual-test/7568-manual-test-checklist.md) (task 2)
