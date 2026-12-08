/**
 * What the "Sync across machines" dialog shows and sends, as plain data so
 * the wording and the plan are tested without rendering.
 */
import type {
  FileSyncComparison,
  FileSyncOutcome,
  FileSyncTarget,
} from "@orkestrator/protocol/file-sync";

/** One ticked machine's comparison as the dialog holds it. */
export interface HeldComparison extends FileSyncComparison {
  /** The source as it was when this machine was compared. */
  sourceFingerprint: string;
}

export interface SyncPlan {
  /** Machines whose differing copy is replaced. */
  overwrite: string[];
  /** Machines that have no copy yet. */
  create: string[];
  /** Ticked machines that already have the same file. */
  same: string[];
  /** What is sent: every successfully compared row, with the fingerprint the user saw. */
  targets: FileSyncTarget[];
  sourceFingerprint: string | null;
  /** Comparisons disagree about the source: it changed while they ran. */
  sourceChanged: boolean;
  /** A ticked machine is still being compared. */
  pending: boolean;
}

export function planSync(
  ticked: readonly string[],
  comparisons: ReadonlyMap<string, HeldComparison | "loading">,
): SyncPlan {
  const plan: SyncPlan = {
    overwrite: [],
    create: [],
    same: [],
    targets: [],
    sourceFingerprint: null,
    sourceChanged: false,
    pending: false,
  };
  const sources = new Set<string>();
  for (const nodeId of ticked) {
    const comparison = comparisons.get(nodeId);
    if (!comparison || comparison === "loading") {
      plan.pending = true;
      continue;
    }
    if (comparison.status === "error" || !comparison.fingerprint) continue;
    sources.add(comparison.sourceFingerprint);
    plan.targets.push({ nodeId, fingerprint: comparison.fingerprint });
    if (comparison.status === "same") {
      plan.same.push(nodeId);
      continue;
    }
    (comparison.status === "new" ? plan.create : plan.overwrite).push(nodeId);
  }
  plan.sourceChanged = sources.size > 1;
  plan.sourceFingerprint = sources.size === 1 ? [...sources][0]! : null;
  return plan;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "You're about to overwrite 2 files on 2 machines and create the file on 1 machine." */
export function confirmationText(plan: Pick<SyncPlan, "overwrite" | "create">): string {
  const overwrite = plan.overwrite.length;
  const create = plan.create.length;
  if (overwrite > 0 && create > 0) {
    return `You're about to overwrite ${plural(overwrite, "file")} on ${plural(overwrite, "machine")} and create the file on ${plural(create, "machine")}.`;
  }
  if (overwrite > 0) {
    return `You're about to overwrite ${plural(overwrite, "file")} on ${plural(overwrite, "machine")}.`;
  }
  return `You're about to create the file on ${plural(create, "machine")}.`;
}

/** The short status beside a ticked machine. */
export function comparisonLabel(comparison: HeldComparison | "loading" | undefined): string {
  if (!comparison || comparison === "loading") return "Comparing…";
  switch (comparison.status) {
    case "same":
      return "Same";
    case "new":
      return comparison.added !== undefined ? `New file (+${comparison.added})` : "New file";
    case "text":
      return `+${comparison.added ?? 0} −${comparison.removed ?? 0}`;
    case "text-uncounted":
      return "Differs (line counts unavailable)";
    case "differs":
      return "Differs";
    default:
      return comparison.error ?? "Could not compare.";
  }
}

/** A text difference (or a new text file) can be previewed. */
export function canPreview(comparison: HeldComparison | "loading" | undefined): boolean {
  if (!comparison || comparison === "loading") return false;
  return (
    comparison.status === "text" ||
    comparison.status === "text-uncounted" ||
    (comparison.status === "new" && comparison.added !== undefined)
  );
}

export const OUTCOME_LABELS: Record<FileSyncOutcome, string> = {
  written: "Overwritten",
  created: "Created",
  skipped: "Already the same; skipped",
  changed: "Changed since it was compared; not overwritten",
  failed: "Failed",
  unknown: "Write unconfirmed",
};
