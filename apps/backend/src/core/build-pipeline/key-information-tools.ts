/**
 * `get_key_information` and `update_key_information`: how a Build Pipeline's
 * stage agents keep the pipeline's key information current
 * (`key-information.ts`).
 *
 * They are listed only to a credential whose environment a build pipeline
 * owns, on the general agent server and on a stage turn's workflow-result
 * server, so the Build, Fix, Address and Verify turns can reach them whichever
 * connection their turn runs on. They write only to the pipeline record.
 *
 * A caller is offered the fields it can use (`keyInformationOffer`): only
 * the Build worker decides whether the review continues, and only the running
 * Build, Rework or Address Findings worker writes the top-level summary. A
 * Review turn, and a result turn that is no stage of the pipeline, gets
 * neither tool. A call is still checked against the whole schema, so a field
 * sent anyway gets the host's reason.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { Schema } from "effect";
import { describe, list, str, toolInput } from "../tool-schema.js";
import { describeJsonTextFault } from "../workflows/index.js";
import {
  KEY_INFORMATION_CHECK_STATUSES,
  KEY_INFORMATION_FRAMINGS,
  KEY_INFORMATION_ISSUE_STATUSES,
  KEY_INFORMATION_LIMITS,
  KEY_INFORMATION_TEST_RESULTS,
  PIPELINE_SUMMARY_GUIDANCE,
  type KeyInformationCheck,
  type KeyInformationCheckStatus,
  type KeyInformationPatch,
} from "@orkestrator/protocol/build-pipeline-key-information";
import { KEY_INFORMATION_TOOL_NAMES } from "@orkestrator/protocol/pipeline-stage-tool-names";
import {
  MAX_PIPELINE_BUILD_STOP_REASON_LENGTH,
  PIPELINE_BUILD_STOP_KINDS,
  type PipelineBuildOutcomeInput,
} from "@orkestrator/protocol/build-pipeline-build-outcome";
import type {
  BuildPipelineKeyInformationHost,
  KeyInformationOffer,
  KeyInformationScope,
  KeyInformationView,
} from "./key-information.js";

const [GET_TOOL, UPDATE_TOOL] = KEY_INFORMATION_TOOL_NAMES;

/** Inputs are bounded generously; the stored copy is cut to the record's limits. */
const INPUT_SLACK = 4;

// Each use builds its own schema so the published JSON Schema inlines every
// node rather than sharing one through `$ref`, which some providers reject.
const text = (limit: number) => str({ max: limit * INPUT_SLACK });
const textList = (items: number, limit: number) => list(text(limit), { max: items * INPUT_SLACK });

/** The current round's verification; `label` is how a check is named. */
function verificationSchema<const Label extends Schema.Struct.Fields>(label: Label) {
  const limits = KEY_INFORMATION_LIMITS;
  return describe(
    Schema.Struct({
      passed: Schema.optionalKey(Schema.Boolean),
      summary: describe(
        text(limits.summaryLength),
        "Use verification.summary for this round's verdict and supporting evidence. Keep the top-level summary about the ticket's outcome.",
      ),
      checks: list(
        Schema.Struct({
          ...label,
          status: Schema.optionalKey(
            describe(
              Schema.Literals(KEY_INFORMATION_CHECK_STATUSES),
              "`passed`, `failed`, or `not-checked` for a check you did not or could not run (it needs a live provider, another platform, credentials or a person). Never record a check you did not run as `failed`.",
            ),
          ),
          passed: Schema.optionalKey(
            describe(
              Schema.Boolean,
              "Older form of `status`: true is passed, false is failed. Prefer `status`.",
            ),
          ),
          details: Schema.optionalKey(
            describe(
              text(limits.itemLength),
              "What failed; for `not-checked`, required: why it was not checked.",
            ),
          ),
        }).check(
          Schema.makeFilter((check) => checkInputProblem(check as unknown as CheckInput) ?? true, {
            toJsonSchema: () => ({}),
          }),
        ),
        { max: limits.checks * INPUT_SLACK },
      ),
    }),
    "The current round's verification: each check with its status (`passed`, `failed` or `not-checked`), what failed, and why a not-checked check was not run. Replaces this round's entry only.",
  );
}

function updateInputFields() {
  const limits = KEY_INFORMATION_LIMITS;
  return {
    framing: Schema.optionalKey(
      describe(
        Schema.Literals(KEY_INFORMATION_FRAMINGS),
        "`problem` when the ticket fixes something wrong (the default); `objective` when it adds or changes something that was not broken.",
      ),
    ),
    summary: Schema.optionalKey(
      describe(
        text(limits.proseLength),
        "Build, Rework and Address Findings only. Cover the whole ticket. Omit this field if the existing summary still describes the outcome. " +
          PIPELINE_SUMMARY_GUIDANCE,
      ),
    ),
    statement: Schema.optionalKey(
      describe(
        text(limits.proseLength),
        "The problem being solved, or the objective being completed, in a few sentences. Separate paragraphs with a blank line; `- ` lines show as bullets.",
      ),
    ),
    context: Schema.optionalKey(
      describe(
        text(limits.proseLength),
        "The situation around the work: where it lives, what it affects, constraints. Separate paragraphs with a blank line; `- ` lines show as bullets.",
      ),
    ),
    solution: Schema.optionalKey(
      describe(
        text(limits.proseLength),
        "The solution, as a reader would want it summarised. Separate paragraphs with a blank line; `- ` lines show as bullets.",
      ),
    ),
    workDone: Schema.optionalKey(
      describe(
        textList(limits.listItems, limits.itemLength),
        "What the agents did, one entry per notable piece of work.",
      ),
    ),
    decisions: Schema.optionalKey(
      describe(
        list(
          Schema.Struct({
            decision: describe(
              text(limits.decisionLength),
              "The material technical choice the user should know about.",
            ),
            options: list(
              Schema.Struct({
                option: text(limits.optionLength),
                pros: textList(limits.prosCons, limits.optionLength),
                cons: textList(limits.prosCons, limits.optionLength),
              }),
              { max: limits.options * INPUT_SLACK },
            ),
            chosen: describe(text(limits.optionLength), "The option implemented or selected."),
            rationale: Schema.optionalKey(
              describe(
                text(limits.rationaleLength),
                "Brief engineering justification supported by requirements, code, constraints or tests; never private internal reasoning or chain of thought.",
              ),
            ),
          }),
          { max: limits.decisions * INPUT_SLACK },
        ),
        "Concise records of material technical decisions: the chosen option and relevant alternatives with engineering pros and cons. Do not invent alternatives or claim an exhaustive record of options considered. Do not perform reasoning extraction or disclose or reconstruct private internal reasoning, hidden deliberations or chain of thought.",
      ),
    ),
    notDone: Schema.optionalKey(
      describe(
        textList(limits.listItems, limits.itemLength),
        "What was not done or needs further work.",
      ),
    ),
    tests: Schema.optionalKey(
      describe(
        list(
          Schema.Struct({
            name: describe(text(limits.testNameLength), "The command or test that ran."),
            result: Schema.Literals(KEY_INFORMATION_TEST_RESULTS),
            details: Schema.optionalKey(text(limits.itemLength)),
          }),
          { max: limits.tests * INPUT_SLACK },
        ),
        "The tests and checks that were run, with their result.",
      ),
    ),
    issues: Schema.optionalKey(
      describe(
        list(
          Schema.Struct({
            issue: text(limits.issueLength),
            severity: Schema.optionalKey(text(limits.severityLength)),
            resolution: describe(text(limits.resolutionLength), "How it was solved, or why not."),
            status: Schema.Literals(KEY_INFORMATION_ISSUE_STATUSES),
          }),
          { max: limits.issues * INPUT_SLACK },
        ),
        "The current round's review issues and how each was handled. Replaces this round's issues only; earlier rounds are kept.",
      ),
    ),
    verification: Schema.optionalKey(verificationSchema({ check: text(limits.checkLength) })),
    capability: Schema.optionalKey(
      describe(
        str({ max: 4096 }),
        "Signed worker or workflow capability, required on a shared connection when reporting a Build outcome or writing `summary`.",
      ),
    ),
    continueReview: Schema.optionalKey(
      describe(
        Schema.Boolean,
        "Build stage only. `true` when the work is ready for the rest of the pipeline (package preparation, validation, review, fixes, verification and the pull request). `false` when none of that should run: no work was needed, or the build had to stop. Omitting it continues the pipeline.",
      ),
    ),
    stopKind: Schema.optionalKey(
      describe(
        Schema.Literals(PIPELINE_BUILD_STOP_KINDS),
        "Build stage only, with `continueReview: false`. `no-work-needed` completes the pipeline without review or a pull request (the default); `blocked` pauses it for the user, who can resume the Build.",
      ),
    ),
    stopReason: Schema.optionalKey(
      describe(
        str({ max: MAX_PIPELINE_BUILD_STOP_REASON_LENGTH * INPUT_SLACK }),
        "Required with `continueReview: false`: why the pipeline stops, in a sentence or two the user can act on.",
      ),
    ),
  };
}

/**
 * The published form of a list entry's label. `tests` calls it `name` and
 * `checks` calls it `check`; agents mix them up, so each takes either
 * ({@link prepareKeyInformationInput} fills in the entry's own). Both are
 * optional here so that a client which checks arguments itself lets either
 * through; the backend's schema requires one.
 */
function labelFields(limit: number, own: "name" | "check", other: "name" | "check", what: string) {
  return {
    [own]: Schema.optionalKey(describe(text(limit), `Required. ${what}`)),
    [other]: Schema.optionalKey(describe(text(limit), `Accepted in place of \`${own}\`.`)),
  };
}

/** The published update schema for `offer`; calls are checked against {@link updateInputFields}. */
function publishedUpdateSchema(offer: KeyInformationOffer) {
  const limits = KEY_INFORMATION_LIMITS;
  const { continueReview, stopKind, stopReason, summary, ...fields } = updateInputFields();
  return Schema.Struct({
    ...(offer === "report" ? {} : { summary }),
    ...fields,
    tests: Schema.optionalKey(
      describe(
        list(
          Schema.Struct({
            ...labelFields(limits.testNameLength, "name", "check", "The command or test that ran."),
            result: Schema.Literals(KEY_INFORMATION_TEST_RESULTS),
            details: Schema.optionalKey(text(limits.itemLength)),
          }),
        ),
        "The tests and checks that were run, with their result.",
      ),
    ),
    verification: Schema.optionalKey(
      verificationSchema(labelFields(limits.checkLength, "check", "name", "What was checked.")),
    ),
    ...(offer === "build" ? { continueReview, stopKind, stopReason } : {}),
  });
}

/** A check as the tool takes it: `status`, or the older `passed`, or both when they agree. */
interface CheckInput {
  check: string;
  status?: KeyInformationCheckStatus;
  passed?: boolean;
  details?: string;
}

/** Why a check is refused, or undefined when it is well formed. */
function checkInputProblem(check: CheckInput): string | undefined {
  if (check.status === undefined && check.passed === undefined) {
    return "Give the check a `status`: `passed`, `failed` or `not-checked`.";
  }
  if (
    check.status !== undefined &&
    check.passed !== undefined &&
    check.passed !== (check.status === "passed")
  ) {
    return `\`passed: ${check.passed}\` contradicts \`status: "${check.status}"\`. Give only \`status\`.`;
  }
  if (check.status === "not-checked" && !check.details?.trim()) {
    return "A `not-checked` check needs `details` saying why it was not checked (for example what it needs that is missing here).";
  }
  return undefined;
}

function toCheck(input: CheckInput): KeyInformationCheck {
  const status: KeyInformationCheckStatus = input.status ?? (input.passed ? "passed" : "failed");
  return {
    check: input.check,
    passed: status === "passed",
    status,
    ...(input.details !== undefined ? { details: input.details } : {}),
  };
}

const BUILD_STOP_EXAMPLE =
  '{"continueReview":false,"stopKind":"no-work-needed","stopReason":"The fix is already on the main branch"}';

/** One valid update per field, for the refusal of a call that got it wrong. */
const FIELD_EXAMPLES: Readonly<Record<string, string>> = {
  framing: '{"framing":"objective"}',
  summary: '{"summary":"Uploads now stop after three failed tries and say why."}',
  statement: '{"statement":"A failed upload was retried forever."}',
  context: '{"context":"Uploads run in the background, so nobody saw the retries."}',
  solution: '{"solution":"An upload stops after three tries and shows the last error."}',
  workDone: '{"workDone":["Added the retry limit"]}',
  notDone: '{"notDone":["Live sign-in was not checked"]}',
  decisions:
    '{"decisions":[{"decision":"Where to keep the limit","options":[{"option":"Settings","pros":["Users can change it"],"cons":["One more setting"]}],"chosen":"Settings"}]}',
  tests: '{"tests":[{"name":"bun test retry.test.ts","result":"passed"}]}',
  issues:
    '{"issues":[{"issue":"Retry never stops","resolution":"Added a limit","status":"resolved"}]}',
  verification:
    '{"verification":{"summary":"Live sign-in could not run","checks":[{"check":"Live sign-in","status":"not-checked","details":"No test account was available"}]}}',
  // Going on is the safe value to copy: a stop must be meant.
  continueReview: '{"continueReview":true}',
  stopKind: BUILD_STOP_EXAMPLE,
  stopReason: BUILD_STOP_EXAMPLE,
};

/** The fields `offer` leaves out, which a refusal must not suggest either. */
const FIELDS_NOT_OFFERED: Readonly<Record<KeyInformationOffer, readonly string[]>> = {
  build: [],
  summary: ["continueReview", "stopKind", "stopReason"],
  report: ["continueReview", "stopKind", "stopReason", "summary"],
};

/** The arguments `update_key_information` takes, so a model can repair a malformed call in one step. */
const KEY_INFORMATION_UPDATE_SHAPE = [
  "Expected arguments are one JSON object. Include only sections you want to replace. Send structured fields as arrays or objects directly.",
  `Use ${KEY_INFORMATION_FRAMINGS.join(" or ")} for framing. Use strings for summary, statement, context and solution, and arrays of strings for workDone and notDone.`,
  "Each decisions entry needs decision, options (entries with option, pros and cons), and chosen. You may add rationale.",
  `Each tests entry needs name (or check) and result (${KEY_INFORMATION_TEST_RESULTS.join(", ")}). You may add details.`,
  `Each issues entry needs issue, resolution and status (${KEY_INFORMATION_ISSUE_STATUSES.join(", ")}). You may add severity.`,
  `A verification needs summary and a checks array. You may add a round-level passed boolean. Each check entry needs check (or name) and status (${KEY_INFORMATION_CHECK_STATUSES.join(", ")}). Use details to explain a failed check or give the required reason for a not-checked check. Older calls may use a passed boolean for each check.`,
].join("\n");

/**
 * Appended to every refusal: the whole shape, and a valid update of each
 * offered field the refusal names, or of `verification` when it names none.
 */
function keyInformationRefusalNote(
  offer: KeyInformationOffer,
  issues: ReadonlyArray<{ readonly path?: ReadonlyArray<unknown> | undefined }> = [],
): string {
  const fields = new Set(
    issues.flatMap((issue) => {
      const first = issue.path?.[0];
      if (first === undefined) return [];
      return String(
        typeof first === "object" && first !== null && "key" in first ? first.key : first,
      );
    }),
  );
  const named = Object.keys(FIELD_EXAMPLES).filter(
    (field) => fields.has(field) && !FIELDS_NOT_OFFERED[offer].includes(field),
  );
  return [
    KEY_INFORMATION_UPDATE_SHAPE,
    ...(fields.size > 0 ? named : ["verification"]).map(
      (field) => `Example ${field} update\n${FIELD_EXAMPLES[field]}`,
    ),
  ].join("\n");
}

/** The fields a model may send as a string of JSON instead of the value. */
const JSON_TEXT_FIELDS = [
  "workDone",
  "notDone",
  "decisions",
  "tests",
  "issues",
  "verification",
] as const;

type PreparedInput =
  | { readonly value: unknown }
  | { readonly issues: ReadonlyArray<{ message: string; path?: PropertyKey[] }> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses a field sent as JSON text. Text that does not look like JSON (a
 * plain sentence) is left for the schema to refuse as the wrong type.
 */
function parseJsonTextField(
  raw: string,
  path: PropertyKey[],
  expected: "array" | "object",
): { ok: true; value: unknown } | { ok: false; issue: { message: string; path: PropertyKey[] } } {
  if (!/^[[{"]/.test(raw.trimStart())) return { ok: true, value: raw };
  let text = raw;
  try {
    let value: unknown = JSON.parse(text);
    if (typeof value === "string" && /^[[{]/.test(value.trimStart())) {
      text = value;
      value = JSON.parse(text);
    }
    return { ok: true, value };
  } catch {
    const fault = describeJsonTextFault(text, expected);
    const decoded = text === raw ? "" : " after decoding the outer JSON string";
    const message = [
      `was sent as a string of JSON text, and it is not valid JSON${decoded}: ${fault.location}`,
      fault.advice,
      `Near the fault: ${fault.excerpt}. Fix that point and send the JSON ${expected} directly.`,
    ]
      .filter(Boolean)
      .join(" ");
    return { ok: false, issue: { message, path } };
  }
}

/** Entries labelled with `other` in place of their `own` key, labelled with `own`. */
function withOwnLabel(entries: unknown, own: "name" | "check", other: "name" | "check"): unknown {
  if (!Array.isArray(entries)) return entries;
  return entries.map((entry: unknown) => {
    if (!isRecord(entry) || entry[own] !== undefined || entry[other] === undefined) return entry;
    const { [other]: label, ...rest } = entry;
    return { ...rest, [own]: label };
  });
}

/**
 * Accepts the structured fields sent as JSON text, as some models do: valid
 * text is used as the value it encodes, and invalid text is refused with
 * where it breaks rather than with "expected an array, received a string".
 * A test may say `check` for its `name`, and a check `name` for its `check`;
 * an entry with both keeps its own.
 */
export function prepareKeyInformationInput(input: unknown): PreparedInput {
  if (!isRecord(input)) return { value: input };
  const next: Record<string, unknown> = { ...input };
  const issues: Array<{ message: string; path: PropertyKey[] }> = [];
  for (const field of JSON_TEXT_FIELDS) {
    const raw = next[field];
    if (typeof raw !== "string") continue;
    const parsed = parseJsonTextField(raw, [field], field === "verification" ? "object" : "array");
    if (parsed.ok) next[field] = parsed.value;
    else issues.push(parsed.issue);
  }
  const verification = next.verification;
  if (isRecord(verification) && typeof verification.checks === "string") {
    const parsed = parseJsonTextField(verification.checks, ["verification", "checks"], "array");
    if (parsed.ok) next.verification = { ...verification, checks: parsed.value };
    else issues.push(parsed.issue);
  }
  next.tests = withOwnLabel(next.tests, "name", "check");
  if (next.tests === undefined) delete next.tests;
  if (isRecord(next.verification))
    next.verification = {
      ...next.verification,
      checks: withOwnLabel(next.verification.checks, "check", "name"),
    };
  return issues.length > 0 ? { issues } : { value: next };
}

type UpdateInput = Omit<KeyInformationPatch, "verification"> & {
  verification?: Omit<NonNullable<KeyInformationPatch["verification"]>, "checks"> & {
    checks: CheckInput[];
  };
  capability?: string;
  continueReview?: boolean;
  stopKind?: PipelineBuildOutcomeInput["stopKind"];
  stopReason?: string;
};

/** Splits the tool input into the brief's patch and the Build outcome, if any. */
export function splitKeyInformationUpdate(input: UpdateInput): {
  patch: KeyInformationPatch;
  outcome?: PipelineBuildOutcomeInput;
} {
  const {
    continueReview,
    stopKind,
    stopReason,
    capability: _capability,
    verification,
    ...rest
  } = input;
  const patch: KeyInformationPatch = verification
    ? { ...rest, verification: { ...verification, checks: verification.checks.map(toCheck) } }
    : rest;
  if (continueReview === true && (stopKind !== undefined || stopReason !== undefined)) {
    throw new Error("`stopKind` and `stopReason` need `continueReview: false`.");
  }
  if (continueReview === undefined) {
    if (stopKind !== undefined || stopReason !== undefined) {
      throw new Error("`stopKind` and `stopReason` need `continueReview: false`.");
    }
    return { patch };
  }
  return {
    patch,
    outcome: {
      continueReview,
      ...(stopKind !== undefined ? { stopKind } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
    },
  };
}

function viewResult(view: KeyInformationView) {
  const value = { ...view } as unknown as Record<string, unknown>;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

/** Who may write the top-level summary, as far as it concerns this caller. */
const SUMMARY_NOTES: Readonly<Record<KeyInformationOffer, string>> = {
  build:
    "Only the running Build, Rework or Address Findings stage's own worker can write `summary` (what changed for users and its impact, or the finding of an investigation); on a shared connection pass its signed `capability`. Other stages and callers must omit it. A summary-only update from them is refused and a mixed update applies only the other fields. ",
  summary:
    "Write `summary` only when the recorded one no longer describes the whole ticket: what changed for users and its impact. ",
  report: "",
};

/**
 * Registers both tools when a build pipeline owns the scope's environment and
 * `caller` may use them. Resolves what it offered (`keyInformationOffer`), or false.
 *
 * `caller` is the connection's own identity, when it has one: it decides which
 * fields are offered, while `scope` stays the one an unidentified call acts as.
 */
export async function registerKeyInformationTools(
  server: McpServer,
  host: BuildPipelineKeyInformationHost,
  scope: KeyInformationScope,
  resolveOutcomeScope?: (capability: string | undefined) => Promise<KeyInformationScope>,
  caller: KeyInformationScope = scope,
): Promise<KeyInformationOffer | false> {
  const offer = await host.offer(caller).catch(() => false as const);
  if (!offer) return false;
  server.registerTool(
    GET_TOOL,
    {
      title: "Read the pipeline's key information",
      description:
        "Read the key information of the build pipeline you are working in: the summary, the problem or objective, context, solution, work done, decisions, what was not done, tests, review issues and verification results recorded so far. Read it before updating so you keep what earlier stages wrote.",
      inputSchema: toolInput(Schema.Struct({})),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const view = await host.read(scope);
      if (!view) throw new Error("No build pipeline owns this environment.");
      return viewResult(view);
    },
  );
  server.registerTool(
    UPDATE_TOOL,
    {
      title: "Update the pipeline's key information",
      description: `Update the key information the user reads in the build pipeline header. Each field replaces its whole section, so keep the entries that still apply. ${SUMMARY_NOTES[offer]}\`issues\` and \`verification\` apply to the current round only. ${offer === "build" ? "The Build stage also says here whether the rest of the pipeline should run (`continueReview`, with `stopKind` and `stopReason` when it should not). " : ""}Write for a reader who has not seen the transcript: short, specific and accurate. Record observable work and concise engineering decision summaries only. Do not perform reasoning extraction: do not disclose, reconstruct or request private internal reasoning, hidden deliberations or chain of thought.`,
      inputSchema: toolInput(Schema.Struct(updateInputFields()), {
        prepare: prepareKeyInformationInput,
        published: publishedUpdateSchema(offer),
        refusalNote: (issues) => keyInformationRefusalNote(offer, issues),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const { patch, outcome } = splitKeyInformationUpdate(input as UpdateInput);
      if (!outcome && Object.values(patch).every((value) => value === undefined)) {
        throw new Error(
          `Provide at least one key information section to update. ${keyInformationRefusalNote(offer)}`,
        );
      }
      // An outcome and the top-level summary both belong to the running
      // stage's own worker, so they are checked against the caller's
      // authenticated identity. A summary from a caller that cannot be
      // identified is still sent with the connection's scope: the host then
      // refuses it, or applies the rest of a mixed update without it.
      const capability = (input as UpdateInput).capability;
      const author = !resolveOutcomeScope
        ? scope
        : outcome
          ? await resolveOutcomeScope(capability)
          : patch.summary !== undefined
            ? await resolveOutcomeScope(capability).catch(() => scope)
            : scope;
      return viewResult(await host.update(author, patch, outcome));
    },
  );
  return offer;
}
