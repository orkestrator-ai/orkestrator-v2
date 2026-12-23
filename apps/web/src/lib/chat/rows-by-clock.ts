import type { NativeMessage } from "./native-message-types";

/**
 * The transcript with status rows derived from session state, each placed by
 * its clock among the rows already there, as `withUserCommandRows` places a
 * command.
 *
 * With earlier history still to load, a row older than the window is left out:
 * at the top of the window it would claim a place in the conversation it does
 * not have. Loading that history brings it back.
 */
export function withRowsByClock(
  messages: readonly NativeMessage[],
  statusRows: readonly NativeMessage[],
  options: { canLoadEarlier?: boolean } = {},
): NativeMessage[] {
  const firstAt = Date.parse(messages[0]?.createdAt ?? "");
  const rows = statusRows
    .filter(
      (row) =>
        !options.canLoadEarlier ||
        !Number.isFinite(firstAt) ||
        Date.parse(row.createdAt) >= firstAt,
    )
    .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  if (rows.length === 0) return [...messages];
  const result: NativeMessage[] = [];
  let next = 0;
  for (const message of messages) {
    const at = Date.parse(message.createdAt);
    while (next < rows.length && Number.isFinite(at) && Date.parse(rows[next]!.createdAt) < at) {
      result.push(rows[next]!);
      next += 1;
    }
    result.push(message);
  }
  for (; next < rows.length; next += 1) result.push(rows[next]!);
  return result;
}
