import { spawnSync } from "node:child_process";
import { parseSync } from "oxc-parser";
import { calleeName, isFunction, memberName, walk, type AnyNode } from "./ast";
import { isTestSource } from "./paths";
import type { RepositoryIndex } from "./repository-index";

const advice = {
  sequence: "Can one backend operation own these writes and recover a partial result?",
  timer: "Will this retry or mutation continue after the last client disconnects?",
  lock: "Ensure the backend arbitrates competing writers across windows.",
  persistence: "Keep shared progress and resumable drafts in the owning backend.",
  policy: "Check that all entry points share backend validation and authorization.",
};
type Rule = keyof typeof advice;
const mutation =
  /^(?:create|delete|remove|start|stop|save|update|launch|submit|retry|cancel|merge|approve|send|apply|enqueue|dispatch)(?:[A-Z_]|$)/;
// `dispatch` is deliberately absent: a bare reducer or controller `dispatch`
// is presentation state unless its target names a backend domain.
const domain =
  /operation|workflow|project|environment|session|pipeline|review|pullRequest|job|queue|ticket|resource/i;
const policy =
  /^(?:can|may|should|validate|isAllowedTo)(?:Delete|Remove|Start|Launch|Merge|Retry|Approve|Deploy|Create|Stop|Run|Publish|Send|Edit)/;

export function ownershipWarnings(
  file: string,
  source: string,
  added: (line: number) => boolean = () => true,
): string[] {
  if (!file.startsWith("apps/web/src/") || isTestSource(file) || !/\.[jt]sx?$/.test(file))
    return [];
  const { program } = parseSync(file, source);
  const warnings = new Set<string>();
  const writes = new Map<AnyNode, AnyNode[]>();
  const slice = (node: AnyNode) => source.slice(node.start, node.end);
  function isWrite(node: AnyNode) {
    const name = calleeName(node) ?? "";
    const target = slice(node.callee);
    const arg = node.arguments[0];
    const command = arg?.type === "Literal" && typeof arg.value === "string" ? arg.value : "";
    return (
      (mutation.test(name) &&
        (domain.test(target) || /^(?:api|backend|commands)\./.test(target))) ||
      (/^(?:invoke|command|call|execute|invokeCommand|invokeBackend)$/.test(name) &&
        (mutation.test(command) ||
          /[._](?:create|remove|delete|update|start|stop|save|merge)$/.test(command)))
    );
  }
  const lineOf = (node: AnyNode) => source.slice(0, node.start).split("\n").length;
  function warn(rule: Rule, node: AnyNode) {
    const line = lineOf(node);
    if (added(line)) warnings.add(`${file}:${line} [${rule}] ${advice[rule]}`);
  }
  walk(program, (node, parents) => {
    if (node.type === "VariableDeclarator" || node.type === "FunctionDeclaration") {
      const name = node.id?.name ?? "";
      if (
        policy.test(name) &&
        domain.test(name) &&
        (node.body ||
          isFunction(node.init) ||
          node.init?.type === "BinaryExpression" ||
          node.init?.type === "LogicalExpression")
      )
        warn("policy", node);
      if (
        /lock|inFlight|pending|running|busy/i.test(name) &&
        domain.test(name) &&
        node.init &&
        /^(?:new (?:Set|Map)|useRef|false)/.test(slice(node.init))
      )
        warn("lock", node);
    }
    if (node.type !== "CallExpression") return;
    const name = calleeName(node) ?? "";
    const target = slice(node.callee);
    const arg = node.arguments[0];

    if (["setInterval", "setTimeout"].includes(name) && arg) {
      // Inspect the callback's calls, not comments, toast text or JSX labels.
      const workflow = /^(?:retry|resume|dispatch|reconcile|enqueue)(?:[A-Z_]|$)/;
      const suspicious = (id: string) =>
        (workflow.test(id) && id !== "dispatch" && !/Focus|Render|Layout|Animation/.test(id)) ||
        (mutation.test(id) && domain.test(id));
      const hits: AnyNode[] = [];
      if (suspicious(arg.name ?? memberName(arg) ?? "")) hits.push(arg);
      if (isFunction(arg))
        walk(arg, (child) => {
          if (
            child.type === "CallExpression" &&
            (suspicious(calleeName(child) ?? "") || isWrite(child))
          )
            hits.push(child);
        });
      // A new timer is reported where it starts; a workflow call added inside
      // an existing timer is reported on its own line.
      if (hits.length && added(lineOf(node))) warn("timer", node);
      else for (const hit of hits) warn("timer", hit);
    }
    if (
      ((name === "setItem" && /(?:local|session)Storage/.test(target)) ||
        name === "persist" ||
        (name === "put" && /indexedDB|objectStore/.test(target))) &&
      /shared|operation|workflow|progress|pending|queue|(?:session|prompt|compose)[-_:]?draft|retry/i.test(
        slice(node),
      )
    )
      warn("persistence", node);
    if (!isWrite(node)) return;
    const scope = parents.findLast(isFunction) ?? program;
    const calls = writes.get(scope) ?? [];
    calls.push(node);
    writes.set(scope, calls);
  });
  for (const calls of writes.values())
    if (calls.length > 1) for (const call of calls) warn("sequence", call);
  return [...warnings];
}

const GIT_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/**
 * The path of a `+++` diff header, or null for `/dev/null`. Git C-quotes a
 * path holding a quote, backslash or control character (and, unless
 * core.quotePath is off, any non-ASCII byte) as octal escapes of its UTF-8
 * bytes; the index lists raw names, so decode to match them.
 */
export function diffHeaderPath(header: string): string | null {
  let raw = header.endsWith("\t") ? header.slice(0, -1) : header;
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length > 1) {
    const bytes: number[] = [];
    const body = raw.slice(1, -1);
    for (let index = 0; index < body.length; index += 1) {
      const char = body[index]!;
      if (char !== "\\") {
        const point = body.codePointAt(index)!;
        const text = String.fromCodePoint(point);
        bytes.push(...Buffer.from(text, "utf8"));
        index += text.length - 1;
        continue;
      }
      const next = body[++index] ?? "";
      const octal = /^[0-7]{3}/.exec(body.slice(index));
      if (octal) {
        bytes.push(Number.parseInt(octal[0], 8));
        index += 2;
      } else bytes.push(GIT_ESCAPES[next] ?? next.charCodeAt(0));
    }
    raw = Buffer.from(bytes).toString("utf8");
  }
  return raw.startsWith("b/") ? raw.slice(2) : null;
}

/** Added line ranges per file, as `[start, count]`, from `git diff --unified=0`. */
export function addedRanges(diff: string): Map<string, Array<[number, number]>> {
  const ranges = new Map<string, Array<[number, number]>>();
  let current: Array<[number, number]> = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) current = [];
    if (line.startsWith("+++ ")) {
      const file = diffHeaderPath(line.slice(4));
      if (file !== null) ranges.set(file, current);
    }
    const hunk = /^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) current.push([Number(hunk[1]), Number(hunk[2] ?? 1)]);
  }
  return ranges;
}

// Restrict review to added lines, but inspect the whole function so a second
// write added beside an existing one is visible. Include untracked modules.
//
// The base is the merge base with the pull request's target branch when
// GitHub names one and it was fetched, else with origin/main, else the first
// parent: a CI pull request checks out its merge commit, whose first parent
// is the target branch, so a two-commit checkout reviews exactly the PR.
export function reviewOwnership(
  index: RepositoryIndex,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  function git(...args: string[]) {
    const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: index.root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    return result.status === 0 ? result.stdout : null;
  }
  const targets = [
    ...(env.GITHUB_BASE_REF ? [`origin/${env.GITHUB_BASE_REF}`] : []),
    "origin/main",
  ];
  let base: string | undefined;
  for (const target of targets) {
    base ||= git("merge-base", target, "HEAD")?.trim();
  }
  base ||= git("rev-parse", "--verify", "--quiet", "HEAD^")?.trim();
  const notes: string[] = [];
  if (!base) {
    base = "HEAD";
    notes.push(
      `No base commit (${targets.join(", ")} or HEAD^) is available, so only uncommitted ` +
        "renderer changes were reviewed. Fetch the target branch or more history and rerun.",
    );
  }
  const diff = git(
    "diff",
    "--no-ext-diff",
    "--no-color",
    "--no-renames",
    "--dst-prefix=b/",
    "--src-prefix=a/",
    "--unified=0",
    base,
    "--",
    "apps/web/src",
  );
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z", "--", "apps/web/src");
  if (diff === null || untracked === null)
    return ["Could not compare renderer sources. Check the Git checkout and rerun."];
  const ranges = addedRanges(diff);
  for (const file of untracked.split("\0")) if (file) ranges.set(file, [[1, Infinity]]);
  const warnings: string[] = [];
  for (const file of index.files) {
    const spans = ranges.get(file);
    if (!spans) continue;
    const source = index.read(file);
    if (source)
      warnings.push(
        ...ownershipWarnings(file, source, (line) =>
          spans.some(([start, count]) => line >= start && line < start + count),
        ),
      );
  }
  return [...notes, ...warnings];
}
