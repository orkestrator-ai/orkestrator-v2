import type { ScheduleAction } from "@orkestrator/protocol/scheduled-jobs";

/**
 * What an event automation may never do, whoever made it.
 *
 * Its owner's own rights are checked as for any schedule; this only takes
 * away. Nobody is there to look when an event fires, so it may not merge,
 * delete, run a shell command, change settings or accounts, or answer a
 * question that was put to a person. Timed schedules are not affected.
 *
 * Checked by the words of the action's name and of the fields that choose
 * what a combined tool does, so a tool added later under such a name is
 * refused without a change here.
 */
const REFUSED_WORDS: Readonly<Record<string, string>> = {
  merge: "merge",
  merges: "merge",
  exec: "run commands",
  shell: "run commands",
  delete: "delete things",
  remove: "remove things",
  discard: "discard work",
  recreate: "recreate environments",
  rewind: "rewind conversations",
  approve: "approve things",
  approved: "approve things",
  answer: "answer for a person",
  interaction: "answer for a person",
  permission: "change permissions",
  config: "change settings",
  settings: "change settings",
  account: "change accounts",
  credential: "use credentials",
  access: "change access",
  host: "change this machine",
  retry: "repeat another action",
};

const SELECTOR_FIELDS = ["kind", "action", "operation", "method", "command"] as const;

function words(name: string): string[] {
  return name.toLowerCase().split(/[^a-z0-9]+/);
}

function refusedWord(name: string): string | null {
  for (const word of words(name)) {
    if (Object.hasOwn(REFUSED_WORDS, word)) return REFUSED_WORDS[word]!;
  }
  return null;
}

/** Why an event may not run `action`, or null when it may. */
export function eventActionRefusal(action: ScheduleAction): string | null {
  if (action.kind !== "action") return null;
  const selectors = SELECTOR_FIELDS.flatMap((field) => {
    const value = action.input[field];
    return typeof value === "string" ? [value] : [];
  });
  for (const name of [action.action, ...selectors]) {
    const refused = refusedWord(name);
    if (refused)
      return `An automation that fires on an event cannot ${refused} (${name.slice(0, 80)})`;
  }
  // Settings that would merge later count as merging.
  const deferred = Object.entries(action.input).find(
    ([key, value]) => value !== false && value !== undefined && /merge/i.test(key),
  );
  if (deferred)
    return `An automation that fires on an event cannot turn on merging (${deferred[0]})`;
  // The user's own words are needed for a grant, and an event is not the user.
  if (action.input.grant !== undefined) {
    return "An automation that fires on an event cannot carry the user's permission";
  }
  return null;
}
