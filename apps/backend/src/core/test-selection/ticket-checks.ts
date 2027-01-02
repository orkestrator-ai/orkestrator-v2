/**
 * The checks a ticket names, read by Orkestrator itself, so no agent can leave
 * one out unnoticed. Nothing the ticket lists is dropped silently: a line that
 * asks for something only a person can do is kept with the reason it does not
 * run, and one that names a command Orkestrator cannot run as written is
 * `refused`, which is reported as a gap.
 *
 * It reads the ticket's text, which every source has: a ticket written here
 * mirrors its sections there, and a Linear or GitHub issue has only the text.
 */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  sectionsFromTicketText,
  ticketSectionKeyForHeading,
} from "@orkestrator/protocol/ticket-sections";
import { passagesOfQuote, type QuotedPassage } from "./quoted-passages.js";
import { quotedRequests } from "./suite-request.js";
import { unwrapped } from "./wrappers.js";

export interface TicketCheckNote {
  text: string;
  why: string;
  /** The whole command, where `text` shows only a part of it. */
  command?: string;
}

export interface TicketChecks {
  /** Commands to run as written, in the ticket's order. */
  commands: string[];
  /** Lines that name a command, but not one that can run as written. Each is a gap. */
  refused: TicketCheckNote[];
  /** Lines that name no command, such as something to look at, with the reason. */
  notRunnable: TicketCheckNote[];
  /** The line that asks for the full test suite in words, without its command. */
  fullSuite?: string;
  /** Sentences a step quoted for the full suite that stand in the ticket, with the text around each. */
  quoted?: Array<{ text: string; passages: QuotedPassage[] }>;
  /**
   * The text comes from outside this project's board (a Linear or GitHub
   * issue), where other people write it: its commands are data until the
   * project vouches for them (`ticket-trust.ts`).
   */
  external?: true;
}

const MAX_CHECKS = 50;
const MAX_COMMAND = 1_000;
const NO_COMMAND = "it is not a command Orkestrator can run";
const MIXED = "the line mixes a command with other text, so what to run is not clear";

/** Programs a line may start with to be read as a command without backticks. */
const PROGRAMS = new Set(
  (
    "actionlint ansible-lint ant ava bash bazel biome black buck buf bun bundle bunx c8 cabal cargo cmake " +
    "codespell composer credo cspell ctest curl cypress dart deno detekt diff docker dotnet elixir elm env " +
    "eslint flake8 flutter forge git gleam go golangci-lint gradle gradlew grep hadolint helm hugo isort jest " +
    "julia just ktlint kubectl lefthook lein lerna make markdownlint maven meson mise mix mkdocs mocha mvn mvnw " +
    "mypy nextest ninja nix node nox npm npx nx nyc oxfmt oxlint perl php phpstan phpunit pip pipenv playwright pnpm " +
    "poetry pre-commit prettier prove pylint pyright pytest python python3 R rails rake rspec rubocop ruby " +
    "ruff Rscript rush sbt sh shellcheck sphinx-build sqlfluff stack standardrb stylelint swift task tap terraform " +
    "test tflint tox trunk tsc turbo uv uvx vale vitest vue-tsc xcodebuild yamllint yarn zig zsh"
  ).split(" "),
);
/** Second words that show a line is prose: "make sure", "test that", "go to". */
const PROSE = new Set(
  "a all an and any are by each every for from how if in is it its new no of on or our sure that the their there these this to we when whether with you your".split(
    " ",
  ),
);
/** Programs whose names are also English words, so the rest of the line has to show a command. */
const ENGLISH_PROGRAMS = new Set(
  (
    "ant black buck bundle dart diff env forge go grep just make mix node prove rake rush sh stack swift tap task " +
    "test trunk"
  ).split(" "),
);
/** What usually follows one of those when it is a program. */
const TARGETS = new Set(
  (
    "all build bench check checks ci clean cover coverage docs e2e exec fmt format generate install integration lint list " +
    "mod run spec test tests tool typecheck types unit validate verify vet work"
  ).split(" "),
);
/** Words that show a line went on in prose after its command. */
const LATER_PROSE = new Set(
  (
    "after are because been before but can cannot completes could does doing drop drops exits fails finishes for from " +
    "had has have if in is it its may must never not of on or our outputs pass passed passes prints reports returns should " +
    "shows so still succeeds that the then this until was were when where which while will with without works would you your"
  ).split(" "),
);
/** "npm test passes": the verdict says what to expect, and is no argument. */
const VERDICT = new RegExp(
  String.raw`,?\s+(?:` +
    String.raw`(?:(?:still|now|always|also)\s+)*(?:passes|passed|succeeds|succeeded|completes|works)` +
    String.raw`|(?:(?:should|must|has to|needs to|will|to)\s+)(?:(?:still|now|also|be)\s+)*(?:pass|succeed|green|clean|exit 0)` +
    String.raw`|(?:is|stays|runs|comes back)\s+(?:still\s+)?(?:green|clean|cleanly|successful|successfully)` +
    String.raw`|(?:exits|returns)\s+(?:with\s+)?(?:0|zero|cleanly|code 0|status 0)` +
    String.raw`|(?:reports|shows|has|with)\s+(?:no|zero|0)\s+(?:errors?|failures?)` +
    String.raw`)(?:\s+(?:cleanly|successfully|again|locally))?\.?$`,
  "i",
);
/** An ellipsis stands for something left out; Go's `./...` names every package. */
const PLACEHOLDER = /<[A-Za-z][\w-]*(?: [\w-]+)*>|\{files\}|…|(?<!\/)\.\.\.(?=\s|$)/;
const ENVIRONMENT = /^(?:[A-Za-z_]\w*=\S*\s+)+/;

/** Whether text reads as a command; `marked` text was written as code. */
function looksLikeCommand(text: string, marked: boolean): boolean {
  const words = text.replace(ENVIRONMENT, "").split(/\s+/);
  const first = words[0] ?? "";
  if (!/^[\w./@+~-]+$/.test(first)) return false;
  // "make all" is a target; "all of the pages" is not.
  const target = words[1] === "all" && words.length === 2;
  if (words[1] !== undefined && PROSE.has(words[1]) && !target) return false;
  return (
    PROGRAMS.has(first) ||
    (first === "cd" && /&&|;/.test(text)) ||
    /^\.{1,2}\/./.test(first) ||
    first.endsWith(".sh") ||
    ENVIRONMENT.test(text) ||
    (words.length > 1 &&
      /^[a-z.]/.test(first) &&
      (marked || words.some((word) => /^--?[a-z]/i.test(word))))
  );
}

/** A plain line without its label, explanation or full stop. */
function bareCommand(line: string): string {
  let text = line.replace(/^(?:please\s+)?run:?\s+/i, "").trim();
  if (/["']/.test(text)) return text;
  text = text.replace(/\s+[—–]\s.*$/, "").replace(/\s+\([^()]*\)\.?$/, "");
  const labelled = /^(.*?):\s+(\S.*)$/.exec(text);
  if (labelled) {
    const label = labelled[1]!;
    // "npm test: all green" explains a command; "test: npm test" labels one.
    text =
      readPhrase(label) && (/\s/.test(label) || !ENGLISH_PROGRAMS.has(label))
        ? label
        : labelled[2]!;
  }
  return text.replace(/(?<=[\w)])\.$/, "").trim();
}

/** Whether an English word that is also a program is followed by arguments, not by a sentence. */
function readsAsArguments(words: string[]): boolean {
  const [first, second = "", ...rest] = words;
  if (words.length === 1) return /^(?:ant|buck|just|make|rake|task)$/.test(first!);
  if (first === "test") return /^(?:-[a-z]|!)/.test(second);
  const option = /^--?(?:[A-Za-z]|$)|^[\w.@-]*\/|^[\w-]+(?:\.\w+)+$|^\w+=/;
  if (option.test(second)) return true;
  if (TARGETS.has(second)) {
    // "make test better" is a wish; "make lint test" and "go test ./..." are commands.
    return (
      rest.length === 0 ||
      /^(?:exec|run)$/.test(second) ||
      first === "go" ||
      TARGETS.has(rest[0]!) ||
      option.test(rest[0]!)
    );
  }
  return (
    first !== "go" &&
    /^[a-z][\w:.-]*$/.test(second) &&
    !LATER_PROSE.has(second) &&
    (rest.length === 0 || option.test(rest[0]!))
  );
}

type Reading = { command: string } | { refused: string } | null;

/** What one plain phrase asks for: a command, one hidden in prose, or none. */
function readPhrase(phrase: string): Reading {
  const text = phrase.trim();
  const words = text.replace(ENVIRONMENT, "").split(/\s+/);
  const first = words[0] ?? "";
  const english = ENGLISH_PROGRAMS.has(first) && !ENVIRONMENT.test(text);
  if (!looksLikeCommand(text, false)) {
    // "pytest in the api folder" names a check, only not how to run it.
    const names = !english && PROGRAMS.has(first) && !/^(?:is|are)$/.test(words[1] ?? "");
    return names && words.length > 1 ? { refused: text } : null;
  }
  const judged = text.replace(VERDICT, "");
  // "npm run passes" is a script's name, not a verdict.
  const command = /(?:^|\s)(?:run|exec|-\S+)$/.test(judged) ? text : judged;
  const left = command.replace(ENVIRONMENT, "").split(/\s+/);
  if (english && !readsAsArguments(left)) return null;
  // What stands in quotes is one argument, whatever words it holds.
  const open = command.replace(/"[^"]*"|'[^']*'/g, '""').split(/\s+/);
  const prose = open.slice(1).some((word) => {
    const plain = word.replace(/[,;.]$/, "").toLowerCase();
    return LATER_PROSE.has(plain) || /n['’]t$/.test(plain);
  });
  if (!prose) return { command: command.replace(/[,;]$/, "") };
  const known = PROGRAMS.has(first) || /^\.{1,2}\/./.test(first) || first.endsWith(".sh");
  return known || ENVIRONMENT.test(text) ? { refused: text } : null;
}

interface LineChecks {
  commands: string[];
  refused: string[];
  /** Parts of a line with a command that ask for something else as well. */
  rest: string[];
}

const NOTHING: LineChecks = { commands: [], refused: [], rest: [] };
/** What separates two things a line asks for. */
const NEXT = /\s*(?:,\s+(?:(?:and\s+then|and|then)\s+)?|\s(?:and\s+then|and|then)\s+)/;

/** What a line without code marks asks for. */
function plainLine(line: string): LineChecks {
  const text = bareCommand(line.replace(/^\$\s+/, ""));
  const whole = readPhrase(text);
  // Quotes may hold a separator, and a script's own `;` is not one.
  const parts = /["']|&&|\|\||;\s*(?:do|then|done|fi)\b/.test(text) ? [text] : text.split(NEXT);
  // "npm run lint and npm test pass": the verdict is for all of them.
  if (parts.length > 1)
    parts.push(parts.pop()!.replace(/\s+(?:(?:all|both)\s+)?(?:pass|succeed)$/, ""));
  const readings = parts.map((part) => ({ part: part.trim(), reading: readPhrase(part) }));
  if (!readings[0]!.reading) {
    // "Look at npm, yarn and pnpm" names programs, not commands.
    for (const entry of readings) if (!/\s/.test(entry.part)) entry.reading = null;
  }
  const commands = readings.flatMap(({ reading }) =>
    reading && "command" in reading ? [reading.command] : [],
  );
  if (parts.length === 1 || commands.length === 0) {
    if (!whole) return NOTHING;
    return "command" in whole
      ? { ...NOTHING, commands: [whole.command] }
      : { ...NOTHING, refused: [whole.refused] };
  }
  // "cargo test, clippy and fmt": a single word beside a command is one too, shortened.
  const shortened = (part: string): boolean =>
    readings[0]!.reading !== null && /^[a-z][\w:-]*$/.test(part);
  return {
    commands,
    refused: readings.flatMap(({ part, reading }) =>
      reading ? ("refused" in reading ? [reading.refused] : []) : shortened(part) ? [part] : [],
    ),
    rest: readings.flatMap(({ part, reading }) =>
      reading || !part || shortened(part) ? [] : [part],
    ),
  };
}

/** What one line asks for. A line that names no command gives nothing back. */
function readLine(line: string): LineChecks {
  const spans = [...line.matchAll(/(`+)(.+?)\1/g)];
  if (spans.length === 0) return plainLine(line);
  const found: LineChecks = { commands: [], refused: [], rest: [] };
  const whole = spans.length === 1 && spans[0]![0].length === line.replace(/[.;,]$/, "").length;
  let end = 0;
  let led = false;
  /** Unmarked commands a code span interrupts, which only count when the line is not one command. */
  const cut: string[] = [];
  /** Reads the text between two code spans; true when it holds an unmarked command. */
  const between = (text: string, atEnd: boolean): boolean => {
    const opened = end === 0 || /^\s*(?:[,;]|(?:and|then)\s)/i.test(text);
    const closed = atEnd || /(?:[,;]|\s(?:and|then))\s*$/i.test(text);
    if (!opened) {
      // "`npm test` passes and the page opens" asks for a second thing.
      const next = atEnd ? NEXT.exec(text) : null;
      return next ? between(` ${text.slice(next.index).trimStart()}`, true) : false;
    }
    const inner = text
      .replace(/^\s*[,;]?\s*(?:(?:and\s+then|and|then)\s+)?/i, "")
      .replace(/\s*[,;]?\s*(?:\b(?:and\s+then|and|then))?\s*$/i, "")
      .replace(/\.$/, "")
      .trim();
    if (!/\w/.test(inner) || /^(?:please\s+)?(?:run|also|both|the)$/i.test(inner)) return false;
    if (!closed) {
      if (!inner.endsWith(":") && readPhrase(inner)) cut.push(inner);
      return false;
    }
    const read = plainLine(inner);
    found.commands.push(...read.commands);
    found.refused.push(...read.refused);
    found.rest.push(...read.rest);
    if (read.commands.length + read.refused.length === 0) found.rest.push(inner);
    return read.commands.length > 0;
  };
  for (const span of spans) {
    const before = line.slice(end, span.index);
    const listed = between(before, false);
    const text = span[2]!.trim().replace(/^\$\s+/, "");
    // Marks round nothing name nothing. The line itself is kept as a note.
    if (!text) {
      end = span.index + span[0].length;
      continue;
    }
    // `cmd`, "Run `cmd`" and "Unit tests: `cmd`" name a command outright, and so
    // does the next one of a list; a span inside a sentence may be a file or a button.
    const leads =
      listed ||
      (end === 0 && /^(?:[^`]*:\s*|(?:please\s+)?run\s+)?$/i.test(before)) ||
      (led &&
        /^\s*(?:[,;&+]|and|then|,?\s*and\s+then|,\s*(?:and|then))\s*(?:run\s+)?$/i.test(before));
    if (looksLikeCommand(text, leads)) {
      found.commands.push(text);
      led = true;
    } else if (whole) {
      found.refused.push(text);
    } else {
      found.rest.push(text);
      led = false;
    }
    end = span.index + span[0].length;
  }
  between(line.slice(end), true);
  if (found.commands.length > 0 || found.refused.length > 0) {
    found.refused.push(...cut);
    return found;
  }
  // "npm test -- `src/a.test.ts`": the marks may be round an argument only.
  const unmarked = line.replace(/`+/g, "");
  return PROGRAMS.has(unmarked.split(/\s/)[0]!) ? plainLine(unmarked) : NOTHING;
}

/** The commands of a fenced block: one per line, or one script when it spans lines. */
function fencedCommands(lines: string[]): string[] {
  const kept = lines.filter((line) => line.trim() && !line.trim().startsWith("#"));
  if (kept.some((line) => /(?:\b(?:do|then)|[{(]|<<-?\s*['"]?\w+['"]?)\s*$/.test(line))) {
    return [kept.join("\n")];
  }
  return kept
    .join("\n")
    .replace(/\\\n\s*/g, "")
    .split("\n")
    .map((line) => line.trim().replace(/^\$\s+/, ""));
}

/**
 * The checks section of a text that has none under a `##` heading: another
 * heading level, a bold line or a plain label, as issue trackers write them.
 */
function looseChecks(text: string): string[] {
  const heading = /^\s{0,3}(?:#{1,6}\s+(.+?)\s*#*|\*\*(.+?)\*\*:?|([A-Za-z][A-Za-z ]{2,30}):)\s*$/;
  const found: string[] = [];
  let inside = false;
  let fenced = false;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s{0,3}(?:```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : heading.exec(line);
    const name = match && (match[1] ?? match[2] ?? match[3]);
    if (name) inside = ticketSectionKeyForHeading(name) === "checks";
    else if (inside) found.push(line);
  }
  const body = found.join("\n").trim();
  return body ? [body] : [];
}

const SUITE =
  "(?:(?:the|our)\\s+)?(?:project['’]s\\s+)?(?:(?:full|whole|entire|complete)\\s+(?:(?:project|repository|automated|regression)\\s+)?(?:tests?[- ]?)?suite|all\\s+(?:of\\s+)?(?:(?:the|our)\\s+)?(?:project['’]s\\s+)?(?:automated\\s+)?tests|every\\s+(?:automated\\s+)?test)\\b";
/** "Run the full suite", as a sentence of its own. */
const RUN_SUITE = new RegExp(
  `(?:^|[.;]\\s+)(?:(?:please|then|and|also|finally|lastly|now)[,:]?\\s+)*(?:re-?run|run|execute)\\s+${SUITE}(.*)$`,
  "i",
);
/** "The full suite passes", or the suite by its name alone. */
const SUITE_PASSES = new RegExp(
  `^(?:(?:confirm|check|verify|ensure|make\\s+sure)\\s+(?:that\\s+)?)?${SUITE}(?:\\s+(?:(?:still|must|should|has\\s+to|have\\s+to|needs?\\s+to|will|all|is|are|be)\\s+)*(?:pass(?:es|ing)?|green|succeeds?|runs?)\\b(.*)|\\s*[.!]?)$`,
  "i",
);
/** What follows holds the request to a part: a folder, a file, a topic. */
const SCOPED =
  /^\s+(?:that|which|whose|with|about|using|touching|covering|related|named|matching)\b|\b(?:in|for|of|under|from|inside|within|covering|matching|against)\s+(?!(?:this|the)\s+(?:change|branch|commit|ticket|pull\s+request|pr|repository|repo|project)\b)|[\w-]\/[\w-]|\.(?:[cm]?[jt]sx?|py|rs|go|rb)\b/i;

/**
 * Whether a line asks for the whole test suite in words: "Run the full test
 * suite", "All tests pass". One with a condition or a "not" in it, one about a
 * part of the tests and one that only speaks of the suite is left for the
 * agent, who knows whether it applies.
 */
function asksForFullSuite(line: string): boolean {
  const text = line.replace(/[*_`]/g, "").trim();
  const found = RUN_SUITE.exec(text) ?? SUITE_PASSES.exec(text);
  return (
    found !== null &&
    !SCOPED.test(found[1] ?? "") &&
    !/\b(?:no|not|never|without|cannot|if|when|unless|only|except|instead|rather|avoid|skip|nightly)\b|n['’]t\b/i.test(
      text,
    )
  );
}

/** What a line or command is shown as; the whole of it stays recognisable. */
const shown = (text: string): string => (text.length <= 200 ? text : `${text.slice(0, 199)}…`);

/**
 * Reads what a ticket asks to run. `external` marks text from an issue tracker,
 * which decides nothing here: whoever builds the list from it does.
 */
export function ticketNamedChecks(
  ticket: { description?: string },
  options: { external?: boolean } = {},
): TicketChecks {
  const description = ticket.description ?? "";
  const listed = sectionsFromTicketText(description, "", {
    now: "1970-01-01T00:00:00.000Z",
  }).checks;
  const commands = new Set<string>();
  const refused = new Map<string, Omit<TicketCheckNote, "text">>();
  const notRunnable: TicketCheckNote[] = [];
  const refuse = (text: string, why: string, command?: string): void => {
    if (!refused.has(text)) refused.set(text, { why, ...(command ? { command } : {}) });
  };
  let fullSuite: string | undefined;
  const leave = (text: string): void => {
    if (asksForFullSuite(text)) {
      fullSuite ??= shown(text);
      return;
    }
    if (notRunnable.length < MAX_CHECKS) notRunnable.push({ text, why: NO_COMMAND });
  };
  const take = (command: string): void => {
    if (PLACEHOLDER.test(command)) refuse(command, "it holds a placeholder to fill in");
    else if (command.length > MAX_COMMAND)
      refuse(`${shown(command)} (${command.length} characters)`, "it is too long to run", command);
    else if (commands.size >= MAX_CHECKS && !commands.has(command)) {
      refuse(command, `Orkestrator runs at most ${MAX_CHECKS} of a ticket's checks`);
    } else commands.add(command);
  };
  for (const entry of listed ?? looseChecks(description)) {
    let fence: string[] | undefined;
    for (const raw of entry.split("\n")) {
      if (/^\s*(?:```|~~~)/.test(raw)) {
        if (fence) fencedCommands(fence).forEach(take);
        fence = fence ? undefined : [];
        continue;
      }
      if (fence) {
        fence.push(raw);
        continue;
      }
      const line = raw.replace(/^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?(?:\[[ xX]\]\s+)?/, "").trim();
      // An introduction, or an explicit "nothing to run".
      if (!line || /^(?:none|n\/a|-)\.?$/i.test(line)) continue;
      if (line.endsWith(":") && !line.includes("`")) continue;
      const found = readLine(line);
      found.commands.forEach(take);
      for (const text of found.refused) {
        refuse(text, text.includes(" ") ? MIXED : "Orkestrator does not know it as a command");
      }
      found.rest.forEach(leave);
      if (found.commands.length + found.refused.length === 0 && !line.endsWith(":")) leave(line);
    }
    // A fence the text never closed.
    if (fence) fencedCommands(fence).forEach(take);
  }
  return {
    commands: [...commands],
    refused: [...refused].map(([text, note]) => ({ text, ...note })),
    notRunnable,
    ...(fullSuite ? { fullSuite } : {}),
    ...(options.external ? { external: true as const } : {}),
  };
}

const RUNNERS =
  /^(?:(?:npm|pnpm|yarn|bun|deno|mise|just|make|task|turbo|nx|composer|rake|poe|hatch|pdm)\b)(?:\s+(?:run|run-script|exec|task))?\s+/;
const WRAPPERS =
  /^(?:npx|bunx|uvx|bun\s+x|pnpm\s+(?:exec|dlx)|yarn\s+(?:exec|dlx)|(?:uv|poetry|pipenv|pdm|hatch)\s+run|bundle\s+exec|mise\s+exec\s+--|python[\d.]*\s+-m|env|time)\s+/;
const VALUE_OPTIONS =
  /^(?:--(?:cwd|filter|prefix|workspace|dir)(?:=\S+|\s+\S+)|-[CFw]\s+\S+|-{1,2}[\w-]+)\s+/;
const CHECK_TOOLS =
  /^(?:\.\/node_modules\/\.bin\/|\.\/)?(?:tsc|vue-tsc|svelte-check|eslint|oxlint|oxfmt|biome|prettier|dprint|stylelint|markdownlint(?:-cli2)?|ruff|black|isort|flake8|pylint|mypy|pyright|ty|gofmt|goimports|golangci-lint|staticcheck|rustfmt|ktlint|detekt|rubocop|standardrb|credo|phpstan|php-cs-fixer|shellcheck|shfmt|hadolint|actionlint|yamllint|codespell|cspell|clang-format|clang-tidy|swiftlint|swiftformat|tflint|vale|git\s+diff\s+(?:.*\s)?--check|go\s+(?:vet|fmt)|cargo\s+(?:fmt|clippy|check)|deno\s+(?:fmt|lint|check)|dart\s+(?:format|analyze)|flutter\s+analyze|mix\s+(?:format|credo|dialyzer)|terraform\s+(?:fmt|validate))(?=\s|$)/;
const CHECK_SCRIPTS =
  /^(?:lint|format|fmt|typecheck|type-check|types|check-types|check-format|guards?|prettier|eslint|tsc|typescript|mypy|ruff)$/;

function isCheckPart(part: string, wrappers: readonly string[]): boolean {
  let text = unwrapped(part.trim().replace(ENVIRONMENT, ""), wrappers);
  if (/^cd\s+\S+$/.test(text)) return true;
  while (WRAPPERS.test(text)) text = text.replace(WRAPPERS, "");
  if (CHECK_TOOLS.test(text)) return true;
  if (!RUNNERS.test(text)) return false;
  text = text.replace(/^\S+\s+/, "");
  const skip = (): void => {
    while (VALUE_OPTIONS.test(text)) text = text.replace(VALUE_OPTIONS, "");
  };
  skip();
  text = text.replace(/^(?:run|run-script|exec|task)\s+/, "");
  skip();
  if (CHECK_TOOLS.test(text)) return true;
  const names = (text.split(/\s+/)[0] ?? "").split(":");
  return (
    names.some((name) => CHECK_SCRIPTS.test(name)) &&
    !names.some((name) => /^(?:tests?|unit|e2e|specs?)$/.test(name))
  );
}

/**
 * What a build's ticket asks to run, and where it holds the sentences the build's
 * steps quoted. A Linear or GitHub issue is text other people can write.
 */
export function buildTicketChecks(
  pipeline: Pick<BuildPipeline, "source" | "taskSnapshot" | "changeTests">,
): TicketChecks {
  const { taskSnapshot: ticket, changeTests } = pipeline;
  const quoted = (changeTests ? quotedRequests(changeTests) : []).flatMap((text) => {
    const passages = [
      ticket.description,
      ticket.acceptanceCriteria,
      ...ticket.comments.map((comment) => comment.text),
    ].flatMap((source) => passagesOfQuote(text, source));
    return passages.length > 0 ? [{ text, passages: passages.slice(0, 10) }] : [];
  });
  return {
    ...ticketNamedChecks(ticket, {
      external: pipeline.source !== undefined && pipeline.source.type !== "kanban",
    }),
    ...(quoted.length > 0 ? { quoted } : {}),
  };
}

/**
 * Whether a command only formats, lints, type checks or runs the project's own
 * guards, so it tests no behaviour. `wrappers` are those the project's rules declare.
 */
export function isCheckCommand(command: string, wrappers: readonly string[] = []): boolean {
  const parts = command.split(/&&|;|\n/).filter((part) => part.trim());
  return (
    parts.length > 0 &&
    parts.every((part) => isCheckPart(part, wrappers)) &&
    parts.some((part) => !/^\s*cd\s+\S+\s*$/.test(part))
  );
}
