/**
 * The number on the app icon: how many environments wait on the user, over
 * every window (docs/architecture/federation.md, "The alerts pane, the title
 * bar and the app icon").
 *
 * Each window works out which environments need the user from the same list its
 * alerts pane shows, and reports their keys. Two windows usually report the
 * same ones, so the badge is the size of the union, never a sum. A window that
 * closes is forgotten; with none open there is no badge.
 *
 * It also settles which window shows a desktop notification, because each has
 * its own storage partition and cannot see the others: one per event, and none
 * for an environment a focused window is showing.
 */
export interface AttentionReport {
  /** Keys (`environmentKey`) of the environments that need the user. */
  environments: string[];
  /** The environment this window shows while it has the user's focus. */
  viewing: string | null;
}

export interface AttentionWindowContents {
  readonly id: number;
  isDestroyed(): boolean;
  once(event: "destroyed", listener: () => void): unknown;
}

type SenderEvent = { sender?: { id: number } };

const MAX_KEY_LENGTH = 2048;
const MAX_REPORTED = 5_000;
/** Notified events remembered, so two windows never show one twice. */
const MAX_CLAIMS = 512;

const isKey = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_KEY_LENGTH;

/** Validates what a renderer sent; throws on anything else. */
export function parseAttentionReport(value: unknown): AttentionReport {
  const { environments, viewing } = (value ?? {}) as Partial<Record<string, unknown>>;
  if (
    !Array.isArray(environments) ||
    environments.length > MAX_REPORTED ||
    !environments.every(isKey) ||
    (viewing !== null && !isKey(viewing))
  )
    throw new Error("Expected the environments that need attention");
  return { environments, viewing };
}

export class AttentionBadge {
  private readonly windows = new Map<number, AttentionReport>();
  private readonly watched = new Set<number>();
  private readonly claimed = new Set<string>();
  private shown = 0;

  constructor(
    private readonly options: {
      platform: NodeJS.Platform;
      /** Electron's `app.setBadgeCount`: false, or no effect, where unsupported. */
      setBadgeCount(count: number): unknown;
      /** The live contents of an IPC sender, never a renderer-supplied id. */
      lookup(id: number): AttentionWindowContents | undefined;
    },
  ) {}

  report(event: SenderEvent, value: unknown): void {
    const report = parseAttentionReport(value);
    const contents = event.sender && this.options.lookup(event.sender.id);
    if (!contents || contents.isDestroyed()) return;
    this.windows.set(contents.id, report);
    if (!this.watched.has(contents.id)) {
      this.watched.add(contents.id);
      contents.once("destroyed", () => {
        this.watched.delete(contents.id);
        this.windows.delete(contents.id);
        this.refresh();
      });
    }
    this.refresh();
  }

  /**
   * Whether the asking window should show this event's notification. The first
   * to ask does. `environment` is null for one worth showing even over its own
   * environment (a request on a tab the user may not see).
   */
  claim(attentionId: unknown, environment: unknown): boolean {
    if (!isKey(attentionId) || (environment !== null && !isKey(environment)))
      throw new Error("Expected an attention event to claim");
    if (this.claimed.has(attentionId)) return false;
    if (environment !== null)
      for (const { viewing } of this.windows.values()) if (viewing === environment) return false;
    this.claimed.add(attentionId);
    if (this.claimed.size > MAX_CLAIMS) this.claimed.delete(this.claimed.values().next().value!);
    return true;
  }

  private refresh(): void {
    const environments = new Set<string>();
    for (const report of this.windows.values())
      for (const key of report.environments) environments.add(key);
    if (environments.size === this.shown) return;
    this.shown = environments.size;
    // Electron has no count badge on Windows; elsewhere it may still refuse.
    if (this.options.platform === "win32") return;
    try {
      this.options.setBadgeCount(this.shown);
    } catch {
      // The badge is a convenience: the pane and the title bar still count.
    }
  }
}
