import { describe, expect, test } from "bun:test";
import path from "node:path";
import type { SourceIndex } from "../source-guards/repository-index";
import {
  STYLESHEET,
  checkThemeColorNames,
  findUnknownThemeColors,
} from "../source-guards/theme-color-names";

/** Only Tailwind is read from the checkout; the stylesheet and sources are the test's. */
const ROOT = path.resolve(import.meta.dir, "../..");
const THEME = `@import "tailwindcss";
@theme { --color-success: #5ee39b; }
@utility text-glow { color: gold; }
.text-shimmer { color: silver; }
/* .text-commented { color: var(--color-commented); } */
`;

function index(files: Record<string, string>): SourceIndex {
  const all: Record<string, string> = { [STYLESHEET]: THEME, ...files };
  return {
    files: Object.keys(all).sort(),
    read: (relative) => all[relative] ?? null,
    exists: (relative) => relative in all,
  };
}

async function names(source: string, file = "apps/web/src/a.tsx"): Promise<string[]> {
  return (await findUnknownThemeColors(index({ [file]: source }), ROOT)).map(
    (finding) => `${finding.line}:${finding.name}`,
  );
}

describe("theme colour names", () => {
  test("a class the theme does not define is named with its place", async () => {
    const source = '// first line\nexport const a = <p className="text-sm text-warning">!</p>;\n';
    expect(await checkThemeColorNames(index({ "apps/web/src/a.tsx": source }), ROOT)).toEqual([
      'apps/web/src/a.tsx:2 uses "text-warning", which the theme does not define, so it has no effect',
    ]);
  });

  test("it is found wherever a class can be written", async () => {
    expect(
      await names(
        [
          'cn("p-2", bad && "bg-warning/10");',
          'const TONE = { warning: "border-l-warning" };',
          "const a = `hover:text-warning ${size} [&>svg]:fill-warning`;",
          'const b = "!ring-warning";',
          "const d = `outline-warning`;",
          'const c = "bg-gradient-to-r from-warning to-success";',
        ].join("\n"),
      ),
    ).toEqual([
      "1:bg-warning/10",
      "2:border-l-warning",
      "3:text-warning",
      "3:fill-warning",
      "4:ring-warning",
      "5:outline-warning",
      "6:from-warning",
    ]);
  });

  test("a colour variable the theme does not define is named, in code and in CSS", async () => {
    expect(
      await names(
        [
          'const a = { color: "var(--color-warning)" };',
          'const b = "text-(--color-warning) bg-[var(--color-success)]";',
          'const c = { "--color-local": "red", color: "var(--color-local)" };',
        ].join("\n"),
      ),
    ).toEqual(["1:--color-warning", "2:--color-warning"]);
    expect(await names("a {}\nb { color: var(--color-warning); }", "apps/web/src/b.css")).toEqual([
      "2:--color-warning",
    ]);
  });

  test("names that exist pass: theme, palette, utilities, plain CSS and other uses", async () => {
    expect(
      await names(
        'const a = "text-success bg-success/10 text-amber-300 text-glow text-shimmer text-sm border-dashed bg-cover outline-none ring-2 shadow-lg";',
      ),
    ).toEqual([]);
  });

  test("text that is not a whole class passes", async () => {
    expect(
      await names(
        [
          "// text-warning and var(--color-warning) in a comment",
          "const a = `text-${tone} bg-status-${state} ${side}-warning border-warning${suffix}`;",
          "const b = `var(--color-${tone})`;",
          'const c = "start from-scratch, then up to-date";',
          'const kind = "text-range";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("tests and files outside the renderer are not read", async () => {
    expect(await names('const a = "text-warning";', "apps/web/src/a.test.tsx")).toEqual([]);
    expect(await names('const a = "text-warning";', "apps/backend/src/a.ts")).toEqual([]);
  });
});
