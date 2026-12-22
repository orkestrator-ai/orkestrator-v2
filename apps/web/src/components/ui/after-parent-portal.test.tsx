import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "./alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "./dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./context-menu";
import { Select, SelectContent, SelectItem, SelectTrigger } from "./select";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "./sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

afterEach(cleanup);

function follows(before: Element, after: Element): boolean {
  return Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);
}

describe("overlays that open together with the dialog around them", () => {
  for (const [label, overlay] of [
    [
      "sheet",
      <Sheet key="Sheet" open>
        <SheetContent>
          <SheetTitle>Nested sheet</SheetTitle>
          <SheetDescription>Details</SheetDescription>
        </SheetContent>
      </Sheet>,
    ],
    [
      "context menu",
      <ContextMenu key="ContextMenu" open>
        <ContextMenuTrigger>Trigger</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem>Nested context menu</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    ],
    [
      "select",
      <Select key="Select" open>
        <SelectTrigger>Trigger</SelectTrigger>
        <SelectContent position="popper">
          <SelectItem value="a">Nested select</SelectItem>
        </SelectContent>
      </Select>,
    ],
    [
      "tooltip",
      <Tooltip key="Tooltip" open>
        <TooltipTrigger>Trigger</TooltipTrigger>
        <TooltipContent>Nested tooltip</TooltipContent>
      </Tooltip>,
    ],
  ] as const) {
    test(`a ${label} is placed after its dialog`, async () => {
      render(
        <Dialog open>
          <DialogContent>
            <DialogTitle>Outer</DialogTitle>
            <DialogDescription>Outer dialog.</DialogDescription>
            {overlay}
          </DialogContent>
        </Dialog>,
      );
      const outer = await screen.findByText("Outer");
      // A tooltip also renders a visually hidden accessible copy.
      const [inner] = await screen.findAllByText(`Nested ${label}`);
      expect(follows(outer, inner!)).toBe(true);
      expect(outer.closest('[role="dialog"]')?.contains(inner!)).toBe(false);
    });
  }

  test("a confirmation is placed after its dialog", async () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Outer</DialogTitle>
          <DialogDescription>Outer dialog.</DialogDescription>
          <AlertDialog open>
            <AlertDialogContent>
              <AlertDialogTitle>Inner</AlertDialogTitle>
              <AlertDialogDescription>Inner dialog.</AlertDialogDescription>
            </AlertDialogContent>
          </AlertDialog>
        </DialogContent>
      </Dialog>,
    );

    expect(follows(await screen.findByText("Outer"), await screen.findByText("Inner"))).toBe(true);
  });

  test("a menu is placed after its dialog", async () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Outer</DialogTitle>
          <DialogDescription>Outer dialog.</DialogDescription>
          <DropdownMenu open>
            <DropdownMenuContent>
              <DropdownMenuItem>Inner item</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </DialogContent>
      </Dialog>,
    );

    expect(follows(await screen.findByText("Outer"), await screen.findByText("Inner item"))).toBe(
      true,
    );
  });
});
