import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./context-menu";
import { OverlayPortalLayer } from "./overlay-portal-layer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";

afterEach(cleanup);

test.each(["context", "dropdown"] as const)(
  "%s menu uses the failure foreground for destructive items",
  (kind) => {
    render(
      kind === "context" ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button>Actions</button>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem variant="destructive">Delete</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      ) : (
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    );
    if (kind === "context") fireEvent.contextMenu(screen.getByRole("button", { name: "Actions" }));

    const item = screen.getByRole("menuitem", { name: "Delete" });
    expect(item.getAttribute("data-variant")).toBe("destructive");
    expect(Array.from(item.classList)).toContain("data-[variant=destructive]:text-failure");
  },
);

/**
 * Radix opens a submenu from its trigger rather than from a `defaultOpen` on
 * `DropdownMenuSub`, so drive it the way a keyboard user would and return the
 * rendered sub-content.
 */
function openSubmenu(triggerName = "More"): HTMLElement {
  fireEvent.keyDown(screen.getByRole("menuitem", { name: triggerName }), { key: "ArrowRight" });
  const submenu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-sub-content"]');
  expect(submenu).toBeTruthy();
  return submenu!;
}

test.each([
  ["modal", true, false],
  ["non-modal", false, true],
] as const)("a touch that closes a %s menu", async (_kind, modal, mayMoveFocus) => {
  let outside = 0;
  render(
    <DropdownMenu defaultOpen modal={modal}>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent onPointerDownOutside={() => (outside += 1)}>
        <DropdownMenuItem>One</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  // Radix starts listening for outside presses in a task after the menu opens.
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

  fireEvent(
    document.body,
    new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }),
  );
  expect(outside).toBe(1);
  expect(screen.queryByRole("menu") === null).toBe(true);
  // A modal menu returns focus to its trigger; a non-modal one leaves it to the touch.
  expect(fireEvent.mouseDown(document.body)).toBe(mayMoveFocus);
});

describe("DropdownMenu primitives", () => {
  test("portals at the default overlay layer outside a raised surface", () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>One</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(document.querySelector('[data-slot="dropdown-menu-content"]')?.className).toContain(
      "z-50",
    );
  });

  test("inherits a raised overlay portal layer from an ancestor", () => {
    render(
      <OverlayPortalLayer className="z-[70]">
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>One</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </OverlayPortalLayer>,
    );

    const menu = document.querySelector('[data-slot="dropdown-menu-content"]');
    expect(menu?.className).toContain("z-[70]");
    expect(menu?.className).not.toContain("z-50");
  });

  test("keeps a caller className while still honoring the raised layer", () => {
    render(
      <OverlayPortalLayer className="z-[70]">
        <DropdownMenu>
          <DropdownMenuTrigger aria-label="Models">Open</DropdownMenuTrigger>
          <DropdownMenuContent className="custom-menu">
            <DropdownMenuItem>Haiku</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </OverlayPortalLayer>,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: "Models" }));
    const menu = screen
      .getByRole("menuitem", { name: "Haiku" })
      .closest('[data-slot="dropdown-menu-content"]');
    expect(menu?.className).toContain("custom-menu");
    expect(menu?.className).toContain("z-[70]");
  });

  test("keeps a submenu at the default overlay layer outside a raised surface", () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Nested</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(openSubmenu().className).toContain("z-50");
  });

  test("raises a submenu onto the same layer as its parent menu", () => {
    render(
      <OverlayPortalLayer className="z-[70]">
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem>Nested</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      </OverlayPortalLayer>,
    );

    const submenu = openSubmenu();
    expect(submenu.className).toContain("z-[70]");
    expect(submenu.className).not.toContain("z-50");
  });
});
