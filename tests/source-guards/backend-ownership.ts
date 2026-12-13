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
const domain =
  /operation|workflow|project|environment|session|pipeline|review|pullRequest|job|queue|dispatch|ticket|resource/i;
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
  const warnings: string[] = [];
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
  function warn(rule: Rule, node: AnyNode) {
    const line = source.slice(0, node.start).split("\n").length;
    if (added(line)) warnings.push(`${file}:${line} [${rule}] ${advice[rule]}`);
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
      let advances = suspicious(arg.name ?? memberName(arg) ?? "");
      if (isFunction(arg))
        walk(arg, (child) => {
          if (
            child.type === "CallExpression" &&
            (suspicious(calleeName(child) ?? "") || isWrite(child))
          )
            advances = true;
        });
      if (advances) warn("timer", node);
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
  return warnings;
}

// Restrict review to added lines, but inspect the whole function so a second
// write added beside an existing one is visible. Include untracked modules.
export function reviewOwnership(index: RepositoryIndex): string[] {
  function git(...args: string[]) {
    const result = spawnSync("git", args, {
      cwd: index.root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    return result.status === 0 ? result.stdout : null;
  }
  const base =
    git("merge-base", "origin/main", "HEAD")?.trim() ||
    git("rev-parse", "--verify", "HEAD^")?.trim() ||
    "HEAD";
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
  const ranges = new Map<string, Array<[number, number]>>();
  let current: Array<[number, number]> = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) current = [];
    if (line.startsWith("+++ b/")) ranges.set(line.slice(6).trimEnd(), current);
    const hunk = /^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) current.push([Number(hunk[1]), Number(hunk[2] ?? 1)]);
  }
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
  return warnings;
}
