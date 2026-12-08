import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { StartupStatusContext } from "@/contexts/StartupStatusContext";
import { TitleBarStartupStatus } from "./TitleBarStartupStatus";

describe("TitleBarStartupStatus (UI-performance item 2002)", () => {
  afterEach(() => cleanup());

  test("renders nothing when no startup check is running", () => {
    render(
      <StartupStatusContext.Provider value={null}>
        <TitleBarStartupStatus />
      </StartupStatusContext.Provider>,
    );
    expect(screen.queryByTestId("title-bar-startup-status") === null).toBe(true);
  });

  test("names the check in progress as a polite live status", () => {
    render(
      <StartupStatusContext.Provider value="Checking Docker…">
        <TitleBarStartupStatus />
      </StartupStatusContext.Provider>,
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Checking Docker…");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("title")).toBe("Checking Docker…");
  });
});
