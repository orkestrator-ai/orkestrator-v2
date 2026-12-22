/** An alert as its machine reports it. */
export interface ListedAlert {
  /** The owner's id; the page lists its own machine's without one, as the app does. */
  machine: string;
  environmentId: string;
  kind: "question" | "error" | "finished";
  /** The owner's id or time for this occurrence. */
  occurrence: string;
}

/** What `e2e/fixture/attentionBadgePage.ts` offers `attention-badge-electron.spec.ts`. */
export interface BadgePage {
  /** Starts reporting, for a window on this machine. */
  start(self: string): void;
  list(alerts: ListedAlert[]): void;
  open(environmentId: string): void;
  dismiss(environmentId: string): void;
  needsYou(): number;
  /** A hidden test window never has the user's focus, so the page is told whether it does. */
  focus(focused: boolean): void;
  /** Shows another machine's project home, on its Home or its coordinator page. */
  showRemoteHome(machine: string, tab: "home" | "coordinator"): void;
  claim(attentionId: string, machine: string, environmentId: string): Promise<boolean>;
}

declare global {
  interface Window {
    badgePage: BadgePage;
  }
}
