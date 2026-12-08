import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";

import {
  TOOLTIP_DELAY_MS,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./tooltip";

describe("TooltipContent", () => {
  afterEach(() => {
    cleanup();
  });

  test("renders the shared dark surface and an outward-only arrow outline", async () => {
    render(
      <Tooltip open>
        <TooltipTrigger asChild>
          <button type="button">Settings</button>
        </TooltipTrigger>
        <TooltipContent side="bottom">Open settings</TooltipContent>
      </Tooltip>,
    );

    const content = await waitFor(() => {
      const element = document.body.querySelector<HTMLElement>('[data-slot="tooltip-content"]');
      expect(element).toBeTruthy();
      return element as HTMLElement;
    });
    const arrow = content.querySelector<SVGElement>('[data-slot="tooltip-arrow"]');

    expect(content.classList.contains("border")).toBe(true);
    expect(content.classList.contains("border-zinc-700/70")).toBe(true);
    expect(content.classList.contains("bg-zinc-900/95")).toBe(true);
    expect(content.classList.contains("text-popover-foreground")).toBe(true);
    expect(arrow).toBeTruthy();
    expect(arrow?.classList.contains("border-r")).toBe(true);
    expect(arrow?.classList.contains("border-b")).toBe(true);
    expect(arrow?.classList.contains("border-l")).toBe(false);
    expect(arrow?.classList.contains("border-t")).toBe(false);
    expect(arrow?.classList.contains("border-zinc-700/70")).toBe(true);
  });
});

describe("TooltipProvider", () => {
  afterEach(() => {
    cleanup();
  });

  test("waits 300 ms for the first hover and skips the delay between neighbours", () => {
    render(
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger>First</TooltipTrigger>
          <TooltipContent>First tip</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger>Second</TooltipTrigger>
          <TooltipContent>Second tip</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });
    const clock = installControlledTimeout(300, { label: "tooltip hover or skip delay" });
    try {
      fireEvent.pointerMove(first, { pointerType: "mouse" });
      expect(first.getAttribute("data-state")).toBe("closed");
      expect(clock.pendingCount()).toBe(1);

      act(() => {
        expect(clock.advance()).toBe(1);
      });
      expect(first.getAttribute("data-state")).toBe("delayed-open");
      expect(screen.getByRole("tooltip").textContent).toBe("First tip");

      fireEvent.pointerLeave(first, { pointerType: "mouse" });
      // Move outside the first tooltip's hover area before entering its neighbour.
      fireEvent.pointerMove(document.body, { pointerType: "mouse", clientX: 100, clientY: 100 });
      fireEvent.pointerMove(second, { pointerType: "mouse" });
      expect(second.getAttribute("data-state")).toBe("instant-open");
      expect(screen.getByRole("tooltip").textContent).toBe("Second tip");
    } finally {
      cleanup();
      expect(clock.restore()).toBe(0);
    }
  });

  test("tooltips below a provider share it instead of wrapping their own", async () => {
    // A tooltip that made its own provider would wait its own 300 ms; one that
    // joins the shared provider opens on that provider's (here immediate) delay.
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">First</button>
          </TooltipTrigger>
          <TooltipContent>First tip</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Second</button>
          </TooltipTrigger>
          <TooltipContent>Second tip</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    fireEvent.pointerMove(screen.getByRole("button", { name: "Second" }), {
      pointerType: "mouse",
    });
    await waitFor(
      () =>
        expect(document.body.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain(
          "Second tip",
        ),
      { timeout: TOOLTIP_DELAY_MS / 3 },
    );
  });
});
