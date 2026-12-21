/**
 * The iOS workspace's tap-to-dismiss script (`RemoteWebView.keyboardDismissalScript`).
 *
 * The XCTest runs it inside WebKit on macOS only. This suite runs the same
 * source in a DOM on every platform so each branch is covered where the
 * default suite runs: a still tap outside the field blurs it, and taps on the
 * field, on controls, on a widget's surface beside its hidden helper textarea
 * (xterm.js, Monaco), and gestures (drag, long press, cancel, second finger,
 * mouse) do not.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const swiftSource = readFileSync(
  path.resolve(import.meta.dir, "../../apps/ios/OrkestratorMobile/Views/RemoteWebView.swift"),
  "utf8",
);

function keyboardDismissalScript(): string {
  const match = /static let keyboardDismissalScript = #"""\n([\s\S]*?)\n\s*"""#/.exec(swiftSource);
  if (!match?.[1]) throw new Error("keyboardDismissalScript not found in RemoteWebView.swift");
  return match[1];
}

interface TapOptions {
  pointerType?: string;
  isPrimary?: boolean;
  pointerId?: number;
  moveY?: number;
  heldMs?: number;
  cancel?: boolean;
}

function pointer(type: string, options: TapOptions, clientY: number, timeStamp: number) {
  const event = new PointerEvent(type, {
    bubbles: true,
    pointerType: options.pointerType ?? "touch",
    isPrimary: options.isPrimary ?? true,
    pointerId: options.pointerId ?? 1,
    clientX: 0,
    clientY,
  });
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  return event;
}

function tap(selector: string, options: TapOptions = {}) {
  const target = document.querySelector(selector);
  if (!target) throw new Error(`no element for ${selector}`);
  target.dispatchEvent(pointer("pointerdown", options, 0, 1000));
  if (options.cancel) target.dispatchEvent(pointer("pointercancel", options, 0, 1010));
  target.dispatchEvent(
    pointer("pointerup", options, options.moveY ?? 0, 1000 + (options.heldMs ?? 50)),
  );
}

function focus(selector: string): HTMLElement {
  const field = document.querySelector<HTMLElement>(selector);
  if (!field) throw new Error(`no element for ${selector}`);
  field.focus();
  expect(document.activeElement).toBe(field);
  return field;
}

beforeAll(() => {
  // Installed once: the script registers document listeners, as it does once per page.
  new Function(keyboardDismissalScript())();
});

afterEach(() => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  document.body.innerHTML = "";
});

describe("iOS keyboard dismissal script", () => {
  test("is the script the workspace web view injects", () => {
    expect(swiftSource).toContain("source: keyboardDismissalScript");
  });

  test("a still tap outside the field blurs it, a tap on the field does not", () => {
    document.body.innerHTML = `<textarea id="field">Draft</textarea><main>Transcript</main>`;
    const field = focus("#field");
    tap("#field");
    expect(document.activeElement).toBe(field);
    tap("main");
    expect(document.activeElement).not.toBe(field);
    expect((field as HTMLTextAreaElement).value).toBe("Draft");
  });

  test("a contenteditable field keeps focus when its own content is tapped", () => {
    document.body.innerHTML = `<div id="field" contenteditable="true"><span>Draft</span></div><main>T</main>`;
    const field = focus("#field");
    tap("#field span");
    expect(document.activeElement).toBe(field);
    tap("main");
    expect(document.activeElement).not.toBe(field);
  });

  test("controls, labels and other fields keep the keyboard", () => {
    document.body.innerHTML = `
      <input id="field" />
      <button><span>Send</span></button>
      <a href="#x">Link</a>
      <label>Name</label>
      <select><option>One</option></select>
      <div role="option">Choice</div>
      <div role="menuitem">Item</div>
      <div contenteditable="true">Other</div>`;
    const field = focus("#field");
    for (const selector of [
      "button span",
      "a",
      "label",
      "select",
      "[role=option]",
      "[role=menuitem]",
      "[contenteditable]",
    ]) {
      tap(selector);
      expect(document.activeElement).toBe(field);
    }
  });

  test("drags, long presses, cancelled, secondary and mouse pointers leave focus alone", () => {
    document.body.innerHTML = `<textarea id="field"></textarea><main>Transcript</main>`;
    const field = focus("#field");
    tap("main", { moveY: 50 });
    tap("main", { heldMs: 600 });
    tap("main", { cancel: true });
    tap("main", { isPrimary: false });
    tap("main", { pointerType: "mouse" });
    tap("main", { pointerType: "pen" });
    expect(document.activeElement).toBe(field);
  });

  test("a pointerup from another pointer does not finish the tap", () => {
    document.body.innerHTML = `<textarea id="field"></textarea><main>Transcript</main>`;
    const field = focus("#field");
    const main = document.querySelector("main")!;
    main.dispatchEvent(pointer("pointerdown", { pointerId: 1 }, 0, 1000));
    main.dispatchEvent(pointer("pointerup", { pointerId: 2 }, 0, 1050));
    expect(document.activeElement).toBe(field);
  });

  test("nothing happens when no text field has focus", () => {
    document.body.innerHTML = `<button id="b">B</button><main>Transcript</main>`;
    const button = focus("#b");
    tap("main");
    expect(document.activeElement).toBe(button);
  });

  test("an xterm surface beside its hidden helper textarea keeps the keyboard", () => {
    document.body.innerHTML = `
      <div data-keyboard-owner="" id="wrapper">
        <div class="terminal xterm">
          <div class="xterm-screen"><canvas></canvas></div>
          <div class="xterm-helpers"><textarea class="xterm-helper-textarea"></textarea></div>
        </div>
      </div>
      <main>Transcript</main>`;
    const helper = focus(".xterm-helper-textarea");
    tap(".xterm-screen canvas");
    expect(document.activeElement).toBe(helper);
    // The wrapper's padding, outside xterm's own element, is still the terminal.
    tap("#wrapper");
    expect(document.activeElement).toBe(helper);
    tap("main");
    expect(document.activeElement).not.toBe(helper);
  });

  test("an xterm without a marked wrapper still owns its surface", () => {
    document.body.innerHTML = `
      <div class="terminal xterm">
        <div class="xterm-screen"><span>output</span></div>
        <textarea class="xterm-helper-textarea"></textarea>
      </div>
      <main>Transcript</main>`;
    const helper = focus(".xterm-helper-textarea");
    tap(".xterm-screen span");
    expect(document.activeElement).toBe(helper);
    tap("main");
    expect(document.activeElement).not.toBe(helper);
  });

  test("a Monaco editor line beside its input area keeps the keyboard", () => {
    document.body.innerHTML = `
      <div class="monaco-editor">
        <textarea class="inputarea"></textarea>
        <div class="view-lines"><div class="view-line"><span>const a = 1;</span></div></div>
      </div>
      <main>Transcript</main>`;
    const input = focus(".inputarea");
    tap(".view-line span");
    expect(document.activeElement).toBe(input);
    tap("main");
    expect(document.activeElement).not.toBe(input);
  });
});
