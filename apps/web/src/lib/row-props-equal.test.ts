import { expect, test } from "bun:test";
import { rowPropsEqual } from "./row-props-equal";

const compare = rowPropsEqual<{ data: unknown; onClick?: () => void; extra?: unknown }>("data");

test("compares data structurally and handlers by identity", () => {
  const onClick = () => {};
  const previous = { data: { values: ["one", "two"] }, onClick };
  const next = { data: { values: ["one", "two"] }, onClick };
  expect(compare(previous, next)).toBe(true);
  expect(compare(previous, { ...next, onClick: () => {} })).toBe(false);
});

test("requires matching own keys, including explicitly undefined values", () => {
  expect(compare({ data: null }, { data: null, extra: undefined })).toBe(false);
  expect(compare({ data: null, extra: undefined }, { data: null, onClick: undefined })).toBe(false);
  expect(compare({ data: { value: undefined } }, { data: {} })).toBe(false);
});

test("treats fresh non-JSON objects as changed, including nested Dates and Maps", () => {
  const activityAt = new Date(1);
  expect(compare({ data: { activityAt } }, { data: { activityAt: new Date(2) } })).toBe(false);
  expect(compare({ data: { activityAt } }, { data: { activityAt } })).toBe(true);
  expect(compare({ data: new Map([["key", 1]]) }, { data: new Map([["key", 2]]) })).toBe(false);
  expect(compare({ data: new Date(1) }, { data: {} })).toBe(false);
});

test("treats equal data beyond the work budget as changed", () => {
  const data = Array<string>(100_000).fill("value");
  expect(compare({ data }, { data: data.slice() })).toBe(false);
});
