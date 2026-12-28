import { expect, test, type Locator, type Page } from "@playwright/test";

/** `control` lies fully inside the viewport, and nothing in `dialog` scrolls sideways. */
async function expectReachable(page: Page, dialog: Locator, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
}

/** Moves focus to `control` with Tab alone, so one left out of the tab order fails. */
async function tabTo(page: Page, control: Locator) {
  await expect(control).toBeEnabled();
  // More presses than the dialog has controls: focus wraps round inside it.
  for (let presses = 0; presses < 25; presses += 1) {
    await page.keyboard.press("Tab");
    if (await control.evaluate((node) => node === document.activeElement)) break;
  }
  await expect(control).toBeFocused();
}

const copyDialog = (page: Page) => page.getByTestId("project-copy-dialog");
const folderBrowser = (page: Page) =>
  page.getByRole("dialog", { name: /^Choose a folder on Attic/ });

// The configured Chromium projects run this at 390px and 1024px viewport widths.
test("the keyboard alone browses, creates a folder and returns to the copy dialog", async ({
  page,
}) => {
  await page.goto("/project-copy");
  const dialog = copyDialog(page);
  const location = dialog.getByLabel("Location on Attic");
  await expect(location).toHaveValue("/srv/projects/meadow");
  const browse = dialog.getByRole("button", { name: "Browse folders on Attic" });
  await expectReachable(page, dialog, location);
  await expectReachable(page, dialog, browse);

  await location.focus();
  await page.keyboard.press("Tab");
  await expect(browse).toBeFocused();
  await page.keyboard.press("Enter");
  const picker = folderBrowser(page);
  await expect(picker.getByLabel("Path")).toHaveValue("/srv/projects");
  await expect(picker).toContainText("“meadow”");
  await expect(picker).toContainText("Browsing files on Attic.");
  for (const name of ["Parent folder", "New folder", "orchard", "Cancel", "Select this folder"]) {
    await expectReachable(page, picker, picker.getByRole("button", { name, exact: true }));
  }

  // Escape cancels only the folder browser.
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();
  await expect(browse).toBeFocused();
  await expect(location).toHaveValue("/srv/projects/meadow");

  await page.keyboard.press("Enter");
  await expect(picker.getByLabel("Path")).toHaveValue("/srv/projects");
  await tabTo(page, picker.getByRole("button", { name: "New folder" }));
  await page.keyboard.press("Enter");
  await expect(picker.getByLabel("New folder name")).toBeFocused();
  await page.keyboard.type("clients");
  await page.keyboard.press("Enter");
  await expect(picker.getByLabel("Path")).toHaveValue("/srv/projects/clients");
  await tabTo(page, picker.getByRole("button", { name: "Select this folder" }));
  await page.keyboard.press("Enter");
  await expect(picker).toBeHidden();
  await expect(location).toHaveValue("/srv/projects/clients/meadow");
  await expect(browse).toBeFocused();
});

test("a machine that cannot be browsed says why, and one with the project offers no browsing", async ({
  page,
}) => {
  await page.goto("/project-copy");
  const dialog = copyDialog(page);
  await dialog.getByRole("radio", { name: "Studio" }).check();
  await dialog.getByRole("button", { name: "Browse folders on Studio" }).click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toHaveText(
    "Could not browse Studio: Studio is not connected. You can still type the location.",
  );
  await expectReachable(page, dialog, alert);
  await dialog.getByLabel("Location on Studio").fill("/home/sample/meadow");
  await expect(alert).toBeHidden();
  await expect(dialog.getByRole("button", { name: "Copy", exact: true })).toBeEnabled();

  await dialog.getByRole("radio", { name: "Shed" }).check();
  await expect(dialog.getByLabel("Location on Shed")).toBeDisabled();
  await expect(dialog.getByRole("button", { name: /^Browse folders/ })).toHaveCount(0);
});
