# Desktop capture bitmap comparison

**Recommendation — adopt direct reads for motion detection.** At 2,000 × 2,000, passing both `toBitmap()` results straight to the comparison saved about 31 MiB of peak resident memory and 6.7–7.0 ms of main-thread time. Both runs found the same masks. The smallest case used less memory but took 0.3–0.4 ms longer. The benefit on larger captures and the simpler read path justify removing the two copies without a size threshold.

This is a benchmark and a proposed change. The shipped [image helper](../../apps/desktop/electron/browser-preview-capture-image.ts) still makes the copies. Keep the private writable copy in `maskCaptureImage` even if the comparison changes. The evidence comes from one Mac: to-do [8379](../todo/previews-and-annotations/8379-direct-capture-comparison-reads.md) reruns the parity checks on Linux and Windows and tracks the change itself.

## Results

12 December 2026, Apple M5 Pro, macOS 27.2 arm64, Electron 45.4.1 (Node 24.22.3), Bun 1.4.4. The capture helper, its caller and [raster comparison](../../packages/protocol/src/web-annotations-diff.ts) at `1df104514` match the [efficiency review](../reports/2026-12-12-repository-efficiency.md#additional-opportunities-to-measure) baseline `81d6da004`.

Each pair is **copied → direct**. Each number is the median of ten fresh processes. The last two columns repeat the experiment in a second run.

| Native pixels and scale | Comparison pixels | Peak RSS (MiB) | Main thread (ms) | Repeat peak RSS (MiB) | Repeat main thread (ms) |
| --- | --- | ---: | ---: | ---: | ---: |
| 800 × 500 at 1× | 800 × 500 | 135.52 → 132.51 | 5.71 → 6.00 | 135.48 → 132.49 | 5.65 → 6.03 |
| 1,600 × 1,000 at 2× | 1,600 × 1,000 | 164.08 → 151.67 | 16.47 → 14.74 | 164.11 → 151.72 | 15.81 → 13.54 |
| 2,000 × 2,000 at 1× | 2,000 × 2,000 | 219.26 → 188.43 | 32.02 → 25.00 | 219.05 → 188.39 | 31.62 → 24.92 |
| 2,560 × 1,600 at 2× | 2,000 × 1,250 | 216.25 → 197.00 | 36.59 → 32.84 | 216.27 → 196.95 | 38.22 → 34.68 |

To separate the bitmap cost from the rest of Electron, the first run also measured each process's rise above its own starting resident set and the increase in V8 external memory at the first deadline read, with both input buffers live.

| Comparison pixels | Peak above start (MiB) | External increase (bytes) | Fewer external bytes |
| --- | ---: | ---: | ---: |
| 800 × 500 | 7.16 → 4.16 | 6,462,222 → 3,262,222 | 3,200,000 |
| 1,600 × 1,000 | 26.15 → 13.86 | 25,662,222 → 12,862,222 | 12,800,000 |
| 2,000 × 2,000 | 62.91 → 32.16 | 64,062,222 → 32,062,222 | 32,000,000 |
| 2,000 × 1,250 | 59.24 → 39.93 | 40,062,222 → 20,062,222 | 20,000,000 |

The external differences in both runs equal two four-byte-per-pixel copies at the **compared** size. RSS includes native image storage, allocator effects, code and the JS heap. External memory is a point sample of allocations tracked by V8 and can include unreachable buffers awaiting collection. The two measures overlap and must not be added. Every timed call set a new process RSS high-water mark in both runs, so the rise above start is the comparison's own growth. `maxRSS` is a lifetime peak: a trial whose comparison stays below a peak set earlier, by Electron startup or fixture setup, would count that earlier peak as growth. The launcher therefore reports `medianGrowthMiB` only when `newPeaks` equals `trials`, and otherwise reports the same figure as `growthUpperBoundMiB`, with `medianGrowthMiB` null and a warning on standard error.

## Ownership and parity

[Electron's NativeImage contract](https://www.electronjs.org/docs/latest/api/native-image#imagetobitmapoptions) says `toBitmap` returns a copy. Each sample therefore owns a snapshot even when its temporary resized image goes out of scope. The comparison keeps both buffers in local variables, reads channels synchronously and returns geometry or an unavailable result. It neither writes nor retains pixels. A future adapter that returns a shared scratch buffer would break that assumption.

The [Electron checks](../../apps/desktop/scripts/benchmark-capture-bitmaps-runtime.ts) ran outside the measurements. They observed both actual buffer reads, checked distinct backing stores and compared all bytes with snapshots after comparison and forced collection. Changing each disposable buffer in turn left the other reads and both original images intact. These checks covered 1×, 2×, an image with both representations and movement only at 2×, and a 2× pair resized to 1× output.

Both variants agreed on the following results, with a document scroll offset of (3, 11).

- Identical images gave an empty mask. The black block at (32, 16) gave one 16 × 16 region at (35, 27) in all four cases.
- Forty isolated changes exceeded the 32-region limit and yielded one 624 × 48 bounding box at (3, 11) on every comparison path: native 1×, the 2× representation of a multiscale pair whose 1× representation is blank, and a 2,560 × 1,600 2× pair resized to the 2,000-pixel ceiling.
- A clock advancing past the one-second deadline after the first 32 rows yielded `null` in every case. Missing bitmap access and mismatched dimensions also yielded `null`. An unavailable mask stays distinct from an empty one.
- Redacting the block on both samples before resizing produced the expected opaque bytes throughout the rectangle, preserved every other pixel and gave an empty motion mask. The [capture caller](../../apps/desktop/electron/browser-preview-capture.ts) still applies the union of sensitive rectangles to both samples and refuses incomplete masking.

## Reproduce

From a checkout with dependencies installed and a display available to Electron, run the following twice for the two tables' source measurements. On Linux use an isolated display as described in [agent testing](agent-testing.md#electron-specs-and-their-display).

```sh
mise run test:logged -- --name capture-bitmaps --show-output -- mise run bench:capture-bitmaps
```

To run only the parity and ownership checks in both variants, which takes seconds, pass `--verify`:

```sh
mise run bench:capture-bitmaps -- --verify
```

The parts that need no display run in the default suite: [`benchmark-capture-bitmaps.test.ts`](../../apps/desktop/tests/benchmark-capture-bitmaps.test.ts) checks that the helper still has exactly the two copy sites the launcher rewrites, that the direct variant leaves the redaction copy alone, and how the summary treats trials that kept an earlier RSS peak. The Electron checks themselves are not a validation gate; rerun them with `--verify` after changing the capture helper or upgrading Electron.

The [launcher](../../apps/desktop/scripts/benchmark-capture-bitmaps.ts) builds two temporary bundles from the same source. Only the direct bundle unwraps the two `Buffer.from` returns in `comparableBitmap`. It fails if those exact sites change. It compares the verification outputs, alternates which variant runs first in each pair of trials and checks every timed result against the first copied result. It removes the bundles and disposable profile on exit.

Each process warms the same native reads and pixel loop five times on 256 × 256 images, prepares the synthetic pair, then requests two collections. `performance.now()` brackets one synchronous `unstableRegionsBetween` call, including sizing, optional resize, extraction, copies where applicable, one memory probe, comparison and coordinate conversion. `process.resourceUsage().maxRSS` records the kernel peak through the end of that call. The launcher prints medians, timing ranges and how often the peak rose (`newPeaks` of `trials`).

These are main-thread wall times on one machine. Individual ranges overlap, including 25.69–38.56 ms copied and 22.60–27.79 ms direct at the ceiling in the first run. The fixture uses real Electron images created from synthetic pixels. It excludes page capture, the wait between frames, redaction time, PNG encoding, other app activity and long-running allocator pressure. Recheck on other platforms or when changing Electron's image API. Treat these results as evidence for the comparison alone, without a CI timing threshold.
