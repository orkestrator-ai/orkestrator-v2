/**
 * Prop comparison for memoised list rows (ui-performance 3002, IN-6d).
 *
 * A list's rows usually arrive from a read as fresh objects even when only
 * one of them changed: a board reload, a change-rows page, a session list. A
 * plain `memo` compares those by reference and re-renders every row. This
 * comparator compares every prop by reference except the named data props,
 * which it compares structurally (`deepEqualJson`, bounded: past its work
 * budget a value counts as changed, so the row simply renders).
 *
 * Handlers are still compared by reference, so the list must pass stable
 * ones (`useCallback`, `useStableCallback`).
 */
import { deepEqualJson } from "@/lib/chat/message-identity";

export function rowPropsEqual<Props extends object>(
  ...dataProps: readonly (keyof Props)[]
): (previous: Readonly<Props>, next: Readonly<Props>) => boolean {
  const structural = new Set<PropertyKey>(dataProps);
  return (previous, next) => {
    const previousKeys = Object.keys(previous) as (keyof Props)[];
    if (previousKeys.length !== Object.keys(next).length) return false;
    for (const key of previousKeys) {
      if (!Object.prototype.hasOwnProperty.call(next, key)) return false;
      const before = previous[key];
      const after = next[key];
      if (Object.is(before, after)) continue;
      if (!structural.has(key) || !deepEqualJson(before, after)) return false;
    }
    return true;
  };
}
