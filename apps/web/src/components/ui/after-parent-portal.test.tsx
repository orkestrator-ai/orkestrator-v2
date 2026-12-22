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

afterEach(cleanup);

function follows(before: Element, after: Element): boolean {
  return Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);
}

describe("overlays that open together with the dialog around them", () => {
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
