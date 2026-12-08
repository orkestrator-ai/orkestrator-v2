/**
 * A callback whose identity never changes but which always runs the latest
 * function it was given.
 *
 * For handlers passed to memoised list rows (ui-performance 3002, IN-6d): a
 * handler that closes over a changing value (a projection revision, the
 * current session) would otherwise get a new identity on every parent render
 * and re-render every row with it. The latest function is installed in a
 * layout effect, so a handler called from an event always sees the props of
 * the last commit; it must not be called during render.
 */
import { useCallback, useLayoutEffect, useRef } from "react";

export function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}

/**
 * {@link useStableCallback} for an optional handler: `undefined` while none is
 * given, because rows show or hide the action it backs (Reveal, Revert,
 * Delete) by whether it is present.
 */
export function useStableOptionalCallback<Args extends unknown[], Result>(
  callback: ((...args: Args) => Result) | undefined,
): ((...args: Args) => Result) | undefined {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  const stable = useCallback((...args: Args) => latest.current!(...args), []);
  return callback ? stable : undefined;
}
