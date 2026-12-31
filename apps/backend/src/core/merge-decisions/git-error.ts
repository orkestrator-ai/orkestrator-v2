/** What a failed command's output says about the reason, fit to store and show. */
import { redactSecrets } from "@orkestrator/protocol/secret-redaction";

const MAX_LENGTH = 300;
/** Git's own lines about what went wrong, which other output can come before. */
const REASON = /^(?:fatal:|error:|remote: error:|! \[)/;
/** Lines that only say that a push failed. A hook gives its reason before them. */
const SUMMARY =
  /^(?:error: failed to push some refs|! \[remote rejected\].*\((?:pre-receive|update) hook declined\))/;

const clip = (value: string): string =>
  value.length <= MAX_LENGTH ? value : `${value.slice(0, MAX_LENGTH - 1)}…`;

/** The output without credentials. Always before a line is chosen or cut. */
const message = (error: unknown): string =>
  redactSecrets(error instanceof Error ? error.message : String(error));

/** The first line of an error. */
export function errorLine(error: unknown): string {
  return clip(message(error).split("\n")[0]!);
}

/** The end of the lines as one text: a hook says last why it refused. */
function lastOf(lines: string[]): string {
  const text = lines.join(" ");
  return text.length <= MAX_LENGTH ? text : `…${text.slice(1 - MAX_LENGTH)}`;
}

/**
 * Git's reason, with the files it lists below it. When Git only says that a
 * push failed, what the hook or the remote said before that.
 */
export function gitErrorLine(error: unknown): string {
  const raw = message(error).split("\n");
  const lines = raw.map((line) => line.trim());
  const reason = lines.findIndex((line) => REASON.test(line) && !SUMMARY.test(line));
  let text: string;
  if (reason >= 0) {
    text = lines[reason]!;
    if (text.endsWith(":")) {
      const below = raw.slice(reason + 1);
      const end = below.findIndex((line) => !/^\s+\S/.test(line));
      const files = (end < 0 ? below : below.slice(0, end)).map((line) => line.trim());
      text = [text, files.join(", ")].join(" ");
    }
  } else {
    const summary = lines.findIndex((line) => SUMMARY.test(line));
    const said = lines
      .slice(0, Math.max(summary, 0))
      .filter((line) => line && line !== "remote:" && !/^To \S+$/.test(line));
    const remote = said.filter((line) => line.startsWith("remote:"));
    const words = remote.length > 0 ? remote : said;
    text =
      words.length > 0
        ? lastOf(words)
        : (lines[summary] ?? lines.find(Boolean) ?? "no reason was given");
  }
  return clip(text.replace(/[\s.:]+$/, ""));
}
