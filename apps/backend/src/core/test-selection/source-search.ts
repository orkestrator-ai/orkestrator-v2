/**
 * Recognises a test that searches the repository's own source files. It imports
 * none of them, so tracing imports cannot connect it to a change.
 *
 * Shared by the scan (`scanner.ts`), which ships it into the environment, and
 * this repository's guard for its own project rules
 * (`tests/source-guards/source-search-rules.ts`). Self-contained: it uses only
 * its arguments.
 */

/** The repository folders a file's code lists files in. */
export type SourceSearch = (text: string, file: string) => string[];

export function createSourceSearch(repositoryFiles: readonly string[]): SourceSearch {
  const directories = new Set<string>();
  for (const file of repositoryFiles) {
    for (let end = file.lastIndexOf("/"); end > 0; end = file.lastIndexOf("/", end - 1)) {
      const directory = file.slice(0, end);
      if (directories.has(directory)) break;
      directories.add(directory);
    }
  }
  // Something that lists files, not only opens one it names.
  const LISTS =
    /\b(?:readdir|readdirSync|opendir|opendirSync|globSync|scanSync|fast-?glob|globby|walkSync|rglob|iterdir|listdir|scandir)\b|\bnew\s+(?:Bun\.)?Glob\(|\bglob(?:\.glob)?\(|\.glob\(|\bos\.walk\(|["'`]ls-files["'`]|\bgit\s+(?:ls-files|grep)\b/;
  // Most tests name none of these, and a plain search is far quicker.
  const HINTS = [
    "readdir",
    "opendir",
    "lob",
    "scanSync",
    "walk",
    "iterdir",
    "listdir",
    "scandir",
    "ls-files",
    "git grep",
  ];
  // It starts at the repository or at itself. A folder it made is not the source.
  const ANCHORED =
    /\bimport\.meta\.(?:dir|dirname|url|path)\b|\b__dirname\b|\b__file__\b|\bprocess\.cwd\(\)|\bos\.getcwd\(\)|\bPath\.cwd\(\)|["'`]ls-files["'`]|\bgit\s+(?:ls-files|grep)\b/;
  const LITERAL = /(["'`])((?:\.{1,2}\/)*[\w@.*{[-][^"'`\n\\$]*)\1/g;
  const JOINED = /["'][\w@.-]+["'](?:\s*,\s*["'][\w@./-]+["'])+/g;

  /** The folder a path or glob names, up to its first pattern. */
  function folderOf(value: string): string | null {
    const parts: string[] = [];
    let glob = false;
    for (const part of value.replace(/^(?:\.{1,2}\/)+/, "").split("/")) {
      glob = /[*?{}[\]!]/.test(part);
      if (glob) break;
      if (part) parts.push(part);
    }
    // One word names a folder far too often by accident, unless a pattern follows it.
    if (parts.length < (glob ? 1 : 2)) return null;
    const folder = parts.join("/");
    return directories.has(folder) ? folder : null;
  }

  const normalize = (value: string): string | null => {
    const parts: string[] = [];
    for (const part of value.split("/")) {
      if (part === "" || part === ".") continue;
      if (part !== "..") parts.push(part);
      else if (parts.pop() === undefined) return null;
    }
    return parts.join("/");
  };
  const OWN = "import\\.meta\\.dir(?:name)?|__dirname";
  const WORDS = "((?:\\s*,\\s*[\"'][^\"']*[\"'])*)";
  const PATH =
    `(?:(?:path\\.|posix\\.|path\\.posix\\.)?(?:join|resolve)\\(\\s*(${OWN}|[A-Za-z_$][\\w$]*)${WORDS}\\s*,?\\s*\\)` +
    `|(?:fileURLToPath\\(\\s*)?new URL\\(\\s*["']([^"']+)["']\\s*,\\s*import\\.meta\\.url\\s*\\)\\)?|(${OWN}))`;
  const LISTING =
    "\\b(?:readdir|readdirSync|opendir|opendirSync|scan|scanSync|globSync|walk|walkSync|listFiles)\\(\\s*(?:\\{\\s*cwd:\\s*)?";

  /** The folders a listing call is given, followed from the file's own place. */
  function listed(text: string, file: string): string[] {
    const own = file.slice(0, Math.max(0, file.lastIndexOf("/")));
    const names = new Map<string, string>();
    const resolve = (match: string[], at: number): string | null => {
      const [base, words, url, plain] = [match[at], match[at + 1], match[at + 2], match[at + 3]];
      if (url !== undefined) return normalize(`${own}/${url}`);
      if (plain !== undefined) return own;
      if (base === undefined) return null;
      const from = /^(?:import|__dirname)/.test(base) ? own : names.get(base);
      if (from === undefined) return null;
      const rest = [...(words ?? "").matchAll(/["']([^"']*)["']/g)].map((word) => word[1]!);
      return normalize([from, ...rest].join("/"));
    };
    for (const match of text.matchAll(
      new RegExp(`\\b(?:const|let|var)\\s+([\\w$]+)(?::[^=]+)?\\s*=\\s*${PATH}`, "g"),
    )) {
      const folder = resolve(match as unknown as string[], 2);
      if (folder !== null) names.set(match[1]!, folder);
    }
    const found: string[] = [];
    for (const match of text.matchAll(new RegExp(LISTING + PATH, "g"))) {
      const folder = resolve(match as unknown as string[], 1);
      if (folder) found.push(folder);
    }
    for (const match of text.matchAll(new RegExp(`${LISTING}([A-Za-z_$][\\w$]*)\\s*[,)}]`, "g"))) {
      const folder = names.get(match[1]!);
      if (folder) found.push(folder);
      // A helper that lists the folder it is given may be given any of them.
      else if (
        folder === undefined &&
        new RegExp(
          `function\\s+\\w+\\s*\\(\\s*${match[1]}\\b|\\(\\s*${match[1]}\\s*(?::[^)]*)?\\)[^=(]*=>`,
        ).test(text)
      ) {
        found.push(...names.values());
        for (const path of text.matchAll(new RegExp(PATH, "g"))) {
          const given = resolve(path as unknown as string[], 1);
          if (given) found.push(given);
        }
      }
    }
    return found.filter((folder) => directories.has(folder));
  }

  return (text, file) => {
    if (!HINTS.some((hint) => text.includes(hint))) return [];
    if (!LISTS.test(text) || !ANCHORED.test(text)) return [];
    const found = new Set<string>(listed(text, file));
    for (const match of text.matchAll(LITERAL)) {
      const folder = folderOf(match[2]!);
      if (folder) found.add(folder);
    }
    for (const match of text.matchAll(JOINED)) {
      const folder = folderOf(match[0].replace(/["'\s]/g, "").replaceAll(",", "/"));
      if (folder) found.add(folder);
    }
    // A folder inside another one that is searched adds nothing.
    return [...found].filter(
      (folder) => ![...found].some((other) => other !== folder && folder.startsWith(`${other}/`)),
    );
  };
}
