/**
 * The toolbar and an environment's tabs and panes, in one on-demand chunk. A
 * phone's first screen is the projects drawer over an empty workspace, so it
 * downloads neither (`LazyWorkspaceShell.ts`). They are one module for the
 * reason `shell-features.ts` gives.
 */
export { ActionBar } from "./ActionBar.view";
export { TerminalContainer } from "@/components/terminal/TerminalContainer.view";
