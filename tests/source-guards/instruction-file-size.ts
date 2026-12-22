/**
 * Size limits for agent instruction files (`AGENTS.md` and `CLAUDE.md`).
 *
 * The root `AGENTS.md` was split into area files on 2026-09-27, refilled by the
 * next merge an hour later, and reached 142 KB by December, most of it second
 * copies of area rules that then went out of date. This guard makes growth
 * visible:
 *
 * - The root `AGENTS.md` may hold `ROOT_LIMIT_BYTES`. Codex reads no more than
 *   that by default (`project_doc_max_bytes`), so anything past it is lost.
 * - An area file recorded in `instruction-file-limits.json` may hold its
 *   recorded ceiling, which only goes down: the guard fails when the file
 *   outgrows it and when the file shrank and the ceiling did not follow.
 * - Any other instruction file may hold `DEFAULT_LIMIT_BYTES`.
 *
 * After trimming a recorded file, lower its ceiling:
 *
 *   bun tests/source-guards/instruction-file-size.ts
 *
 * The command never raises a ceiling. Raising one takes a hand edit of the JSON
 * file, which a reviewer sees.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RepositoryIndex, type SourceIndex } from "./repository-index";

export const ROOT_INSTRUCTIONS = "AGENTS.md";
export const ROOT_LIMIT_BYTES = 32 * 1024;
export const DEFAULT_LIMIT_BYTES = 32 * 1024;

const LIMITS_FILE = "tests/source-guards/instruction-file-limits.json";
const UPDATE_COMMAND = "bun tests/source-guards/instruction-file-size.ts";
const INSTRUCTION_FILE = /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/;

/** Recorded ceilings in bytes, by repository-relative path. */
export type InstructionFileLimits = Readonly<Record<string, number>>;

/** Every readable instruction file with its size in bytes, in listing order. */
export function instructionFileSizes(index: SourceIndex): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const file of index.files) {
    if (!INSTRUCTION_FILE.test(file)) continue;
    const source = index.read(file);
    if (source !== null) sizes.set(file, Buffer.byteLength(source, "utf8"));
  }
  return sizes;
}

export function parseInstructionFileLimits(text: string): InstructionFileLimits {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`${LIMITS_FILE} must hold an object of byte limits by file`);
  for (const [file, limit] of Object.entries(parsed)) {
    if (!Number.isSafeInteger(limit) || limit <= 0)
      throw new Error(`${LIMITS_FILE}: the limit of ${file} must be a positive whole number`);
    if (file === ROOT_INSTRUCTIONS)
      throw new Error(
        `${LIMITS_FILE}: the root ${ROOT_INSTRUCTIONS} has a fixed limit of ` +
          `${ROOT_LIMIT_BYTES} bytes and takes no entry`,
      );
  }
  return parsed as InstructionFileLimits;
}

/** One problem per file over its limit and per recorded ceiling that is out of date. */
export function checkInstructionFileSizes(
  sizes: ReadonlyMap<string, number>,
  limits: InstructionFileLimits,
): string[] {
  const problems: string[] = [];
  for (const [file, size] of sizes) {
    const recorded = Object.hasOwn(limits, file) ? limits[file] : undefined;
    const limit = file === ROOT_INSTRUCTIONS ? ROOT_LIMIT_BYTES : (recorded ?? DEFAULT_LIMIT_BYTES);
    if (size > limit)
      problems.push(`${file} is ${size} bytes, ${size - limit} over its limit of ${limit} bytes`);
    else if (recorded !== undefined && size < recorded)
      problems.push(
        `${file} is ${size} bytes but its recorded ceiling is still ${recorded} bytes; ` +
          `lower it with \`${UPDATE_COMMAND}\``,
      );
  }
  for (const file of Object.keys(limits))
    if (!sizes.has(file))
      problems.push(
        `${file} has a recorded ceiling of ${limits[file]} bytes but does not exist; ` +
          `remove it with \`${UPDATE_COMMAND}\``,
      );
  return problems;
}

/** `limits` with each ceiling lowered to its file's size, and missing files dropped. Never raises one. */
export function loweredInstructionFileLimits(
  sizes: ReadonlyMap<string, number>,
  limits: InstructionFileLimits,
): Record<string, number> {
  const lowered: Record<string, number> = {};
  for (const file of Object.keys(limits).sort()) {
    const size = sizes.get(file);
    if (size !== undefined) lowered[file] = Math.min(size, limits[file]!);
  }
  return lowered;
}

/** The guard: the repository's instruction files against the committed ceilings. */
export function checkRepositoryInstructionFiles(index: SourceIndex): string[] {
  const text = index.read(LIMITS_FILE);
  if (text === null) return [`${LIMITS_FILE} is missing`];
  return checkInstructionFileSizes(instructionFileSizes(index), parseInstructionFileLimits(text));
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "../..");
  const limitsPath = path.join(root, LIMITS_FILE);
  const sizes = instructionFileSizes(RepositoryIndex.fromGit(root));
  const limits = parseInstructionFileLimits(readFileSync(limitsPath, "utf8"));
  const lowered = loweredInstructionFileLimits(sizes, limits);
  writeFileSync(limitsPath, `${JSON.stringify(lowered, null, 2)}\n`);
  for (const file of Object.keys(limits)) {
    if (lowered[file] === undefined) console.log(`${file}: removed (no such file)`);
    else if (lowered[file] !== limits[file])
      console.log(`${file}: ${limits[file]} -> ${lowered[file]} bytes`);
  }
  const problems = checkInstructionFileSizes(sizes, lowered);
  for (const problem of problems) console.error(problem);
  process.exitCode = problems.length > 0 ? 1 : 0;
}
