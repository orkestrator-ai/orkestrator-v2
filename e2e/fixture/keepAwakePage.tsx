/**
 * The page of `keep-awake-electron.spec.ts`: the app's own title bar switch
 * over the shipped preload API, without the rest of the renderer.
 */
import { createRoot } from "react-dom/client";
import { KeepAwakeButton } from "../../apps/web/src/components/layout/KeepAwakeButton";

createRoot(document.getElementById("root")!).render(<KeepAwakeButton />);
