// Archived benchmarks build only the design routes. Keep the entry independent
// of the browser fixture registry so it also works on older revisions.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  CommandNodeScopeProvider,
  WindowScopeProvider,
} from "../../apps/web/src/lib/node-scope/providers";
import "../../apps/web/src/index.css";
import { DesignCanvasFixture, installDesignCanvasFixture } from "./DesignCanvasFixture";
import { DesignLibraryPerfFixture } from "./DesignLibraryPerfFixture";

const canvas = window.location.pathname === "/design-canvas";
if (canvas) installDesignCanvasFixture();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <WindowScopeProvider>
      <CommandNodeScopeProvider>
        {canvas ? <DesignCanvasFixture /> : <DesignLibraryPerfFixture />}
      </CommandNodeScopeProvider>
    </WindowScopeProvider>
  </StrictMode>,
);
