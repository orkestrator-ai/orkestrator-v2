import { describe, expect, test } from "bun:test";
import { APP_SHORTCUTS, matchAppShortcut } from "@orkestrator/protocol/keyboard-shortcuts";
import {
  KEYBOARD_SHORTCUT_GROUPS,
  detectShortcutPlatform,
  filterKeyboardShortcuts,
  isKeyboardShortcutsShortcut,
  isSubmitShortcut,
  isZoomResetShortcut,
  LAST_TAB_INDEX,
  shortcutKeys,
  tabShortcutTarget,
} from "./keyboard-shortcuts";

function ids(groups: ReturnType<typeof filterKeyboardShortcuts>): string[] {
  return groups.flatMap((group) => group.shortcuts.map((shortcut) => shortcut.id));
}

function keydown(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", init);
}

describe("keyboard shortcut catalog", () => {
  test("numbered tab help matches the platform's available numbers", () => {
    const shortcut = KEYBOARD_SHORTCUT_GROUPS.find((group) => group.id === "tabs")?.shortcuts.find(
      (entry) => entry.id === "select-tab",
    );
    expect(shortcut).toMatchObject({
      description: "Switch to a numbered tab",
      mac: ["⌃", "1–9"],
      other: ["Ctrl", "1–8"],
    });
  });

  test("ids are unique", () => {
    const all = KEYBOARD_SHORTCUT_GROUPS.flatMap((group) => group.shortcuts.map((s) => s.id));
    expect(new Set(all).size).toBe(all.length);
  });

  test("no two surface-wide shortcuts share a chord, on either platform", () => {
    // Keys that belong to one surface (the composer, a terminal, a dialog) can
    // repeat across surfaces; every group but those is reachable at once.
    const shared = new Set(["general", "tabs", "environment", "editors"]);
    const shortcuts = KEYBOARD_SHORTCUT_GROUPS.filter((group) => shared.has(group.id)).flatMap(
      (group) => group.shortcuts,
    );
    for (const platform of ["mac", "other"] as const) {
      const seen = new Map<string, string>();
      for (const shortcut of shortcuts) {
        const keys = shortcutKeys(shortcut, platform);
        if (!keys || shortcut.id === "create-environment-submit") continue;
        const chord = keys.join("+");
        expect({ chord, id: seen.get(chord) ?? shortcut.id }).toEqual({ chord, id: shortcut.id });
        seen.set(chord, shortcut.id);
      }
    }
  });

  test("the rotate shortcut is listed, with ⌘⇧G left to the run-script dialog", () => {
    const shortcuts = KEYBOARD_SHORTCUT_GROUPS.flatMap((group) => group.shortcuts);
    const rotate = shortcuts.find((shortcut) => shortcut.id === "rotate-sidebar-grouping")!;
    expect(rotate.app).toBe(true);
    expect(rotate.mac).toEqual(["⌘", "⇧", "D"]);
    expect(rotate.other).toEqual(["Ctrl", "Shift", "D"]);
    expect(shortcuts.find((shortcut) => shortcut.id === "configure-scripts")?.mac).toEqual([
      "⌘",
      "⇧",
      "G",
    ]);
    // Found by the words someone would search the dialog with.
    expect(
      filterKeyboardShortcuts("compact", "other").flatMap((group) => group.shortcuts),
    ).toContainEqual(rotate);
  });

  test("an empty query lists every shortcut on macOS", () => {
    const total = KEYBOARD_SHORTCUT_GROUPS.reduce((sum, group) => sum + group.shortcuts.length, 0);
    expect(ids(filterKeyboardShortcuts("", "mac"))).toHaveLength(total);
  });

  test("Windows and Linux key caps name Ctrl, Shift and Alt instead of macOS symbols", () => {
    for (const shortcut of KEYBOARD_SHORTCUT_GROUPS.flatMap((group) => group.shortcuts)) {
      for (const key of shortcut.other ?? []) {
        expect({ id: shortcut.id, key }).toEqual({
          id: shortcut.id,
          key: expect.not.stringMatching(/[⌘⌥⌃⇧↵⌫]|\b(Cmd|Command|Option)\b/),
        });
      }
    }
  });

  test("macOS key caps use the modifier symbols", () => {
    for (const shortcut of KEYBOARD_SHORTCUT_GROUPS.flatMap((group) => group.shortcuts)) {
      for (const key of shortcut.mac) {
        expect({ id: shortcut.id, key }).toEqual({
          id: shortcut.id,
          key: expect.not.stringMatching(/^(Ctrl|Shift|Alt|Enter)$/),
        });
      }
    }
  });

  test("macOS-only shortcuts are hidden on other platforms", () => {
    const other = ids(filterKeyboardShortcuts("", "other"));
    expect(other).toContain("search-projects");
    expect(other).toContain("new-agent-tab");
    expect(other).not.toContain("new-terminal-tab");
  });

  test("matches descriptions, group titles and keywords", () => {
    expect(ids(filterKeyboardShortcuts("files panel", "mac"))).toEqual(["toggle-files-panel"]);
    expect(ids(filterKeyboardShortcuts("design canvas undo", "mac"))).toEqual(["design-undo"]);
    expect(ids(filterKeyboardShortcuts("vscode", "mac"))).toEqual(["open-in-editor"]);
    expect(ids(filterKeyboardShortcuts("view menu", "other"))).toEqual(["show-shortcuts"]);
  });

  test("matches key names and symbols", () => {
    expect(ids(filterKeyboardShortcuts("cmd shift slash", "mac"))).toContain("show-shortcuts");
    expect(ids(filterKeyboardShortcuts("⌘⇧/", "mac"))).toEqual(["show-shortcuts"]);
    expect(ids(filterKeyboardShortcuts("ctrl shift slash", "other"))).toContain("show-shortcuts");
    expect(ids(filterKeyboardShortcuts("cmd k", "mac"))).toContain("search-projects");
  });

  test('"slash" and "?" find the shortcuts dialog', () => {
    for (const platform of ["mac", "other"] as const) {
      expect(ids(filterKeyboardShortcuts("slash", platform))).toContain("show-shortcuts");
      expect(ids(filterKeyboardShortcuts("?", platform))).toContain("show-shortcuts");
    }
  });

  test("drops groups with no matches", () => {
    const groups = filterKeyboardShortcuts("address bar", "mac");
    expect(groups.map((group) => group.id)).toEqual(["editors"]);
    expect(filterKeyboardShortcuts("no such shortcut", "mac")).toEqual([]);
  });
});

describe("detectShortcutPlatform", () => {
  test.each([
    ["MacIntel", "mac"],
    ["iPad", "mac"],
    ["Linux x86_64", "other"],
    ["Linux aarch64", "other"],
    ["Win32", "other"],
  ] as const)("reads %s as %s", (platform, expected) => {
    expect(detectShortcutPlatform({ platform, userAgent: "" })).toBe(expected);
  });

  test("falls back to the user agent when the platform is blank", () => {
    expect(
      detectShortcutPlatform({
        platform: "",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      }),
    ).toBe("mac");
    expect(
      detectShortcutPlatform({
        platform: "",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Electron/45.0.0",
      }),
    ).toBe("other");
    expect(
      detectShortcutPlatform({
        platform: "",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      }),
    ).toBe("other");
  });

  test("treats a missing navigator as Windows/Linux", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined });
      expect(detectShortcutPlatform()).toBe("other");
    } finally {
      if (descriptor) {
        Object.defineProperty(globalThis, "navigator", descriptor);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });
});

describe("app-level shortcuts", () => {
  const all = KEYBOARD_SHORTCUT_GROUPS.flatMap((group) => group.shortcuts);

  test("the catalog lists exactly the shortcuts every key router routes", () => {
    expect(
      all
        .filter((shortcut) => shortcut.app)
        .map((shortcut) => shortcut.id)
        .sort(),
    ).toEqual(APP_SHORTCUTS.map((shortcut) => shortcut.id).sort());
  });

  test("each one's advertised keys are the chord the routers match, on both platforms", () => {
    for (const shortcut of all.filter((entry) => entry.app)) {
      for (const keys of [shortcut.mac, shortcut.other!]) {
        const chord = {
          key: keys.at(-1)!.toLowerCase(),
          metaKey: keys.includes("⌘"),
          ctrlKey: keys.includes("Ctrl"),
          shiftKey: keys.includes("⇧") || keys.includes("Shift"),
          altKey: false,
        };
        expect(matchAppShortcut(chord)).toBe(shortcut.id as (typeof APP_SHORTCUTS)[number]["id"]);
      }
    }
  });
});

describe("isKeyboardShortcutsShortcut", () => {
  test("accepts Cmd+Shift+/ and Ctrl+Shift+/, reported as / or ?", () => {
    for (const key of ["/", "?"]) {
      for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
        expect(
          isKeyboardShortcutsShortcut(keydown({ key, code: "Slash", shiftKey: true, ...modifier })),
        ).toBe(true);
      }
    }
  });

  test("no longer opens on Cmd+Shift+K or Ctrl+Shift+K", () => {
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      expect(
        isKeyboardShortcutsShortcut(
          keydown({ key: "K", code: "KeyK", shiftKey: true, ...modifier }),
        ),
      ).toBe(false);
    }
  });

  test("the advertised toggle keys match the owning shortcut handler", () => {
    const shortcut = KEYBOARD_SHORTCUT_GROUPS.flatMap((group) => group.shortcuts).find(
      (shortcut) => shortcut.id === "show-shortcuts",
    )!;
    for (const keys of [shortcut.mac, shortcut.other!]) {
      expect(
        isKeyboardShortcutsShortcut(
          keydown({
            key: keys.at(-1)!,
            metaKey: keys.includes("⌘"),
            ctrlKey: keys.includes("Ctrl"),
            shiftKey: keys.includes("⇧") || keys.includes("Shift"),
          }),
        ),
      ).toBe(true);
    }
  });

  test("uses the typed / instead of a different layout's physical Slash key", () => {
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      // German: Shift+7 types /, and the Slash position types -.
      expect(
        isKeyboardShortcutsShortcut(
          keydown({ key: "-", code: "Slash", shiftKey: true, ...modifier }),
        ),
      ).toBe(false);
      expect(
        isKeyboardShortcutsShortcut(
          keydown({ key: "/", code: "Digit7", shiftKey: true, ...modifier }),
        ),
      ).toBe(true);
    }
  });

  test("falls back to the physical Slash key on a layout that types no ASCII there", () => {
    expect(
      isKeyboardShortcutsShortcut(
        keydown({ key: ".", code: "Slash", metaKey: true, shiftKey: true }),
      ),
    ).toBe(false);
    expect(
      isKeyboardShortcutsShortcut(
        keydown({ key: "ю", code: "Slash", metaKey: true, shiftKey: true }),
      ),
    ).toBe(true);
    expect(
      isKeyboardShortcutsShortcut(
        keydown({ key: "ю", code: "Period", metaKey: true, shiftKey: true }),
      ),
    ).toBe(false);
  });

  test("leaves Cmd+/ and other combinations alone", () => {
    expect(isKeyboardShortcutsShortcut(keydown({ key: "/", code: "Slash", metaKey: true }))).toBe(
      false,
    );
    expect(
      isKeyboardShortcutsShortcut(
        keydown({ key: "/", code: "Slash", metaKey: true, ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
    expect(
      isKeyboardShortcutsShortcut(
        keydown({ key: "/", code: "Slash", metaKey: true, shiftKey: true, altKey: true }),
      ),
    ).toBe(false);
    expect(isKeyboardShortcutsShortcut(keydown({ key: "?", code: "Slash", shiftKey: true }))).toBe(
      false,
    );
  });
});

describe("isSubmitShortcut", () => {
  test("accepts ⌘↵ and Ctrl+Enter", () => {
    expect(isSubmitShortcut(keydown({ key: "Enter", metaKey: true }))).toBe(true);
    expect(isSubmitShortcut(keydown({ key: "Enter", ctrlKey: true }))).toBe(true);
  });

  test("rejects native and React IME confirmation events", () => {
    const event = keydown({ key: "Enter", metaKey: true, isComposing: false, keyCode: 229 });
    expect(isSubmitShortcut(event)).toBe(false);
    expect(
      isSubmitShortcut({
        key: "Enter",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        nativeEvent: { isComposing: false, keyCode: 229 },
      }),
    ).toBe(false);
    expect(
      isSubmitShortcut({
        key: "Enter",
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
        nativeEvent: { isComposing: true },
      }),
    ).toBe(false);
  });

  test("ignores plain, Shift and Alt Enter, other keys and IME composition", () => {
    expect(isSubmitShortcut(keydown({ key: "Enter" }))).toBe(false);
    expect(isSubmitShortcut(keydown({ key: "Enter", metaKey: true, shiftKey: true }))).toBe(false);
    expect(isSubmitShortcut(keydown({ key: "Enter", ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSubmitShortcut(keydown({ key: "a", metaKey: true }))).toBe(false);
    expect(isSubmitShortcut(keydown({ key: "Enter", metaKey: true, isComposing: true }))).toBe(
      false,
    );
  });
});

describe("tabShortcutTarget", () => {
  const ctrl = (digit: number, extra: KeyboardEventInit = {}) =>
    keydown({ ctrlKey: true, code: `Digit${digit}`, key: String(digit), ...extra });

  test("Ctrl+1–8 select the first eight tabs everywhere", () => {
    for (const platform of ["mac", "other"] as const)
      for (let digit = 1; digit <= 8; digit++)
        expect(tabShortcutTarget(ctrl(digit), platform)).toBe(digit - 1);
  });

  test("on macOS ⌃9 is the ninth tab and ⌃0 the last", () => {
    expect(tabShortcutTarget(ctrl(9), "mac")).toBe(8);
    expect(tabShortcutTarget(ctrl(0), "mac")).toBe(LAST_TAB_INDEX);
  });

  test("elsewhere Ctrl+9 is the last tab and Ctrl+0 is left to Actual Size", () => {
    expect(tabShortcutTarget(ctrl(9), "other")).toBe(LAST_TAB_INDEX);
    expect(tabShortcutTarget(ctrl(0), "other")).toBeNull();
  });

  test("reads the physical key, falling back to the character", () => {
    expect(tabShortcutTarget(keydown({ ctrlKey: true, code: "Digit3", key: '"' }), "mac")).toBe(2);
    expect(tabShortcutTarget(keydown({ ctrlKey: true, key: "0" }), "mac")).toBe(LAST_TAB_INDEX);
  });

  test("ignores other modifiers and plain digits", () => {
    expect(tabShortcutTarget(keydown({ code: "Digit1", key: "1" }), "mac")).toBeNull();
    for (const extra of [{ metaKey: true }, { altKey: true }, { shiftKey: true }])
      expect(tabShortcutTarget(ctrl(1, extra), "mac")).toBeNull();
  });
});

describe("isZoomResetShortcut", () => {
  test("is ⌘0 on macOS, leaving ⌃0 to the last-tab shortcut", () => {
    expect(isZoomResetShortcut(keydown({ metaKey: true, key: "0" }), "mac")).toBe(true);
    expect(isZoomResetShortcut(keydown({ ctrlKey: true, key: "0" }), "mac")).toBe(false);
  });

  test("is Ctrl+0 (or ⌘0) elsewhere", () => {
    expect(isZoomResetShortcut(keydown({ ctrlKey: true, key: "0" }), "other")).toBe(true);
    expect(isZoomResetShortcut(keydown({ metaKey: true, key: "0" }), "other")).toBe(true);
  });

  test("needs exactly one modifier, no Alt, and the 0 key", () => {
    for (const platform of ["mac", "other"] as const) {
      expect(isZoomResetShortcut(keydown({ key: "0" }), platform)).toBe(false);
      expect(
        isZoomResetShortcut(keydown({ metaKey: true, ctrlKey: true, key: "0" }), platform),
      ).toBe(false);
      expect(
        isZoomResetShortcut(
          keydown({ metaKey: true, ctrlKey: true, altKey: true, key: "0" }),
          platform,
        ),
      ).toBe(false);
      expect(
        isZoomResetShortcut(keydown({ ctrlKey: true, altKey: true, key: "0" }), platform),
      ).toBe(false);
      expect(isZoomResetShortcut(keydown({ metaKey: true, key: "9" }), platform)).toBe(false);
    }
  });
});
