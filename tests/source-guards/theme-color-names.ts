import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseSync } from "oxc-parser";
import { walk, type AnyNode } from "./ast";
import type { SourceIndex } from "./repository-index";
import { listProductionSources } from "./scan";

/**
 * Colour classes and colour variables that the theme does not define. Tailwind
 * writes no CSS for `text-warning` when there is no `--color-warning`, and says
 * nothing, so the text silently keeps its ordinary colour: three warnings
 * shipped that way.
 *
 * Tailwind itself is the judge. The guard loads the app's stylesheet into
 * Tailwind's design system and asks it about every string token that has the
 * form of a colour utility, so the theme, the default palette, `@utility` rules
 * and the non-colour uses of a prefix (`text-sm`, `border-dashed`) need no list
 * here. What it cannot see is a name built from parts (`text-${tone}`).
 */

export const STYLESHEET = "apps/web/src/index.css";
/** Everything styled by {@link STYLESHEET}. */
const ROOTS = ["apps/web/src", "apps/web-public/src"];

/**
 * Words with the form of a colour class that are not classes: CSS property names
 * and values, and the app's own state names. Add a new one here.
 */
export const NOT_CLASSES: ReadonlySet<string> = new Set([
  // CSS properties and values the design canvas reads and edits.
  "border-box",
  "border-color",
  "border-radius",
  "border-style",
  "border-width",
  "text-align",
  // Kinds and states: annotations, pasting, file sync, static HTML frames.
  "text-only",
  "text-partial",
  "text-range",
  "text-uncounted",
]);

/** A whole token, behind any variants: `hover:text-warning/50`, `[&>svg]:text-warning`. */
const COLOR_UTILITY =
  /(?:^|:)!?((?:text|bg|border(?:-[xytrblse])?|ring|ring-offset|inset-ring|outline|fill|stroke|divide|accent|caret|decoration|shadow|inset-shadow|drop-shadow|text-shadow|placeholder|from|via|to)-[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\/[\w.%[\]()-]+)?)!?$/;
/**
 * `from-`, `via-` and `to-` start ordinary words too. A stop counts beside a
 * gradient, and in a string with no prose in it, because the gradient may be in
 * another string or another file (`wash: "from-sky-500/10"`).
 */
const GRADIENT_STOP = /^(?:from|via|to)-/;
const GRADIENT = /\bbg-(?:gradient|linear|radial|conic)\b/;
/** A word of prose, unless Tailwind knows it as a class (`flex`) or as a marker. */
const PLAIN_WORD = /^(?!(?:group|peer)$)[A-Za-z']+[.,;:!?]*$/;
/** `var(--color-x)` and the `text-(--color-x)` short form. */
const COLOR_VARIABLE = /\(\s*(--color-[a-z0-9-]*[a-z0-9])(?![\w$-])/g;
const COLOR_DECLARATION = /(--color-[a-z0-9-]+)["'`\]]*\s*:/g;
const CLASS_SELECTOR = /\.([a-z][\w-]*)/g;
const CSS_COMMENT = /\/\*[\s\S]*?\*\//g;
/** The tokens of one literal, and of a whole source file, where quotes end a token too. */
const LITERAL_TOKEN = /\S+/g;
const SOURCE_TOKEN = /[^\s"'`]+/g;

/** Blanks that keep every offset and line where it was. */
const blank = (text: string) => text.replace(/[^\n]/g, " ");

interface ParsedSource {
  program: AnyNode;
  /** The source with its comments blanked. */
  code: string;
}

function parseSource(file: string, source: string): ParsedSource {
  const { program, comments, errors } = parseSync(file, source, { astType: "js" });
  // A file that does not parse must not pass by yielding a partial tree.
  if (errors.length > 0) throw new Error(`${file}: ${errors[0]!.message}`);
  let code = "";
  let at = 0;
  for (const { start, end } of comments) {
    code += source.slice(at, start) + blank(source.slice(start, end));
    at = end;
  }
  return { program: program as unknown as AnyNode, code: code + source.slice(at) };
}

/**
 * The text between a string's or template's delimiters, as written, so an offset
 * in it is an offset from `start` in the source. Each `${expression}` becomes as
 * many `$`, so a token it completes does not read as whole.
 */
function literalText(node: AnyNode, source: string): { text: string; start: number } | null {
  const start = node.start + 1;
  let text = "";
  if (node.type === "Literal" && typeof node.value === "string")
    text = source.slice(start, node.end - 1);
  else if (node.type === "TemplateLiteral")
    for (const quasi of node.quasis as AnyNode[])
      text += "$".repeat(quasi.start - start - text.length) + source.slice(quasi.start, quasi.end);
  else return null;
  // An escaped line break or tab separates classes as a real one does.
  return { text: text.replace(/\\[nrt]/g, "  "), start };
}

interface DesignSystem {
  candidatesToCss(candidates: string[]): Array<string | null>;
  resolveThemeValue(name: string): string | undefined;
}

interface StylesheetOptions {
  base: string;
  loadStylesheet(
    id: string,
    base: string,
  ): Promise<{ path: string; base: string; content: string }>;
  loadModule(id: string, base: string): Promise<{ path: string; base: string; module: unknown }>;
}

/** The app's theme, loaded with the Tailwind version `apps/web` installs. */
async function loadDesignSystem(root: string, css: string): Promise<DesignSystem> {
  const installed = createRequire(path.join(root, "apps/web/package.json"));
  const resolve = (id: string, base: string) =>
    id.startsWith(".") ? path.resolve(base, id) : installed.resolve(id);
  const tailwind = (await import(installed.resolve("tailwindcss"))) as {
    __unstable__loadDesignSystem(css: string, options: StylesheetOptions): Promise<DesignSystem>;
  };
  const system = await tailwind.__unstable__loadDesignSystem(css, {
    base: path.dirname(path.join(root, STYLESHEET)),
    async loadStylesheet(id, base) {
      const file = resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id, base);
      return { path: file, base: path.dirname(file), content: readFileSync(file, "utf8") };
    },
    async loadModule(id, base) {
      const file = resolve(id, base);
      const loaded = (await import(file)) as { default: unknown };
      return { path: file, base: path.dirname(file), module: loaded.default };
    },
  });
  // The loader is not a stable Tailwind API: fail, rather than pass everything, if it changes.
  const [known, unknown] = system.candidatesToCss(["text-black", "text-no-such-theme-colour"]);
  if (typeof known !== "string" || unknown !== null)
    throw new Error("Tailwind no longer tells a class it knows from one it does not");
  return system;
}

export interface UnknownThemeColor {
  file: string;
  line: number;
  name: string;
}

/** Every colour class and `--color-*` variable the theme does not define. */
export async function findUnknownThemeColors(
  index: SourceIndex,
  root: string,
): Promise<UnknownThemeColor[]> {
  const css = index.read(STYLESHEET);
  if (css === null) throw new Error(`${STYLESHEET} is missing`);
  const system = await loadDesignSystem(root, css);

  const sources = listProductionSources(index, ROOTS);
  const stylesheets = index.files.filter(
    (file) => file.endsWith(".css") && ROOTS.some((folder) => file.startsWith(`${folder}/`)),
  );
  // Comments become blanks, so a name in one counts for nothing and lines stay put.
  const styles = new Map(
    stylesheets.map((file) => [file, (index.read(file) ?? "").replace(CSS_COMMENT, blank)]),
  );
  const plainClasses = new Set<string>();
  const declared = new Set<string>();
  for (const text of styles.values()) {
    for (const match of text.matchAll(CLASS_SELECTOR)) plainClasses.add(match[1]!);
    for (const match of text.matchAll(COLOR_DECLARATION)) declared.add(match[1]!);
  }
  for (const file of sources) {
    const source = index.read(file);
    // Only the few files that seem to declare one are parsed, to leave their comments out.
    if (source === null || source.search(COLOR_DECLARATION) === -1) continue;
    for (const match of parseSource(file, source).code.matchAll(COLOR_DECLARATION))
      declared.add(match[1]!);
  }

  const answers = new Map<string, boolean>();
  const isClass = (name: string): boolean => {
    let known = answers.get(name);
    if (known === undefined) {
      known = plainClasses.has(name) || system.candidatesToCss([name])[0] !== null;
      answers.set(name, known);
    }
    return known;
  };
  const unknownVariables = (text: string) =>
    [...text.matchAll(COLOR_VARIABLE)]
      .filter(([, name]) => !declared.has(name!) && system.resolveThemeValue(name!) === undefined)
      .map((match) => ({ name: match[1]!, offset: match.index }));
  const unknownClasses = (text: string, token: RegExp) =>
    [...text.matchAll(token)].flatMap((match) => {
      const name = COLOR_UTILITY.exec(match[0])?.[1];
      return name === undefined || NOT_CLASSES.has(name) || isClass(name)
        ? []
        : [{ name, offset: match.index }];
    });
  const mayHoldGradientStops = (text: string) =>
    GRADIENT.test(text) ||
    !(text.match(LITERAL_TOKEN) ?? []).some((token) => PLAIN_WORD.test(token) && !isClass(token));

  const findings: UnknownThemeColor[] = [];
  const report = (file: string, text: string, offset: number, name: string) =>
    findings.push({ file, line: text.slice(0, offset).split("\n").length, name });

  for (const [file, text] of styles)
    for (const { name, offset } of unknownVariables(text)) report(file, text, offset, name);

  for (const file of sources) {
    const source = index.read(file);
    if (source === null) continue;
    // A cheap look at the whole text, comments included, decides which few files to parse.
    if (unknownClasses(source, SOURCE_TOKEN).length === 0 && unknownVariables(source).length === 0)
      continue;
    walk(parseSource(file, source).program, (node) => {
      const literal = literalText(node, source);
      if (literal === null) return;
      const { text, start } = literal;
      for (const { name, offset } of unknownClasses(text, LITERAL_TOKEN))
        if (!GRADIENT_STOP.test(name) || mayHoldGradientStops(text))
          report(file, source, start + offset, name);
      for (const { name, offset } of unknownVariables(text))
        report(file, source, start + offset, name);
    });
  }
  return findings;
}

/** One problem line per use, for the guard stage. */
export async function checkThemeColorNames(index: SourceIndex, root: string): Promise<string[]> {
  return (await findUnknownThemeColors(index, root)).map(
    ({ file, line, name }) =>
      `${file}:${line} uses "${name}", which the theme does not define, so it has no effect`,
  );
}
