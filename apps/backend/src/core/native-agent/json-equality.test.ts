import { describe, expect, test } from "bun:test";
import { sameJsonEncoding } from "./json-equality.js";

const agree = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

describe("sameJsonEncoding", () => {
  const equalPairs: Array<[string, unknown, unknown]> = [
    [
      "equal nested data",
      { a: [1, "x", { b: true, c: null }] },
      { a: [1, "x", { b: true, c: null }] },
    ],
    ["omitted undefined keys", { a: 1, b: undefined }, { a: 1 }],
    ["omitted keys on the other side", { a: 1 }, { a: 1, b: undefined, c: () => 1 }],
    ["undefined array holes as null", [undefined, 1], [null, 1]],
    ["negative zero", { n: -0 }, { n: 0 }],
    ["same object", { a: 1 }, undefined],
  ];
  test.each(equalPairs)("%s encodes the same", (_name, left, right) => {
    const other = right === undefined ? left : right;
    expect(agree(left, other)).toBe(true);
    expect(sameJsonEncoding(left, other)).toBe(true);
  });

  const differentPairs: Array<[string, unknown, unknown]> = [
    ["a changed leaf", { a: [1, 2] }, { a: [1, 3] }],
    ["key order", { a: 1, b: 2 }, { b: 2, a: 1 }],
    ["an added key", { a: 1 }, { a: 1, b: 2 }],
    ["array length", [1], [1, 2]],
    ["string and number", { a: "1" }, { a: 1 }],
    ["array and object", { a: [] }, { a: {} }],
  ];
  test.each(differentPairs)("%s differs", (_name, left, right) => {
    expect(agree(left, right)).toBe(false);
    expect(sameJsonEncoding(left, right)).toBe(false);
  });

  test("answers false where it cannot decide cheaply, never a false true", () => {
    const dated = { at: new Date(0) };
    expect(sameJsonEncoding(dated, { at: new Date(0) })).toBe(false);
    expect(sameJsonEncoding({ n: Number.NaN }, { n: Number.NaN })).toBe(false);
    expect(sameJsonEncoding({ toJSON: () => 1 }, { toJSON: () => 1 })).toBe(false);
    let deep: unknown = 1;
    for (let index = 0; index < 100; index += 1) deep = [deep];
    expect(sameJsonEncoding(deep, JSON.parse(JSON.stringify(deep)))).toBe(false);
  });
});
