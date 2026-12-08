import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { startRendererLogVocabulary } from "../../apps/web/src/lib/logger";

export function renderFixtureRoot(fixture: ReactNode): void {
  createRoot(document.getElementById("root")!).render(fixture);
  // Fixture pages bypass renderer-entry.tsx. Release queued logs once the
  // render is scheduled, including the disconnect warning watched by case 1310.
  startRendererLogVocabulary();
}
