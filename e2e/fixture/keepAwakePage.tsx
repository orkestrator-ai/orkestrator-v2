/**
 * The page of `keep-awake-electron.spec.ts`: the app's own title bar switch
 * over the shipped preload API, without the rest of the renderer.
 */
import { KeepAwakeButton } from "../../apps/web/src/components/layout/KeepAwakeButton";
import { renderFixtureRoot } from "./render-fixture-root";

renderFixtureRoot(<KeepAwakeButton />);
