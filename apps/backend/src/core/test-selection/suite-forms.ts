/**
 * One entry for each suite of a list. A suite can be named as its own command
 * and inside a wrapper (`wrappers.ts`), by different steps, and a list an older
 * version stored holds an entry for each. Here they become one, which keeps the
 * strongest source and never loses a failure.
 */
import {
  CHANGE_TEST_LIMITS,
  isChangeTestHandoverStep,
  isPreExistingChangeTestFailure,
  isRefusedTicketCheck,
  isSplitSuite,
  needsChangeTestPass,
  splitSuiteDetail,
  type ChangeTestFailure,
  type ChangeTestItem,
} from "@orkestrator/protocol/change-tests";
import { suiteFailureReason } from "./settle.js";

/** How firmly an entry was asked for. */
export function strengthOf(item: Pick<ChangeTestItem, "ticket" | "addedBy">): number {
  if (item.ticket || isChangeTestHandoverStep(item.addedBy)) return 2;
  return item.addedBy === "project-rule" ? 1 : 0;
}

/**
 * Names `form` as another command for this entry's suite, and makes `target` the
 * one that runs. The files that failed in the suite say so by its command.
 */
export function nameForm(
  items: readonly ChangeTestItem[],
  item: ChangeTestItem,
  form: string,
  target: string,
): void {
  const before = item.target;
  const forms = new Set([before, ...(item.otherForms ?? []), form]);
  forms.delete(target);
  item.target = target;
  if (forms.size > 0) item.otherForms = [...forms].slice(0, CHANGE_TEST_LIMITS.otherForms);
  else delete item.otherForms;
  for (const old of [before, form]) {
    if (old === target) continue;
    const reason = suiteFailureReason(old);
    for (const entry of items) {
      if (entry.kind === "file" && entry.reason === reason) {
        entry.reason = suiteFailureReason(target);
      }
    }
  }
}

/**
 * Gives each other form of a stored entry that is not the same suite any more,
 * because the project no longer declares its wrapper, an entry of its own again.
 * Nothing says which form the stored pass is of, so none of them keeps it.
 */
export function separateForms(input: {
  items: readonly ChangeTestItem[];
  suiteIn: (command: string) => string;
  kindOf: (item: ChangeTestItem, form: string) => ChangeTestItem["kind"];
  /** Whether the ticket names this form. */
  inTicket: (form: string) => boolean;
  newId: () => string;
  runAgain: (item: ChangeTestItem, reason: string) => ChangeTestItem;
}): ChangeTestItem[] {
  return input.items.flatMap((item) => {
    if (item.kind === "file" || !item.otherForms) return [item];
    const suite = input.suiteIn(item.target);
    const apart = item.otherForms.filter((form) => input.suiteIn(form) !== suite);
    if (apart.length === 0) return [item];
    const same = item.otherForms.filter((form) => !apart.includes(form));
    const left =
      item.status === "passed"
        ? input.runAgain(item, "The project's rules no longer say that its other form is the same.")
        : { ...item };
    if (same.length > 0) left.otherForms = same;
    else delete left.otherForms;
    return [
      left,
      ...apart.map((form): ChangeTestItem => {
        const reason = `It was listed with \`${item.target}\`, and is not the same suite any more.`;
        return {
          id: input.newId(),
          kind: input.kindOf(item, form),
          target: form,
          addedBy: item.addedBy,
          reason:
            reason.length <= CHANGE_TEST_LIMITS.reason
              ? reason
              : "It was listed as another form of a suite, and is not the same any more.",
          status: "pending",
          ...(item.ticket && input.inTicket(form) ? { ticket: true as const } : {}),
        };
      }),
    ];
  });
}

/** An entry as it is now, and as it was stored before its result was looked at again. */
interface Form {
  item: ChangeTestItem;
  stored: ChangeTestItem;
}

/** Whether a failure of it is still to be answered by a later run. */
const owesRun = ({ item, stored }: Form): boolean =>
  item.caused === true ||
  (stored.status === "failed" && item.status !== "failed") ||
  // It ran and was put back to wait, which no longer says how it ended.
  (stored.status === "pending" && stored.headRef !== undefined) ||
  // Files failed in it, and its pass does not stand any more.
  (isSplitSuite(stored) && item.status === "pending");

/** The rank of an entry that still has a failure to answer for by a run. */
const OWES_RUN = 7;

/**
 * Whose result stands for the suite. A pass is never above a failure, and a
 * failure that holds nothing, such as a gap, never above one that does.
 */
function rank(form: Form): number {
  const { item } = form;
  switch (item.status) {
    case "failed":
      if (isPreExistingChangeTestFailure(item)) return 5;
      if (item.gap) return 6;
      return needsChangeTestPass(item) ? 9 : 8;
    case "pending":
      // One that never ran says nothing about the suite.
      return owesRun(form) ? OWES_RUN : 1;
    case "passed":
      return isSplitSuite(item) ? 4 : 3;
    case "unfinished":
      return 2;
    case "skipped":
      return 0;
  }
}

/**
 * Makes a split suite answer for the files that failed in any of its forms. When
 * one of them does not name its files it waits for every file on the list.
 */
function joinFailedFiles(item: ChangeTestItem, items: readonly ChangeTestItem[]): void {
  const split = items.filter((entry) => entry.status === "passed" && isSplitSuite(entry));
  const files = new Set(split.flatMap((entry) => entry.failedFiles ?? []));
  const named = split.every((entry) => entry.failedFiles);
  if (named) item.detail = splitSuiteDetail(files.size);
  if (named && files.size <= CHANGE_TEST_LIMITS.splitFiles) item.failedFiles = [...files];
  else delete item.failedFiles;
}

/** The failing tests of all forms, or undefined when one of them has to answer as a whole. */
function failuresOf(items: readonly ChangeTestItem[]): ChangeTestFailure[] | undefined {
  const failures = new Map<string, ChangeTestFailure>();
  for (const item of items) {
    if (!item.failures) {
      if (item.caused) return undefined;
      continue;
    }
    for (const failure of item.failures) {
      const key = `${failure.file ?? ""}\0${failure.test}`;
      failures.set(key, { ...failures.get(key), ...failure });
    }
  }
  return failures.size > 0 && failures.size <= CHANGE_TEST_LIMITS.failures
    ? [...failures.values()]
    : undefined;
}

export interface MergedForms {
  items: ChangeTestItem[];
  /** The entry that stands for each one taken off the list, by id. */
  replaced: Map<string, string>;
}

/**
 * Merges the entries of each suite. `items[i]` is `stored[i]` after its result
 * was looked at again for this commit.
 */
export function mergeSuiteForms(input: {
  items: readonly ChangeTestItem[];
  stored: readonly ChangeTestItem[];
  /** The same for every command of one suite. */
  keyOf: (item: ChangeTestItem) => string;
  /** The command to run for the suite, of those named for it. */
  formToRun: (targets: readonly string[], item: ChangeTestItem) => string;
  isCheck: (command: string) => boolean;
  runAgain: (item: ChangeTestItem, reason: string) => ChangeTestItem;
}): MergedForms {
  const groups = new Map<string, Form[]>();
  input.items.forEach((item, index) => {
    // What may not run has no result to share.
    const stored = input.stored[index]!;
    if (item.kind === "file" || isRefusedTicketCheck(stored)) return;
    const key = input.keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), { item, stored }]);
  });
  const replaced = new Map<string, string>();
  const merged = new Map<string, ChangeTestItem>();
  const renamed: Array<{ item: ChangeTestItem; forms: string[]; target: string }> = [];
  for (const forms of groups.values()) {
    if (forms.length < 2) continue;
    const items = forms.map(({ item }) => item);
    const lead = forms.reduce((best, next) => (rank(next) > rank(best) ? next : best));
    let item: ChangeTestItem = { ...lead.item };
    // The pass is of one form, and another one still has a failure to answer for.
    if (item.status !== "pending" && rank(lead) < OWES_RUN) {
      const open = forms.find((form) => form !== lead && owesRun(form));
      if (open)
        item = input.runAgain(
          item,
          `As \`${open.item.target}\` it has not passed since its last run.`,
        );
    }
    if (item.status === "passed" && isSplitSuite(item)) joinFailedFiles(item, items);
    if (items.some((entry) => entry.caused)) {
      item.caused = true;
      const failures = failuresOf(items);
      if (failures) item.failures = failures;
      else delete item.failures;
    }
    const step = items.find((entry) => isChangeTestHandoverStep(entry.addedBy));
    const source = items.find((entry) => entry.ticket) ?? step;
    const strongest =
      source ?? items.reduce((best, next) => (strengthOf(next) > strengthOf(best) ? next : best));
    // A requested entry keeps running for every change, which one of a rule does not.
    item.addedBy =
      step?.addedBy ?? (strongest.ticket ? ("orkestrator" as const) : strongest.addedBy);
    item.reason = strongest.reason;
    if (items.some((entry) => entry.ticket)) item.ticket = true;
    const targets = items.flatMap((entry) => [entry.target, ...(entry.otherForms ?? [])]);
    const target = input.formToRun(targets, item);
    if (items.some((entry) => entry.kind !== item.kind)) {
      item.kind = input.isCheck(target) ? "check" : "command";
    }
    renamed.push({ item, forms: targets, target });
    merged.set(items[0]!.id, item);
    for (const entry of items) if (entry.id !== item.id) replaced.set(entry.id, item.id);
  }
  if (merged.size === 0) return { items: [...input.items], replaced };
  const dropped = new Set(
    [...groups.values()].flatMap((forms) => forms.slice(1)).map(({ item }) => item.id),
  );
  const items = input.items.flatMap(
    (item) => merged.get(item.id) ?? (dropped.has(item.id) ? [] : [item]),
  );
  for (const { item, forms, target } of renamed) {
    item.target = target;
    delete item.otherForms;
    for (const form of forms) nameForm(items, item, form, target);
  }
  for (const item of items) {
    if (item.coveredBy) item.coveredBy = replaced.get(item.coveredBy) ?? item.coveredBy;
  }
  return { items, replaced };
}
