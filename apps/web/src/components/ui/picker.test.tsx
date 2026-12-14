import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Picker, type PickerOption } from "./picker";

const options: PickerOption<"one" | "two" | "three">[] = [
  { value: "one", label: "First" },
  { value: "two", label: "Second", disabled: true },
  { value: "three", label: "Third" },
];

function openPicker(name: string) {
  fireEvent.keyDown(screen.getByRole("combobox", { name }), { key: "Enter" });
}

describe("Picker", () => {
  afterEach(cleanup);

  test("shows the current option and reports a new choice", () => {
    const change = mock((_value: string) => undefined);
    render(<Picker label="Switch" options={options} value="one" onChange={change} />);
    const trigger = screen.getByRole("combobox", { name: "Switch" });
    expect(trigger.textContent).toContain("First");
    expect(trigger.getAttribute("title")).toBe("First");

    openPicker("Switch");
    expect(screen.getByRole("option", { name: "First" }).getAttribute("data-state")).toBe(
      "checked",
    );
    fireEvent.click(screen.getByRole("option", { name: "Third" }));
    expect(change).toHaveBeenCalledWith("three");
  });

  test("a disabled option cannot be chosen", () => {
    const change = mock((_value: string) => undefined);
    render(<Picker label="Switch" options={options} value="one" onChange={change} />);
    openPicker("Switch");
    const disabled = screen.getByRole("option", { name: "Second" });
    expect(disabled.hasAttribute("data-disabled")).toBe(true);
    fireEvent.click(disabled);
    expect(change).not.toHaveBeenCalled();
  });

  test("a value that matches no option shows the placeholder, or the label without one", () => {
    const { rerender } = render(
      <Picker
        label="Switch"
        placeholder="Pick one"
        options={options}
        value={"gone" as "one"}
        onChange={() => undefined}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Switch" });
    expect(trigger.textContent).toBe("Pick one");
    expect(trigger.hasAttribute("title")).toBe(false);
    rerender(<Picker label="Switch" options={options} onChange={() => undefined} />);
    expect(trigger.textContent).toBe("Switch");
  });

  test("is disabled with no options or when asked", () => {
    const { rerender } = render(<Picker label="Switch" options={[]} onChange={() => undefined} />);
    const trigger = screen.getByRole("combobox", { name: "Switch" }) as HTMLButtonElement;
    expect(trigger.disabled).toBe(true);
    rerender(<Picker label="Switch" options={options} disabled onChange={() => undefined} />);
    expect(trigger.disabled).toBe(true);
    rerender(<Picker label="Switch" options={options} onChange={() => undefined} />);
    expect(trigger.disabled).toBe(false);
  });

  test("options use the shared focus hairline, not their own ring", () => {
    render(<Picker label="Switch" options={options} value="one" onChange={() => undefined} />);
    openPicker("Switch");
    const option = screen.getByRole("option", { name: "Third" });
    expect(option.className).toContain("focus-hairline");
    expect(option.className).not.toMatch(/focus:ring/);
  });
});
