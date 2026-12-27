/**
 * The tools a starting profile downloads, kept out of the time it has to
 * become ready.
 *
 * A fresh profile fetches its pinned tools before Electron. That takes seconds
 * or many minutes depending on the link, so counting it as startup failed
 * healthy profiles on slow ones. The launcher publishes how far the download
 * is in `status.json`, and the one-shot runner stops its readiness clock while
 * that is there. The download has limits of its own instead: it may take long,
 * but not stand still.
 */
import type { ToolchainProgress } from "@orkestrator/toolchain/manager";
import type { RuntimeToolDownload } from "../../electron/runtime-profile.js";

/** At most one status write per this long; the runner polls four times a second. */
const PUBLISH_INTERVAL_MS = 1_000;

/**
 * Turns the toolchain manager's per-tool progress into the manifest's
 * `toolDownload`, and hands it to `publish` at once and then at most every
 * second. A check of tools that are already installed downloads nothing and
 * publishes nothing.
 */
export function toolDownloadPublisher(
  publish: (download: RuntimeToolDownload) => void,
  now: () => number = () => performance.now(),
): (progress: ToolchainProgress) => void {
  const tools = new Map<string, { received: number; total: number }>();
  let publishedAt: number | undefined;
  return (progress) => {
    if (progress.phase !== "downloading" || !progress.tool) return;
    const known = tools.get(progress.tool);
    tools.set(progress.tool, {
      received: progress.bytesReceived ?? known?.received ?? 0,
      total: progress.bytesTotal ?? known?.total ?? 0,
    });
    const all = [...tools];
    const unfinished = all.filter(([, tool]) => tool.received < tool.total);
    const at = now();
    // The end of the download is always published: it restarts the clock.
    if (
      unfinished.length > 0 &&
      publishedAt !== undefined &&
      at - publishedAt < PUBLISH_INTERVAL_MS
    )
      return;
    publishedAt = at;
    publish({
      tools: unfinished.map(([name]) => name),
      bytesReceived: all.reduce((sum, [, tool]) => sum + tool.received, 0),
      bytesTotal: all.reduce((sum, [, tool]) => sum + tool.total, 0),
    });
  };
}

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);

/** `codex, gh: 12.4 of 98.0 MB`. */
export function describeToolDownload(download: RuntimeToolDownload): string {
  return `${download.tools.join(", ")}: ${megabytes(download.bytesReceived)} of ${megabytes(download.bytesTotal)} MB`;
}

/**
 * How long a download may show no new bytes before the runner gives up. The
 * launcher fails first and names the tool: its own idle limit is 60 s, twice
 * when a retry gets nothing either. This covers a launcher that hangs.
 */
export const TOOL_DOWNLOAD_STALL_MS = 180_000;
/** The longest one profile's downloads may take, however steadily they run. */
export const TOOL_DOWNLOAD_LIMIT_MS = 1_800_000;
/** A line this often keeps a slow download visible, and the caller's no-output limit away. */
const REPORT_INTERVAL_MS = 30_000;

/**
 * One profile's startup deadline. `observe` takes each status the runner reads;
 * the time up to a status that shows a download is given back.
 */
export class ReadinessClock {
  private deadline: number;
  private observedAt: number;
  private downloadMs = 0;
  private reportedAt: number | undefined;
  private progress: { bytes: number; at: number } | undefined;

  constructor(
    startupTimeoutMs: number,
    private readonly report: (line: string) => void,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.observedAt = this.now();
    this.deadline = this.observedAt + startupTimeoutMs;
  }

  remainingMs(): number {
    return this.deadline - this.now();
  }

  /** Whether the last status showed a download, so the deadline is standing still. */
  get downloading(): boolean {
    return this.progress !== undefined;
  }

  /** Throws when a download stands still or takes longer than its limit. */
  observe(download: RuntimeToolDownload | undefined): void {
    const at = this.now();
    const elapsed = at - this.observedAt;
    this.observedAt = at;
    // Once every byte is here, checking and unpacking them is the host's work.
    if (!download || download.bytesReceived >= download.bytesTotal) {
      this.progress = undefined;
      return;
    }
    this.deadline += elapsed;
    this.downloadMs += elapsed;
    if (this.progress?.bytes !== download.bytesReceived)
      this.progress = { bytes: download.bytesReceived, at };
    if (at - this.progress.at >= TOOL_DOWNLOAD_STALL_MS)
      throw new Error(
        `Tool download stalled: nothing received for ${Math.round((at - this.progress.at) / 1_000)}s (${describeToolDownload(download)})`,
      );
    if (this.downloadMs >= TOOL_DOWNLOAD_LIMIT_MS)
      throw new Error(
        `Tool download did not finish within ${TOOL_DOWNLOAD_LIMIT_MS / 60_000} minutes (${describeToolDownload(download)})`,
      );
    if (this.reportedAt === undefined || at - this.reportedAt >= REPORT_INTERVAL_MS) {
      this.reportedAt = at;
      this.report(`Downloading tools (not counted as startup) ${describeToolDownload(download)}`);
    }
  }
}
