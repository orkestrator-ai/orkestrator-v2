/**
 * Whether two values serialize to the same `JSON.stringify` text, decided by
 * walking them instead of serializing either.
 *
 * Used where a token is a hash of a view's JSON: when the freshly built view
 * encodes exactly like the cached one, the cached token is the token the new
 * view would hash to, so neither the serialization nor the hash is needed
 * (efficiency 2005, T-5). The walk allocates nothing and stops at the first
 * difference.
 *
 * Exact for plain JSON data: key order matters (it changes the text), keys
 * whose value JSON omits (undefined, functions, symbols) are skipped, and
 * array holes of those kinds compare as `null`, as `JSON.stringify` writes
 * them. Anything whose encoding the walk cannot decide cheaply — a `toJSON`
 * method, a non-plain object, a bigint, a non-finite number, nesting deeper
 * than {@link MAX_DEPTH} — answers `false`, so the caller hashes as before.
 */
const MAX_DEPTH = 64;

function omitted(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function plainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    typeof (value as { toJSON?: unknown }).toJSON !== "function"
  );
}

function same(left: unknown, right: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof left === "number" || typeof right === "number") {
    return (
      typeof left === "number" &&
      typeof right === "number" &&
      Number.isFinite(left) &&
      left === right
    );
  }
  if (left === right) return typeof left !== "bigint";
  if (left === null || right === null) return false;
  if (typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      const a = omitted(left[index]) ? null : left[index];
      const b = omitted(right[index]) ? null : right[index];
      if (!same(a, b, depth + 1)) return false;
    }
    return true;
  }
  if (Array.isArray(right) || !plainObject(left) || !plainObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  let r = 0;
  for (const key of leftKeys) {
    const value = leftRecord[key];
    if (omitted(value)) continue;
    while (r < rightKeys.length && omitted(rightRecord[rightKeys[r]!])) r += 1;
    if (r >= rightKeys.length || rightKeys[r] !== key) return false;
    if (!same(value, rightRecord[key], depth + 1)) return false;
    r += 1;
  }
  while (r < rightKeys.length && omitted(rightRecord[rightKeys[r]!])) r += 1;
  return r === rightKeys.length;
}

/** True only when `JSON.stringify(left) === JSON.stringify(right)` is certain. */
export function sameJsonEncoding(left: unknown, right: unknown): boolean {
  if (left !== null && typeof left === "object" && left === right) return true;
  return same(left, right, 0);
}
