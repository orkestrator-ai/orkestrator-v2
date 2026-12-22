import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { UsageLimitResumeSetting } from "./UsageLimitResumeSetting";

afterEach(cleanup);

const NAME = "Resume work when a usage limit resets";

test("off says the button decides, and the switch reports a change", () => {
  const onCheckedChange = mock((_checked: boolean) => {});
  render(<UsageLimitResumeSetting checked={false} onCheckedChange={onCheckedChange} />);
  const toggle = screen.getByRole("switch", { name: NAME });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText(/nothing continues until you press it/)).toBeTruthy();
  fireEvent.click(toggle);
  expect(onCheckedChange).toHaveBeenCalledWith(true);
});

test("on says it continues by itself and can be cancelled", () => {
  render(<UsageLimitResumeSetting checked onCheckedChange={() => {}} />);
  expect(screen.getByRole("switch", { name: NAME }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText(/continues by itself once the limit resets/)).toBeTruthy();
});
