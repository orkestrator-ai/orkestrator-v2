import { ATTENTION_CHANNELS } from "./attention-ipc.js";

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
 *
 * And it carries what the user settled in one window (an alert read or
 * dismissed) to the others, for the same reason: a window left showing it as
 * new would keep the badge lit.
 */
export interface AttentionReport {
  /** Keys (`environmentKey`) of the environments that need the user. */
  environments: string[];
  /** The environment this window shows while it has the user's focus. */
  viewing: string | null;
}

/** An alert the user read or dismissed, by a key every window gives it alike. */
export interface AttentionDecision {
  key: string;
  removed: boolean;
}

export interface AttentionWindowContents {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, decisions: AttentionDecision[]): void;
  once(event: "destroyed", listener: () => void): unknown;
}

type SenderEvent = { sender?: { id: number } };

const MAX_KEY_LENGTH = 2048;
/**
 * As many as a window can list: 500 projects of 500 environments. A window
 * past it reports that many (`MAX_REPORTED_ENVIRONMENTS` in the renderer).
 */
const MAX_REPORTED = 250_000;
const MAX_DECISIONS = 5_000;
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

function parseDecisions(value: unknown): AttentionDecision[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_DECISIONS ||
    !value.every((entry) => isKey(entry?.key) && typeof entry.removed === "boolean")
  )
    throw new Error("Expected the alerts the user has settled");
  return value.map(({ key, removed }: AttentionDecision) => ({ key, removed }));
}

export class AttentionBadge {
  private readonly windows = new Map<number, AttentionReport>();
  /** What each window's user settled, while its alert is still raised there. */
  private readonly decisions = new Map<number, AttentionDecision[]>();
  /** What each window was last told of the others' decisions. */
  private readonly told = new Map<number, string>();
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
    const contents = this.sender(event);
    if (!contents) return;
    this.windows.set(contents.id, report);
    this.refresh();
  }

  /**
   * Takes everything the sending window has settled, replacing what it said
   * before, and tells every open window what the others have. A window that
   * opens later hears it in answer to its own first call.
   */
  share(event: SenderEvent, value: unknown): void {
    const decisions = parseDecisions(value);
    const contents = this.sender(event);
    if (!contents) return;
    this.decisions.set(contents.id, decisions);
    // The sender may have just reloaded, so what it was told before is no guide.
    this.told.delete(contents.id);
    for (const id of this.decisions.keys()) this.tell(id);
  }

  private tell(id: number): void {
    const contents = this.options.lookup(id);
    if (!contents || contents.isDestroyed()) return;
    const others = new Map<string, boolean>();
    for (const [other, decisions] of this.decisions)
      if (other !== id)
        for (const { key, removed } of decisions)
          others.set(key, removed || others.get(key) === true);
    const union = Array.from(others, ([key, removed]) => ({ key, removed }));
    const serialized = JSON.stringify(union);
    if (serialized === (this.told.get(id) ?? "[]")) return;
    this.told.set(id, serialized);
    contents.send(ATTENTION_CHANNELS.decisions, union);
  }

  /** The sending window, forgotten once it closes. */
  private sender(event: SenderEvent): AttentionWindowContents | undefined {
    const contents = event.sender && this.options.lookup(event.sender.id);
    if (!contents || contents.isDestroyed()) return undefined;
    const { id } = contents;
    if (!this.watched.has(id)) {
      this.watched.add(id);
      contents.once("destroyed", () => {
        this.watched.delete(id);
        this.windows.delete(id);
        this.decisions.delete(id);
        this.told.delete(id);
        this.refresh();
      });
    }
    return contents;
  }

  /**
   * Whether the asking window should show this event's notification: the first
   * to ask does, unless a focused window shows its environment.
   */
  claim(attentionId: unknown, environment: unknown): boolean {
    if (!isKey(attentionId) || !isKey(environment))
      throw new Error("Expected an attention event to claim");
    if (this.claimed.has(attentionId)) return false;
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
