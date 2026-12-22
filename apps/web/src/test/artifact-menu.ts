import { act, fireEvent, screen } from "@testing-library/react";

/**
 * The menu of a frameless artifact (`ArtifactActionsMenu`), as a reader uses it.
 * Views are radio items, Diagnostics a checkbox item and the rest plain items.
 */
export async function openArtifactMenu(): Promise<HTMLElement> {
  const trigger = await screen.findByRole("button", { name: "More artifact actions" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  return screen.findByRole("menu");
}

export async function chooseArtifactView(name: string): Promise<void> {
  await openArtifactMenu();
  await choose(screen.getByRole("menuitemradio", { name }));
}

export async function chooseArtifactAction(name: string | RegExp): Promise<void> {
  await openArtifactMenu();
  await choose(screen.getByRole("menuitem", { name }));
}

export async function toggleArtifactDiagnostics(): Promise<void> {
  await openArtifactMenu();
  await choose(screen.getByRole("menuitemcheckbox", { name: "Diagnostics" }));
}

async function choose(item: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(item);
  });
}
