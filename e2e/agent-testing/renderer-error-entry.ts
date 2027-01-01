/**
 * What a `renderer-errors` `error.recorded` entry may hold
 * (docs/architecture/logging.md, "Renderer failures in the essential log").
 * Listed here rather than read from the log vocabulary, so a field added there
 * fails the specs until somebody decides that it is content-free.
 */
export const RENDERER_ERROR_ENTRY_FIELDS = [
  "boundary",
  "count",
  "errorClass",
  "fingerprint",
  "route",
] as const;

/**
 * What is wrong with an entry's field names; empty when nothing is.
 *
 * Every entry has all five fields. The essential log may add one of its own,
 * `suppressed`: how many entries of the same event its budget held back since
 * the last one it wrote ("A repeating fault" in the same document). Whether it
 * is there depends on what the profile logged before, so it is allowed, but
 * only as the count it is documented to be. Any other field is a problem.
 */
export function rendererErrorEntryProblems(
  fields: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const { suppressed, ...own } = fields ?? {};
  const known: ReadonlySet<string> = new Set(RENDERER_ERROR_ENTRY_FIELDS);
  const problems = [
    ...RENDERER_ERROR_ENTRY_FIELDS.filter((name) => !(name in own)).map(
      (name) => `missing field ${name}`,
    ),
    ...Object.keys(own)
      .filter((name) => !known.has(name))
      .map((name) => `undocumented field ${name}`),
  ];
  if (
    fields &&
    "suppressed" in fields &&
    !(typeof suppressed === "number" && Number.isInteger(suppressed) && suppressed > 0)
  ) {
    problems.push("suppressed is not a positive whole number");
  }
  return problems;
}
