/**
 * The compatibility guide's stated domain inventories (version, min and
 * command count) against the contract manifest
 * (`scripts/contract-doc-inventory.ts`).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  bulletSection,
  checkInventoryClaims,
  commandCounts,
  INVENTORY_DOCUMENT,
  parseInventoryClaims,
  REQUIRED_INVENTORY_CLAIMS,
  type InventoryManifest,
} from "../../scripts/contract-doc-inventory";

const root = path.resolve(import.meta.dir, "../..");

const manifest: InventoryManifest = {
  domains: {
    terminals: { version: 2, min: 1 },
    files: { version: 1, min: 1 },
  },
  commands: {
    terminal_write: { domain: "terminals" },
    terminal_resize: { domain: "terminals" },
    read_file: { domain: "files" },
  },
};

const required = { "Terminals and files": ["terminals", "files"] };

function doc(body: string): string {
  return ["# Guide", "", "- **Terminals and files**", body, "- **Next**", "  text"].join("\n");
}

describe("contract doc inventory", () => {
  test("parses canonical claims across line breaks, with their lines", () => {
    const claims = parseInventoryClaims(
      "intro\n  `terminals` is at version 2 (min 1) with\n  27 commands. `files` is at version 1\n  (min 1) with 31 commands.",
    );
    expect(claims).toEqual([
      { domain: "terminals", version: 2, min: 1, commands: 27, line: 2 },
      { domain: "files", version: 1, min: 1, commands: 31, line: 3 },
    ]);
  });

  test("counts commands per domain from the commands section only", () => {
    expect(commandCounts(manifest)).toEqual(
      new Map([
        ["terminals", 2],
        ["files", 1],
      ]),
    );
  });

  test("passes when every stated figure matches", () => {
    const text = doc(
      "  `terminals` is at version 2 (min 1) with 2 commands, and `files` is at\n  version 1 (min 1) with 1 commands.",
    );
    expect(checkInventoryClaims(text, manifest, required)).toEqual([]);
  });

  test("names the domain and both values for each mismatch", () => {
    const text = doc(
      "  `terminals` is at version 1 (min 2) with 26 commands, and `files` is at\n  version 1 (min 1) with 1 commands.",
    );
    expect(checkInventoryClaims(text, manifest, required)).toEqual([
      `${INVENTORY_DOCUMENT}:4: \`terminals\` is stated at version 1; the manifest has 2`,
      `${INVENTORY_DOCUMENT}:4: \`terminals\` is stated with min 2; the manifest has 1`,
      `${INVENTORY_DOCUMENT}:4: \`terminals\` is stated with 26 commands; the manifest has 2`,
    ]);
  });

  test("fails for a claim about a domain the manifest does not define", () => {
    const text = `${doc("  `terminals` is at version 2 (min 1) with 2 commands; `files` is at version 1 (min 1) with 1 commands.")}\n\`ghosts\` is at version 1 (min 1) with 0 commands.`;
    expect(checkInventoryClaims(text, manifest, required)).toEqual([
      `${INVENTORY_DOCUMENT}:7: \`ghosts\` is not a domain in the manifest`,
    ]);
  });

  test("fails when a required paragraph drops the canonical form for a domain", () => {
    const text = doc(
      "  `terminals` is at version 2 (min 1) with 2 commands. `files` has 1 command.",
    );
    const problems = checkInventoryClaims(text, manifest, required);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('"Terminals and files" has no claim of the form "`files` is at');
  });

  test("a claim outside the required paragraph does not satisfy it", () => {
    const text = `${doc("  `terminals` is at version 2 (min 1) with 2 commands.")}\n\`files\` is at version 1 (min 1) with 1 commands.`;
    expect(bulletSection(text, "Terminals and files")?.line).toBe(3);
    const problems = checkInventoryClaims(text, manifest, required);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("`files` is at");
  });

  test("fails when a required paragraph is missing", () => {
    expect(checkInventoryClaims("# Guide\n", manifest, required)).toEqual([
      `${INVENTORY_DOCUMENT}: no "- **Terminals and files**" paragraph`,
    ]);
  });

  test("the committed guide's stated inventories match the committed manifest", () => {
    const markdown = readFileSync(path.join(root, INVENTORY_DOCUMENT), "utf8");
    const committed = JSON.parse(
      readFileSync(path.join(root, "packages/protocol/contracts/manifest.json"), "utf8"),
    ) as InventoryManifest;
    const claimed = new Set(parseInventoryClaims(markdown).map((claim) => claim.domain));
    for (const domains of Object.values(REQUIRED_INVENTORY_CLAIMS)) {
      for (const domain of domains) expect(claimed.has(domain)).toBe(true);
    }
    expect(checkInventoryClaims(markdown, committed)).toEqual([]);
  });
});
