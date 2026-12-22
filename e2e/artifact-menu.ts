import type { Locator, Page } from "@playwright/test";

/** Opens the hover menu of the first artifact in `scope`. */
export async function openArtifactMenu(page: Page, scope: Page | Locator = page): Promise<Locator> {
  await scope.getByRole("button", { name: "More artifact actions" }).first().click();
  return page.getByRole("menu");
}

export async function chooseArtifactView(
  page: Page,
  view: "Document" | "Interactive" | "Saved preview" | "Source",
  scope: Page | Locator = page,
): Promise<void> {
  const menu = await openArtifactMenu(page, scope);
  await menu.getByRole("menuitemradio", { name: view, exact: true }).click();
  await menu.waitFor({ state: "detached" });
}
