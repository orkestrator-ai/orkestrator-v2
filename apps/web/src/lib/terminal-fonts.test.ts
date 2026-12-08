import { afterEach, describe, expect, mock, test } from "bun:test";
import { afterTerminalFontLoads, preloadTerminalFonts } from "./terminal-fonts";

/**
 * A `document.fonts` stand-in whose faces arrive only when the test says so,
 * the way a `font-display: swap` face arrives after the terminal has opened.
 */
function installFakeFonts() {
  const original = Object.getOwnPropertyDescriptor(document, "fonts");
  const pending: Array<{
    font: string;
    resolve: (faces: unknown[]) => void;
    reject: (error: Error) => void;
  }> = [];
  const load = mock((font: string) => {
    return new Promise<unknown[]>((resolve, reject) => pending.push({ font, resolve, reject }));
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load, ready: Promise.resolve() },
  });
  return {
    load,
    requested: () => pending.map((entry) => entry.font),
    arrive: (faces: unknown[] = [{}]) => {
      for (const entry of pending.splice(0)) entry.resolve(faces);
    },
    resolveRegular: () => pending.shift()?.resolve([{}]),
    rejectBold: () => pending.shift()?.reject(new Error("bold font unavailable")),
    restore: () => {
      if (original) Object.defineProperty(document, "fonts", original);
      else delete (document as { fonts?: unknown }).fonts;
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let fake: ReturnType<typeof installFakeFonts> | null = null;
afterEach(() => {
  fake?.restore();
  fake = null;
});

describe("terminal fonts", () => {
  test("the idle preload asks for both bundled faces", async () => {
    fake = installFakeFonts();
    const preload = preloadTerminalFonts();
    expect(fake.requested()).toEqual([
      '400 16px "FiraCode Nerd Font"',
      '700 16px "FiraCode Nerd Font"',
    ]);
    fake.arrive();
    await preload;
  });

  test("a terminal opened before the face arrived refits when it does", async () => {
    fake = installFakeFonts();
    const refit = mock(() => undefined);
    afterTerminalFontLoads('"FiraCode Nerd Font", "Fira Code", monospace', 13, refit);
    expect(fake.requested()).toEqual([
      '400 13px "FiraCode Nerd Font", "Fira Code", monospace',
      '700 13px "FiraCode Nerd Font", "Fira Code", monospace',
    ]);
    await flush();
    expect(refit).not.toHaveBeenCalled();

    fake.arrive();
    await flush();
    expect(refit).toHaveBeenCalledTimes(2);
  });

  test("regular refits while bold is still pending and survives bold failing", async () => {
    fake = installFakeFonts();
    const refit = mock(() => undefined);
    afterTerminalFontLoads('"FiraCode Nerd Font", monospace', 13, refit);
    fake.resolveRegular();
    await flush();
    expect(refit).toHaveBeenCalledTimes(1);
    fake.rejectBold();
    await flush();
    expect(refit).toHaveBeenCalledTimes(1);
  });

  test("a system font with no downloadable face needs no refit", async () => {
    fake = installFakeFonts();
    const refit = mock(() => undefined);
    afterTerminalFontLoads('"Menlo", monospace', 13, refit);
    fake.arrive([]);
    await flush();
    expect(refit).not.toHaveBeenCalled();
  });

  test("a failed or unparseable load leaves the terminal as it is", async () => {
    fake = installFakeFonts();
    fake.load.mockImplementation(() => Promise.reject(new Error("network")));
    const refit = mock(() => undefined);
    afterTerminalFontLoads('"FiraCode Nerd Font"', 13, refit);
    await flush();
    fake.load.mockImplementation(() => {
      throw new SyntaxError("bad font shorthand");
    });
    afterTerminalFontLoads("???", 13, refit);
    await flush();
    expect(refit).not.toHaveBeenCalled();
  });
});
