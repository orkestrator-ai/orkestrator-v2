import { describe, expect, test } from "bun:test";
import { createFrameSlots } from "./frameSlots";

describe("frame slots", () => {
  test("each allocation has its own limit and claims", () => {
    const one = createFrameSlots(1);
    const two = createFrameSlots(2);
    for (const id of ["a", "b", "c"]) {
      one.setClaim(id, "visible");
      two.setClaim(id, "visible");
    }
    expect(one.stats()).toEqual({ claims: 3, granted: 1 });
    expect(two.stats()).toEqual({ claims: 3, granted: 2 });
    one.reset();
    expect(one.stats()).toEqual({ claims: 0, granted: 0 });
    expect(two.granted("a")).toBe(true);
  });

  test("a block being used takes the slot of one that is only on screen", () => {
    const slots = createFrameSlots(1);
    slots.setClaim("a", "visible");
    slots.setClaim("b", "interacting");
    expect(slots.granted("a")).toBe(false);
    expect(slots.granted("b")).toBe(true);
    slots.setClaim("b", null);
    expect(slots.granted("a")).toBe(true);
  });

  test("among blocks the reader asked for, the latest request holds the slot", () => {
    const slots = createFrameSlots(1);
    for (const id of ["a", "b", "a", "b"]) {
      slots.setClaim(id, "interacting", slots.nextRequest());
      expect(slots.granted(id)).toBe(true);
      expect(slots.stats().granted).toBe(1);
    }
    // Asking still ranks below an expanded document.
    slots.setClaim("c", "expanded");
    slots.setClaim("a", "interacting", slots.nextRequest());
    expect(slots.granted("c")).toBe(true);
    expect(slots.granted("a")).toBe(false);
  });
});
