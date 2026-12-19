/**
 * Domain inventory claims in `docs/architecture/version-compatibility.md`
 * checked against the contract manifest
 * (docs/architecture/version-compatibility.md, "The manifest, the ratchet and
 * CI").
 *
 * The guide's client-adapter paragraphs state a domain's current version, its
 * minimum and how many commands it has. Those figures are prose, so they
 * drifted silently when commands were added (the "Terminals, files and Claude
 * tmux" paragraph said 26 and 28 commands, all at version 1, while the
 * manifest had 27 at version 2 and 29). A claim written in the canonical form
 *
 *   `terminals` is at version 2 (min 1) with 27 commands
 *
 * (line breaks allowed between words) is read as data and compared with the
 * manifest's `domains` entry and its per-domain count of `commands`
 * (events are not commands). `REQUIRED_INVENTORY_CLAIMS` names the paragraphs
 * that must state every one of their domains this way, so rewording a claim
 * out of the canonical form fails rather than escaping the check.
 *
 * Only plain string and object handling, so the root suite runs it without
 * loading the registry.
 */

/** The document the claims live in, relative to the repository root. */
export const INVENTORY_DOCUMENT = "docs/architecture/version-compatibility.md";

/**
 * Paragraphs (the bold title of a `- **Title**` bullet) whose domains must each
 * have a canonical claim inside that bullet.
 */
export const REQUIRED_INVENTORY_CLAIMS: Readonly<Record<string, readonly string[]>> = {
  "Terminals, files and Claude tmux": ["terminals", "files", "claude-tmux"],
};

export interface InventoryClaim {
  readonly domain: string;
  readonly version: number;
  readonly min: number;
  readonly commands: number;
  /** 1-based line where the claim starts. */
  readonly line: number;
}

/** The slice of the manifest the check reads. */
export interface InventoryManifest {
  readonly domains: Readonly<Record<string, { readonly version: number; readonly min: number }>>;
  readonly commands: Readonly<Record<string, { readonly domain: string }>>;
}

const CLAIM =
  /`([a-z][a-z0-9-]*)`\s+is\s+at\s+version\s+(\d+)\s+\(min\s+(\d+)\)\s+with\s+(\d+)\s+commands\b/g;

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Every canonical claim in `markdown`, in document order. */
export function parseInventoryClaims(markdown: string, firstLine = 1): InventoryClaim[] {
  const claims: InventoryClaim[] = [];
  for (const match of markdown.matchAll(CLAIM)) {
    claims.push({
      domain: match[1]!,
      version: Number(match[2]),
      min: Number(match[3]),
      commands: Number(match[4]),
      line: firstLine - 1 + lineAt(markdown, match.index),
    });
  }
  return claims;
}

/**
 * The `- **title**` bullet's text up to the next top-level bullet or heading,
 * with the 1-based line it starts on, or `null` when there is no such bullet.
 */
export function bulletSection(
  markdown: string,
  title: string,
): { readonly text: string; readonly line: number } | null {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`- **${title}**`));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^(- |#)/.test(lines[end]!)) end += 1;
  return { text: lines.slice(start, end).join("\n"), line: start + 1 };
}

/** Commands per domain, from the manifest's `commands` section. */
export function commandCounts(manifest: InventoryManifest): Map<string, number> {
  const counts = new Map<string, number>();
  for (const command of Object.values(manifest.commands)) {
    counts.set(command.domain, (counts.get(command.domain) ?? 0) + 1);
  }
  return counts;
}

/**
 * Problems with the document's claims: a figure that disagrees with the
 * manifest, a claim for a domain the manifest does not define, or a required
 * paragraph that is missing or lacks a canonical claim for one of its domains.
 * Each problem names the domain, the line, the stated value and the manifest's.
 */
export function checkInventoryClaims(
  markdown: string,
  manifest: InventoryManifest,
  required: Readonly<Record<string, readonly string[]>> = REQUIRED_INVENTORY_CLAIMS,
): string[] {
  const problems: string[] = [];
  const counts = commandCounts(manifest);
  for (const claim of parseInventoryClaims(markdown)) {
    const where = `${INVENTORY_DOCUMENT}:${claim.line}`;
    const domain = manifest.domains[claim.domain];
    if (!domain) {
      problems.push(`${where}: \`${claim.domain}\` is not a domain in the manifest`);
      continue;
    }
    if (claim.version !== domain.version) {
      problems.push(
        `${where}: \`${claim.domain}\` is stated at version ${claim.version}; the manifest has ${domain.version}`,
      );
    }
    if (claim.min !== domain.min) {
      problems.push(
        `${where}: \`${claim.domain}\` is stated with min ${claim.min}; the manifest has ${domain.min}`,
      );
    }
    const commands = counts.get(claim.domain) ?? 0;
    if (claim.commands !== commands) {
      problems.push(
        `${where}: \`${claim.domain}\` is stated with ${claim.commands} commands; the manifest has ${commands}`,
      );
    }
  }
  for (const [title, domains] of Object.entries(required)) {
    const section = bulletSection(markdown, title);
    if (!section) {
      problems.push(`${INVENTORY_DOCUMENT}: no "- **${title}**" paragraph`);
      continue;
    }
    const claimed = new Set(parseInventoryClaims(section.text, section.line).map((c) => c.domain));
    for (const domain of domains) {
      if (!claimed.has(domain)) {
        problems.push(
          `${INVENTORY_DOCUMENT}:${section.line}: "${title}" has no claim of the form ` +
            `"\`${domain}\` is at version N (min M) with K commands"`,
        );
      }
    }
  }
  return problems;
}
