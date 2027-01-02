import { expect, test, type Page } from "@playwright/test";

/** Two approvals can wait at once, and a failed chunk can cover one (`NodeActionRequestsFixture`). */
const open = async (page: Page, scenario: string, query: string) => {
  await page.addInitScript(
    (name) => sessionStorage.setItem("node-action-fixture-scenario", name),
    scenario,
  );
  await page.goto(`/node-action-requests?${query}`);
};
const send = (page: Page, event: string) =>
  page.evaluate((name) => window.dispatchEvent(new Event(name)), event);
const decision = (page: Page, id: string) =>
  page.evaluate((key) => sessionStorage.getItem(`decision:${key}`), id);
// By test id and text: Radix hides the dialog underneath from the accessibility tree.
const deletionDialog = (page: Page) => page.getByTestId("deletion-requests");
const shellDialog = (page: Page) =>
  page.locator('[data-slot="alert-dialog-content"]', { hasText: "Allow one remote shell?" });
/** Which of the two dialogs is painted at the middle of the window, where both are. */
const drawnOnTop = (page: Page) =>
  page.evaluate(() => {
    // Painting order only: the dialog that takes no pointer input counts too.
    const style = document.createElement("style");
    style.textContent = "* { pointer-events: auto !important; }";
    document.head.append(style);
    const hit = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    style.remove();
    const dialog = hit?.closest('[data-slot="alert-dialog-content"]');
    return dialog?.getAttribute("data-testid") ?? (dialog ? "remote-shell" : null);
  });
const capture = async (page: Page, state: string) => {
  if (process.env.ORKESTRATOR_CAPTURE_NODE_ACTION_REQUESTS === "1") {
    await page.screenshot({
      path: `output/visual-previews/approval-stacking-${state}.png`,
      animations: "disabled",
    });
  }
};

/** Opens both, the deletion last, as at startup: its review loads after the shell dialog. */
const deletionLast = async (page: Page) => {
  await open(page, "none", "shell=start");
  await expect(shellDialog(page)).toBeVisible();
  await send(page, "node-action-fixture-late-request");
  await expect(deletionDialog(page)).toBeVisible();
};
const shellLast = async (page: Page) => {
  await open(page, "one", "shell=later");
  await expect(deletionDialog(page)).toBeVisible();
  await send(page, "node-action-fixture-shell-request");
  await expect(shellDialog(page)).toBeVisible();
};

test("both pending at startup: the dialog on top takes the click, then the other one does", async ({
  page,
}, info) => {
  await open(page, "one", "shell=start");
  await expect(deletionDialog(page)).toBeVisible();
  await expect(shellDialog(page)).toBeVisible();
  await capture(page, `both-${info.project.name}`);

  const deletion = async () => {
    await deletionDialog(page).getByRole("button", { name: "Cancel" }).click({ timeout: 5000 });
    await expect(deletionDialog(page)).toHaveCount(0);
    expect(await decision(page, "worker-a")).toBe("reject");
  };
  const shell = async () => {
    await shellDialog(page).getByRole("button", { name: "Approve" }).click({ timeout: 5000 });
    await expect(shellDialog(page)).toHaveCount(0);
    expect(await decision(page, "shell")).toBe("approve");
  };
  // Whichever review loaded last is on top.
  const first = await drawnOnTop(page);
  expect(first).not.toBeNull();
  for (const answer of first === "remote-shell" ? [shell, deletion] : [deletion, shell])
    await answer();
});

test("a deletion that opens over a remote shell is on top and takes the mouse", async ({
  page,
}) => {
  await deletionLast(page);
  expect(await drawnOnTop(page)).toBe("deletion-requests");
  await deletionDialog(page).getByRole("checkbox").click({ timeout: 5000 });
  await deletionDialog(page).getByRole("button", { name: "Delete 1 environment" }).click();
  await expect(deletionDialog(page)).toHaveCount(0);
  expect(await decision(page, "late")).toBe("approve");
  expect(await decision(page, "shell")).toBeNull();

  await shellDialog(page).getByRole("button", { name: "Deny" }).click();
  await expect(shellDialog(page)).toHaveCount(0);
  expect(await decision(page, "shell")).toBe("deny");
});

for (const [name, show, top, answered, waiting] of [
  ["a deletion over a remote shell", deletionLast, "deletion-requests", "late", "shell"],
  ["a remote shell over a deletion", shellLast, "remote-shell", "shell", "worker-a"],
] as const) {
  test(`Enter answers the dialog on top: ${name}`, async ({ page }) => {
    await show(page);
    expect(await drawnOnTop(page)).toBe(top);
    await page.keyboard.press("Enter");
    await expect.poll(() => decision(page, answered)).toMatch(/^(reject|deny)$/);
    expect(await decision(page, waiting)).toBeNull();
    await expect(page.getByRole("alertdialog")).toHaveCount(1);
  });
}

test("Reload application works while an approval waits behind the failure screen", async ({
  page,
}, info) => {
  await open(page, "one", "observers=failed");
  await expect(deletionDialog(page)).toBeVisible();
  const reload = page.getByText("Reload application").last();
  await expect(reload).toBeVisible();
  await capture(page, `load-failed-${info.project.name}`);
  const reloaded = page.waitForEvent("load", { timeout: 10_000 });
  await reload.click({ timeout: 5000 });
  await reloaded;
  // Nothing was decided on the way: the request is still there to answer.
  await expect(deletionDialog(page)).toBeVisible();
  expect(await decision(page, "worker-a")).toBeNull();
});
