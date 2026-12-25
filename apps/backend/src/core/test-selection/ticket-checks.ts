/**
 * The checks a ticket names, read by Orkestrator itself, so no agent can leave
 * one out unnoticed. A line that is not a command is kept with the reason it
 * cannot run; nothing the ticket lists is dropped silently.
 *
 * It reads the ticket's text, which every source has: a ticket written here
 * mirrors its sections there, and a Linear or GitHub issue has only the text.
 */
import {
  sectionsFromTicketText,
  ticketSectionKeyForHeading,
} from "@orkestrator/protocol/ticket-sections";

export interface TicketChecks {
  /** Commands to run as written, in the ticket's order. */
  commands: string[];
  /** Lines Orkestrator cannot run, with the reason. */
  notRunnable: Array<{ text: string; why: string }>;
}

const MAX_CHECKS = 50;
const MAX_COMMAND = 1_000;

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
const PLACEHOLDER = /<[A-Za-z][\w-]*(?: [\w-]+)*>|\{files\}|…|\.\.\.(?:\s|$)/;
const ENVIRONMENT = /^(?:[A-Za-z_]\w*=\S*\s+)+/;

/** Whether text reads as a command; `marked` text was written as code. */
function looksLikeCommand(text: string, marked: boolean): boolean {
  const words = text.replace(ENVIRONMENT, "").split(/\s+/);
  const first = words[0] ?? "";
  if (!/^[\w./@+~-]+$/.test(first)) return false;
  if (words[1] !== undefined && PROSE.has(words[1])) return false;
  return (
    PROGRAMS.has(first) ||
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
  const labelled = /^([^:]*):\s+(\S.*)$/.exec(text);
  if (labelled) text = looksLikeCommand(labelled[1]!, false) ? labelled[1]! : labelled[2]!;
  return text.replace(/(?<=[\w)])\.$/, "").trim();
}

/** The commands one line names; empty when it names none. */
function commandsIn(line: string): string[] {
  const spans = [...line.matchAll(/(`+)(.+?)\1/g)];
  if (spans.length > 0) {
    return spans.flatMap((span) => {
      const text = span[2]!.trim().replace(/^\$\s+/, "");
      const before = line.slice(0, span.index);
      // `cmd`, "Run `cmd`" and "Unit tests: `cmd`" name a command outright; a
      // span inside a sentence may be a file or a button.
      const leads = /^(?:[^`]*:\s*|(?:please\s+)?run\s+)?$/i.test(before);
      return looksLikeCommand(text, leads) ? [text] : [];
    });
  }
  const text = bareCommand(line.replace(/^\$\s+/, ""));
  const parts = text.split(/,\s+(?:and\s+)?|\s+and\s+/);
  if (parts.length > 1 && parts.every((part) => looksLikeCommand(part, false))) return parts;
  return looksLikeCommand(text, false) ? [text] : [];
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

export function ticketNamedChecks(ticket: { description?: string }): TicketChecks {
  const description = ticket.description ?? "";
  const listed = sectionsFromTicketText(description, "", {
    now: "1970-01-01T00:00:00.000Z",
  }).checks;
  const commands = new Set<string>();
  const notRunnable: TicketChecks["notRunnable"] = [];
  const refuse = (text: string, why: string): void => {
    if (notRunnable.length < MAX_CHECKS) notRunnable.push({ text, why });
  };
  const take = (command: string): void => {
    if (PLACEHOLDER.test(command)) refuse(command, "it holds a placeholder to fill in");
    else if (command.length > MAX_COMMAND) refuse(command.slice(0, 200), "it is too long to run");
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
      if (!line || line.endsWith(":") || /^(?:none|n\/a|-)\.?$/i.test(line)) continue;
      const found = commandsIn(line);
      if (found.length > 0) found.forEach(take);
      else refuse(line, "it is not a command Orkestrator can run");
    }
    // A fence the text never closed.
    if (fence) fencedCommands(fence).forEach(take);
  }
  return { commands: [...commands], notRunnable };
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
  /^(?:lint|format|fmt|typecheck|type-check|types|check-types|check-format|prettier|eslint|tsc|typescript|mypy|ruff)$/;

function isCheckPart(part: string): boolean {
  let text = part.trim().replace(ENVIRONMENT, "");
  // "test:logged -- --name x -- <command>" runs the command it wraps.
  const wrapped = text.split(" -- ");
  if (wrapped.length > 2) text = wrapped.at(-1)!.trim();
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

/** Whether a command only formats, lints or type checks, so it tests no behaviour. */
export function isCheckCommand(command: string): boolean {
  const parts = command.split(/&&|;|\n/).filter((part) => part.trim());
  return (
    parts.length > 0 &&
    parts.every(isCheckPart) &&
    parts.some((part) => !/^\s*cd\s+\S+\s*$/.test(part))
  );
}
