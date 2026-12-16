# Desktop capture bitmap comparison

The [image helper](../../apps/desktop/electron/browser-preview-capture-image.ts) reads both snapshots directly for motion detection. At 2,000 × 2,000 this saved about 31 MiB of median peak resident memory on both Linux and macOS. Median main-thread time fell by 5.72 ms on Linux and 6.7–7.0 ms on macOS. The smallest Mac case took 0.3–0.4 ms longer. Redaction still paints a private copy. [8379](../todo/previews-and-annotations/8379-direct-capture-comparison-reads.md) tracks the outstanding Windows ownership check.

## Results

### Linux

16 December 2026, Intel Core Ultra 9 285H, Linux 7.2.15-1-omarchy x86_64, Electron 45.4.1 (Node 24.22.3), Bun 1.4.4. At `5c9024ac5`, both commands below exited 0 on disposable Xvfb 21.1.25 displays. The verification run reported zero timed trials. Both runs passed the ownership checks and produced the same [parity results](#ownership-and-parity) for both variants.

```sh
env -u DISPLAY -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u WAYLAND_SOCKET -u HYPRLAND_INSTANCE_SIGNATURE XDG_SESSION_TYPE=x11 xvfb-run -a mise run test:logged -- --name capture-bitmaps --show-output -- mise run bench:capture-bitmaps -- --verify
env -u DISPLAY -u WAYLAND_DISPLAY -u ELECTRON_OZONE_PLATFORM_HINT -u WAYLAND_SOCKET -u HYPRLAND_INSTANCE_SIGNATURE XDG_SESSION_TYPE=x11 xvfb-run -a mise run test:logged -- --name capture-bitmaps --show-output -- mise run bench:capture-bitmaps
```

Each pair is **copied → direct**, medians of ten fresh processes per variant. All 80 timed masks matched their fixture baseline.

| Native pixels and scale | Peak RSS (MiB) | Main thread (ms) | Growth (MiB) | External increase (bytes) |
| --- | ---: | ---: | ---: | ---: |
| 800 × 500 at 1× | 157.96 → 155.45 | 8.40 → 6.27 | 7.12 → ≤4.04 | 6,462,222 → 3,262,222 |
| 1,600 × 1,000 at 2× | 188.97 → 175.72 | 18.80 → 15.15 | 27.75 → 15.43 | 25,662,222 → 12,862,222 |
| 2,000 × 2,000 at 1× | 244.11 → 213.54 | 30.23 → 24.52 | 64.17 → 33.60 | 64,062,222 → 32,062,222 |
| 2,560 × 1,600 at 2× | 241.42 → 223.22 | 39.70 → 35.14 | 61.15 → 42.12 | 40,062,222 → 20,062,222 |

Only 2 of 10 direct 800 × 500 trials set a new RSS peak, so 4.04 MiB is an upper bound. Every other row set a new peak in all ten trials. The final fixture compares at 2,000 × 1,250. After adoption, both commands passed again with the shipping helper alone (40 timed trials, 213.66 MiB and 25.23 ms at the ceiling).

### macOS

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

With dependencies installed and a display available, use the two commands above on Linux. On other platforms start each command at `mise run test:logged`. Use `--verify` for ownership and expected masks alone, or omit it for verification followed by timed trials.

The [launcher](../../apps/desktop/scripts/benchmark-capture-bitmaps.ts) builds one temporary bundle using the shipping helper, checks each fixture against its first timed result and removes the bundle and disposable profile on exit. To reproduce the historical comparison, use `5c9024ac5` where the launcher also built a direct variant by removing the two comparison copies, checked parity between bundles and alternated trial order.

The default suite covers [RSS summaries](../../apps/desktop/tests/benchmark-capture-bitmaps.test.ts) and [direct reads, returned geometry and redaction isolation](../../apps/desktop/tests/browser-preview-capture-unstable.test.ts) without a display. Rerun Electron verification after changing the helper or upgrading Electron.

Each process warms the same native reads and pixel loop five times on 256 × 256 images, prepares the synthetic pair, then requests two collections. `performance.now()` brackets one synchronous `unstableRegionsBetween` call, including sizing, optional resize, extraction, copies where applicable, one memory probe, comparison and coordinate conversion. `process.resourceUsage().maxRSS` records the kernel peak through the end of that call. The launcher prints medians, timing ranges and how often the peak rose (`newPeaks` of `trials`).

These are machine-specific main-thread wall times. Individual ranges overlap, including 25.69–38.56 ms copied and 22.60–27.79 ms direct at the ceiling in the first Mac run. The fixture uses real Electron images created from synthetic pixels. It excludes page capture, the wait between frames, redaction time, PNG encoding, other app activity and long-running allocator pressure. Recheck on other platforms or when changing Electron's image API. Treat these results as evidence for the comparison alone, without a CI timing threshold.
