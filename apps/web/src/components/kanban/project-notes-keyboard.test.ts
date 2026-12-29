import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { notesSaveShortcut, takesNotesFocus } from "./project-notes-keyboard";

let page: HTMLElement;
let root: HTMLElement;
const find = (selector: string) => page.querySelector<HTMLElement>(selector)!;

beforeEach(() => {
  page = document.createElement("div");
  page.innerHTML = `
    <input id="search" />
    <button id="tab" role="tab"></button>
    <main><div id="notes"><textarea></textarea></div></main>`;
  document.body.append(page);
  root = find("#notes");
});
afterEach(() => page.remove());

/** What the shortcut means for a key pressed in `from`. */
function press(init: KeyboardEventInit, platform: "mac" | "other" = "other", from = "textarea") {
  const uses: ReturnType<typeof notesSaveShortcut>[] = [];
  const listener = (event: KeyboardEvent) => {
    uses.push(notesSaveShortcut(event, root, platform));
  };
  window.addEventListener("keydown", listener);
  find(from).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  window.removeEventListener("keydown", listener);
  expect(uses).toHaveLength(1);
  return uses[0]!;
}

describe("notesSaveShortcut", () => {
  test("is Cmd+S on macOS and Ctrl+S elsewhere", () => {
    expect(press({ key: "s", ctrlKey: true })).toBe("save");
    expect(press({ key: "s", metaKey: true })).toBeNull();
    expect(press({ key: "s", metaKey: true }, "mac")).toBe("save");
    expect(press({ key: "s", ctrlKey: true }, "mac")).toBeNull();
  });

  test("leaves other keys alone", () => {
    expect(press({ key: "s" })).toBeNull();
    expect(press({ key: "S", ctrlKey: true, shiftKey: true })).toBeNull();
    expect(press({ key: "s", ctrlKey: true, altKey: true })).toBeNull();
    expect(press({ key: "a", ctrlKey: true })).toBeNull();
  });

  test("goes by the letter on Latin layouts and by the key's place on others", () => {
    expect(press({ key: "s", code: "Semicolon", ctrlKey: true })).toBe("save");
    expect(press({ key: "o", code: "KeyS", ctrlKey: true })).toBeNull();
    expect(press({ key: "ы", code: "KeyS", ctrlKey: true })).toBe("save");
  });

  test("saves nothing from another field or under a dialog, and still stops the browser", () => {
    expect(press({ key: "s", ctrlKey: true }, "other", "#search")).toBe("keep");
    expect(press({ key: "s", ctrlKey: true }, "other", "#tab")).toBe("save");
    find("main").setAttribute("aria-hidden", "true");
    expect(press({ key: "s", ctrlKey: true })).toBe("keep");
  });

  test("does nothing for a page that is not on screen", () => {
    root.checkVisibility = () => false;
    expect(press({ key: "s", ctrlKey: true })).toBeNull();
  });
});

describe("takesNotesFocus", () => {
  test("takes the cursor from nothing that is in use", () => {
    expect(takesNotesFocus(root)).toBe(true);
    find("#search").focus();
    expect(takesNotesFocus(root)).toBe(false);
    find("textarea").focus();
    expect(takesNotesFocus(root)).toBe(true);
  });

  test("not under a dialog and not off screen", () => {
    find("main").setAttribute("aria-hidden", "true");
    expect(takesNotesFocus(root)).toBe(false);
    find("main").removeAttribute("aria-hidden");
    root.checkVisibility = () => false;
    expect(takesNotesFocus(root)).toBe(false);
  });
});
