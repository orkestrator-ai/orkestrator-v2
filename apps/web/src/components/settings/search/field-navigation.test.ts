import { afterEach, expect, test } from "bun:test";
import type { SettingDescriptor } from "@/lib/settings-catalog/types";
import { waitForSettingField } from "./field-navigation";

const descriptor = {
  id: "sounds.agent-stopped",
  section: "sounds",
  label: "Agent stopped sound",
  description: "",
  appliesWhen: "immediately",
  locate: { ariaLabel: "Agent stopped sound" },
} as SettingDescriptor;

afterEach(() => {
  document.body.innerHTML = "";
});

function waitResult(root: HTMLElement, options: Parameters<typeof waitForSettingField>[3]) {
  const result = Promise.withResolvers<HTMLElement | null>();
  const stop = waitForSettingField(
    () => root,
    descriptor,
    (field) => result.resolve(field?.focus ?? null),
    options,
  );
  return { result: result.promise, stop };
}

test("a field whose section never renders is reported missing after the attempts", async () => {
  const root = document.createElement("div");
  document.body.append(root);
  const { result } = waitResult(root, { attempts: 3, intervalMs: 1 });
  expect(await result).toBeNull();
});

test("while a lazy section's skeleton is shown, polls do not count against the attempts", async () => {
  // Network-bytes ticket 2021: a section's code may take longer to arrive than
  // the field budget, so the skeleton holds the search's place.
  const root = document.createElement("div");
  root.innerHTML = '<div data-settings-section-loading role="status"></div>';
  document.body.append(root);
  const { result } = waitResult(root, { attempts: 3, intervalMs: 1, loadingAttempts: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  root.innerHTML = '<label>Sound <select aria-label="Agent stopped sound"></select></label>';
  expect((await result)?.getAttribute("aria-label")).toBe("Agent stopped sound");
});

test("a skeleton that never resolves still ends the wait", async () => {
  const root = document.createElement("div");
  root.innerHTML = '<div data-settings-section-loading role="status"></div>';
  document.body.append(root);
  const { result } = waitResult(root, { attempts: 3, intervalMs: 1, loadingAttempts: 5 });
  expect(await result).toBeNull();
});
