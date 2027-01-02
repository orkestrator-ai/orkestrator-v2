/**
 * Whether a quoted sentence asks for the full suite for this change.
 *
 * A step quotes the sentence of the project's instructions (or the ticket) that
 * asks for the full suite. Many projects ask for it for some changes only: "run
 * everything when the scheduler changes". The step has read that, but a full
 * suite costs too much to rest on its word, so the condition is read here and
 * compared with the files the change touches.
 *
 * It errs towards a targeted run. A condition no changed file shows to be met
 * does not count, and the result says so with the sentence. A project that
 * needs an exact condition gives its rules file a `suites` rule.
 */
import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import { matchesAny } from "./config.js";
import type { QuotedPassage } from "./quoted-passages.js";

/** The sentences the steps quoted, to look up in the project's instructions and the ticket. */
export function quotedRequests(state: ChangeTestState): string[] {
  return [
    ...new Set(
      [state.submission, ...(state.handovers ?? []).map(({ list }) => list)].flatMap(
        (list) => list?.fullSuiteRequest ?? [],
      ),
    ),
  ];
}

export interface SuiteRequestChange {
  /** The files the change touches. */
  files: readonly string[];
  /** Manifests and lock files in which a dependency changed. */
  dependencies: readonly string[];
  isDocumentation: (file: string) => boolean;
}

/** Stands for the suite, or a command that runs it, in the text being read. */
const SUITE = "§";
const SUITE_NAME =
  /\b(?:(?:full|whole|entire|complete)\s+(?:(?:project|repository|automated|regression|deterministic|default)\s+)*(?:tests?[- ]?)?(?:suites?|tests?|run)|all\s+(?:of\s+)?(?:the\s+)?(?:automated\s+)?tests|every\s+(?:automated\s+)?test|everything)\b/gi;

const set = (words: string): ReadonlySet<string> => new Set(words.split(" "));
/** Words that name no part of a project, so they set no condition. */
const FILLER = set(
  "a about above actually added adding affect affected affecting affects against all along also alter altering alters always an " +
    "and another any anyone anything are as at author " +
    "base be been before behavior behaviour being below branch branches but by can change changed changes changing check " +
    "checks ci code codebase coder commit commits committed committing complete completed completely contributor " +
    "contributors contribution contributions default develop developer developers diff diffs do does done each edit edited " +
    "editing edits either ever every everyone everything existing fail failed failing fails failure failures file files " +
    "final finally finish finished finishes first following for from full get gets github given green had hand handoff has " +
    "have having her his how however i in instead into is it its kind last later least local locally made main " +
    "maintainer maintainers make makes making master may merge merged merges merging mind modification modifications modified " +
    "modifies modify modifying must need needed needs neither never new no nor not now of off on once one only onto open opened " +
    "opening or other our out own pass passed passes passing per pipeline please pr project projects propose proposed proposing " +
    "prs pull push pushed pushes pushing put ready red repo repository request requested requests require required requires " +
    "requiring review reviewer reviewers reviewing reviews run running runs same send sending should so some something source " +
    "still submit submits submitted submitting such sure task tasks team test tested testing tests than that the their them " +
    "then there these they thing things this those ticket tickets to too touch touched touches touching trunk under up us use " +
    "used uses using was we were what whatever when whenever where whether which while who whose will with within without " +
    "work working works would you your",
);
/** Says little beside another word: "the scheduler module" is the scheduler. */
const GENERIC = set(
  "area areas bump bumps component components crate crates directory directories feature features fix fixes folder folders " +
    "format handling layer layers logic module modules package packages part parts refactor refactoring refactorings " +
    "refactors related service services subsystem subsystems system systems update updates upgrade upgrades",
);

const EXTENSIONS: Record<string, RegExp> = {
  javascript: /\.[cm]?jsx?$/i,
  js: /\.[cm]?jsx?$/i,
  typescript: /\.[cm]?tsx?$/i,
  ts: /\.[cm]?tsx?$/i,
  python: /\.py$/i,
  rust: /\.rs$/i,
  go: /\.go$/i,
  golang: /\.go$/i,
  java: /\.java$/i,
  ruby: /\.rb$/i,
  css: /\.(?:css|scss|sass|less)$/i,
  shell: /\.(?:sh|bash|zsh)$/i,
  sql: /\.sql$/i,
};

const singular = (word: string): string =>
  word.length < 4 ? word : word.replace(/ies$/, "y").replace(/([^s])s$/, "$1");

const pathWords = (file: string): Set<string> =>
  new Set(
    file
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .map(singular),
  );

const isPath = (word: string): boolean => /[/*]/.test(word) || /^[\w@.-]*\.[a-z]\w*$/i.test(word);

function underPath(file: string, pattern: string): boolean {
  const path = pattern.replace(/^\.?\//, "").replace(/\/(?:\*\*?)?$/, "");
  if (!path) return true;
  if (/[*{[]/.test(path)) return matchesAny(file, [path, `**/${path}`, `${path}/**`]);
  return `/${file}/`.includes(`/${path}/`);
}

/** Whether a file is what these words name, all of them together. */
function isNamed(file: string, words: readonly string[], change: SuiteRequestChange): boolean {
  let inPath: Set<string> | undefined;
  return words.every((word) => {
    if (isPath(word)) return underPath(file, word);
    const one = singular(word.toLowerCase());
    if (/^(?:dependency|lockfile)$/.test(one)) {
      return change.dependencies.includes(file);
    }
    if (/^(?:doc|documentation|markdown|prose|readme)$/.test(one) && change.isDocumentation(file)) {
      return true;
    }
    if (one === "workflow" && file.startsWith(".github/workflows/")) return true;
    if (Object.hasOwn(EXTENSIONS, one) && EXTENSIONS[one]!.test(file)) return true;
    inPath ??= pathWords(file);
    return inPath.has(one);
  });
}

/** One thing a condition names, such as "the scheduler" in "the scheduler or the store". */
interface Topic {
  words: string[];
  /** "non-documentation": anything but these. */
  not?: true;
}

/** What a piece of a condition names. Empty when it names nothing in particular. */
function topicsOf(text: string): Topic[] {
  const topics: Topic[] = [];
  for (const part of text.split(/,|\s(?:or|and|and\/or|nor|as well as)\s|\s[&|]\s/i)) {
    const not = /\bnon[- ]/i.test(part);
    const words = part
      .replace(/\bnon[- ]/i, " ")
      .split(/[\s"“”'‘’`()§]+/)
      .flatMap((word) => (isPath(word) ? [word] : word.split(/[^\w]+/)))
      .filter((word) => word.length > 1 && !FILLER.has(word.toLowerCase()));
    const telling = words.filter((word) => !GENERIC.has(word.toLowerCase()));
    if (telling.length > 0) topics.push({ words: telling, ...(not ? { not: true as const } : {}) });
    else if (words.length > 0) topics.push({ words });
    // "Code or the scheduler" is met by any code.
    else if (/\b(?:code|anything|something|everything)\b/i.test(part)) return [];
  }
  return topics;
}

const touches = (topics: readonly Topic[], change: SuiteRequestChange): boolean =>
  topics.some(({ words, not }) =>
    change.files.some((file) => isNamed(file, words, change) !== (not === true)),
  );

const CHANGE =
  "(?:changes?|edits?|modifications?|pull requests?|prs?|commits?|diffs?|branch(?:es)?|work|tickets?|tasks?)";
/** Where a condition stops and the request goes on. */
const END = `(?=\\s*(?:${SUITE}|[;:!?]|\\.(?:\\s|$)|,?\\s+\\b(?:please|always|also|then|re-?run|run|execute|must|should|requires?|needs?|has to|have to|before|after|we|it)\\b)|\\s*$)`;
const WHEN =
  "(?:if|when|whenever|where|wherever|in case|provided|as long as|(?:every|each|any) ?time|as soon as|once|should you)";
/** "When you finish", "once it is ready": a moment every change reaches. */
const MOMENT =
  /\b(?:finish\w*|complet\w+|done|ready|open(?:s|ed|ing)?|submit\w*|push(?:es|ed|ing)?|commit(?:s|ted|ting)?|merg\w+|hand(?:s|ed|ing)?|possible|practical|feasible)\b/i;

/** The pieces of a sentence that say which changes it is about. */
function conditionsOf(text: string): string[] {
  const found: string[] = [];
  const each = (pattern: string, read: (match: RegExpExecArray) => string | undefined): void => {
    for (const match of text.matchAll(new RegExp(pattern, "gi"))) {
      const piece = read(match as RegExpExecArray);
      if (piece?.trim()) found.push(piece);
    }
  };
  // "if the scheduler changes"
  each(`\\b${WHEN}\\b(.*?)${END}`, (match) => (MOMENT.test(match[1]!) ? undefined : match[1]!));
  // "changes to the scheduler", "a pull request that touches it"
  each(
    `\\b${CHANGE}\\s+(?:to|in|of|that|which|touching|affecting|involving|under|with|for|on|from|where)\\b(.*?)${END}`,
    (match) => match[1]!,
  );
  // "after changing the scheduler", "you touch the scheduler"
  each(
    `\\b(?:touches|touching|affects|affecting|modifies|modifying|changing|editing|altering|updating|refactoring|upgrading|(?:you|we|that|which|to)\\s+(?:touch|affect|modify|change|edit|alter|update|refactor|upgrade))\\b(.*?)${END}`,
    (match) => match[1]!,
  );
  // "scheduler or storage changes": the words before it, as far back as they name something.
  each(`\\b${CHANGE}\\b`, (match) => {
    const words = text.slice(0, match.index).split(/\s+/).filter(Boolean);
    const named: string[] = [];
    for (const word of words.reverse()) {
      const joins = /^(?:or|and|,)$/i.test(word);
      const plain = word.replace(/[,`"'“”‘’()]/g, "").toLowerCase();
      if (/[.;:!?]$/.test(word) || word.includes(SUITE)) break;
      if (!joins && FILLER.has(plain.replace(/-only$/, ""))) break;
      if (word.endsWith(",") && named.length === 0) break;
      named.unshift(word);
    }
    return named.join(" ").replace(/-only\b/gi, "");
  });
  // "for the scheduler", "the scheduler needs it", where no pull request is meant.
  if (!/\b(?:pull requests?|prs?|merg\w+|commit\w*|push\w*|changes?|hand-?offs?)\b/i.test(text)) {
    each(`\\b(?:for|under)\\b(.*?)${END}`, (match) => match[1]!);
    each(`^(.*?)\\b(?:needs?|requires?|calls? for)\\b`, (match) => match[1]!);
  }
  return found;
}

const EXCEPTION =
  /\b(?:unless|except(?:ion|ing)?(?:\s+(?:for|when|if|in|on|where))?|excluding|other than|apart from|but not(?:\s+(?:for|when|if|in|on))?)\b/i;
/** Another time than a pull request: a nightly run, a release. */
const OTHER_TIME = /\b(?:nightly|weekly|daily|monthly|overnight|releas(?:e|es|ing))\b/i;
const EVERY_CHANGE =
  /\b(?:every|each|any|all)\s+(?:\w+\s+)?(?:pull requests?|prs?|changes?|commits?|merges?|push(?:es)?|branch(?:es)?|tickets?|tasks?)\b/i;
const REFUSAL = new RegExp(
  `\\b(?:do not|don['’]?t|never|should(?: not|n['’]?t)|must(?: not|n['’]?t)|need(?: not|n['’]?t)|no need to|not (?:need|have) to|avoid|skip)\\s+(?:\\w+\\s+)?(?:(?:re-?run\\w*|run\\w*|execut\\w+|start\\w*|launch\\w*|add\\w*|list\\w*|us(?:e|ing))\\s+(?:\\w+\\s+){0,2})?(?:the\\s+)?${SUITE}` +
    `|${SUITE}\\s+(?:\\w+\\s+){0,2}(?:not|never)\\s+(?:be\\s+)?(?:needed|required|necessary|run|part)|\\bno\\s+${SUITE}`,
  "i",
);

const LIST_MARK = /^\s*(?:>|[-*+]|\d+[.)])\s+/;
const ASIDE =
  /,?\s*\b(?:including|even (?:for|when|if|on)|regardless of|no matter|because|since|so that|to (?:make sure|ensure|catch|avoid|verify|confirm|check|prevent))\b.*?(?=[,;]|[.!?](?:\s|$)|$)/gi;

/** The text with the suite and its commands replaced, and without formatting. */
function readable(sentence: string, commands: readonly string[]): string {
  let text = sentence.replace(/\s+/g, " ").trim();
  // A table row says what it is about in its first cell.
  text = text.replace(/^\|\s*([^|]*?)\s*\|/, "For $1: ").replace(/\|/g, " ");
  for (const command of [...commands].sort((a, b) => b.length - a.length)) {
    if (command.trim()) text = text.replaceAll(command.replace(/\s+/g, " ").trim(), SUITE);
  }
  return (
    text
      // Any other command is no condition. A name or a path in code marks may be one.
      .replace(/`+([^`]*)`+/g, (_, code: string) => (/ /.test(code.trim()) ? ` ${SUITE} ` : code))
      // Bold marks, but not the stars of `src/**` or a folder named `__tests__`.
      .replace(/(?<!\/)\*\*(?!\/)/g, "")
      .replace(/(?<!\/)__([^_]+)__(?!\/)/g, "$1")
      .replace(/\b(?:e\.g|i\.e|etc)\.?/gi, " ")
      .replace(/\b(?:feature|topic)\s+(?=branch)/gi, "")
      .replace(SUITE_NAME, (name) => (/^everything$/i.test(name) ? "everything" : SUITE))
      .replace(/\b(?:never|not|don['’]?t)\s+(?:skip|avoid)\b/gi, "always run")
      .replace(LIST_MARK, "")
      // Reasons, and what is "also" meant, set no condition.
      .replace(ASIDE, "")
      .trim()
  );
}

function asksWithoutException(text: string, change: SuiteRequestChange): boolean {
  if (OTHER_TIME.test(text) && !EVERY_CHANGE.test(text)) return false;
  // "Run it for these": what they are stands somewhere else.
  if (
    /\b(?:for|in|on|with) (?:them|these|those|such|(?:this|that|these|those) cases?)\s*(?:[.,;]|$)/i.test(
      text,
    )
  ) {
    return false;
  }
  return conditionsOf(text).every((piece) => {
    const topics = topicsOf(piece);
    return topics.length === 0 || touches(topics, change);
  });
}

/** Whether the sentence asks for the full suite for a change like this one. */
export function asksForThisChange(
  sentence: string,
  change: SuiteRequestChange,
  commands: readonly string[] = [],
): boolean {
  const whole = readable(sentence, commands);
  const exception = EXCEPTION.exec(whole);
  if (!exception) return !REFUSAL.test(whole) && asksWithoutException(whole, change);
  // "Unless only documentation changed, run it": the request follows the comma.
  const before = whole.slice(0, exception.index).replace(/\bonly\s*$/i, "");
  const after = whole.slice(exception.index + exception[0].length);
  const leads = !/\w/.test(before);
  const comma = after.indexOf(",");
  const excepted = topicsOf(leads && comma >= 0 ? after.slice(0, comma) : after);
  const request = leads ? (comma >= 0 ? after.slice(comma + 1) : "") : before;
  if (REFUSAL.test(request)) return excepted.length > 0 && touches(excepted, change);
  const allExcepted =
    excepted.length > 0 &&
    change.files.length > 0 &&
    change.files.every((file) =>
      excepted.some(({ words, not }) => isNamed(file, words, change) !== (not === true)),
    );
  return !allExcepted && asksWithoutException(request, change);
}

const plain = (text: string): string =>
  text
    .replace(/^\s*(?:>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_`"“”'‘’]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * The whole sentence a quote was taken from, so that a step cannot leave its
 * condition out: "run the full suite" may go on with "for scheduler changes".
 * `passage` is the paragraph or list item that holds it. A list item is read
 * with the line that introduces its list.
 */
export function sentenceAround(quote: string, passage: QuotedPassage): string {
  const sentences = passage.text
    .replace(/\s+/g, " ")
    .replace(LIST_MARK, "")
    .trim()
    .split(/(?<=[^.]{3}[.!?][)"”’*_`]*)\s+(?=[^a-z])/);
  const wanted = plain(quote);
  let best = sentences.join(" ");
  for (let start = 0; start < sentences.length; start += 1) {
    for (let end = start + 1; end <= sentences.length; end += 1) {
      const part = sentences.slice(start, end).join(" ");
      if (!plain(part).includes(wanted)) continue;
      if (part.length < best.length) best = part;
      break;
    }
  }
  return passage.intro ? `${passage.intro.replace(/\s+/g, " ").trim()} ${best}` : best;
}
