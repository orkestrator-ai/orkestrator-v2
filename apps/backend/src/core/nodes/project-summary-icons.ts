import { createHash } from "node:crypto";

import { isSummaryIconHash } from "@orkestrator/protocol/node-summaries";

/** Inline raster data URLs are ASCII, so their lengths equal their byte counts. */
export const MAX_SUMMARY_ICON_BYTES = 256 * 1024;

/**
 * The most icon hashes a summary read may name as already held. One node
 * summarizes at most `MAX_SUMMARY_PROJECTS` projects, so this covers every
 * icon it can show; anything past it is ignored and its bytes are sent.
 */
export const MAX_KNOWN_ICON_HASHES = 500;

/**
 * Keep optional icons within one node's budget, in project order. Never
 * mutate storage. An icon left out takes its hash with it, so a hash alone
 * always means "an icon the reader holds".
 */
export function boundSummaryIcons<T extends { icon?: string | null; iconHash?: string }>(
  projects: T[],
): T[] {
  let remaining = MAX_SUMMARY_ICON_BYTES;
  return projects.map((project) => {
    if (!project.icon) return project;
    if (project.icon.length <= remaining) {
      remaining -= project.icon.length;
      return project;
    }
    return withoutSummaryIcon(project);
  });
}

/** A project without its icon or the icon's hash. */
export function withoutSummaryIcon<T extends { icon?: string | null; iconHash?: string }>(
  project: T,
): T {
  if (!project.icon && !project.iconHash) return project;
  const { icon: _icon, iconHash: _iconHash, ...rest } = project;
  return rest as T;
}

/**
 * The name a summary read gives one icon's bytes (network-bytes plan 2003):
 * the first 32 hex digits of its SHA-256. A reader that already holds an icon
 * under this name is sent the name alone.
 */
export function summaryIconHash(icon: string): string {
  return createHash("sha256").update(icon).digest("hex").slice(0, 32);
}

/** A reader's `knownIconHashes`, bounded; anything malformed is not a hash it holds. */
export function parseKnownIconHashes(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  const known = new Set<string>();
  for (const entry of value.slice(0, MAX_KNOWN_ICON_HASHES)) {
    if (isSummaryIconHash(entry)) known.add(entry);
  }
  return known;
}

/**
 * Each icon named by its hash, and its bytes left out where the reader
 * already holds them. Projects without an icon are unchanged.
 */
export function withIconHashes<T extends { icon?: string | null }>(
  projects: T[],
  known: ReadonlySet<string>,
): Array<T & { iconHash?: string }> {
  return projects.map((project) => {
    if (!project.icon) return project;
    const iconHash = summaryIconHash(project.icon);
    if (!known.has(iconHash)) return { ...project, iconHash };
    const { icon: _icon, ...rest } = project;
    return { ...(rest as T), iconHash };
  });
}
