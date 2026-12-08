/**
 * The Coordinator panel remembers each project's last snapshot in the node's
 * `coordinatorSnapshotStore` (plan item 2003). Suites that render it in the
 * app's command scope share that store, so each test starts from nothing.
 * Test-only.
 */

import { coordinatorSnapshotStore } from "@/stores/coordinatorSnapshotStore";
import { appCommandStore } from "./app-command-store";

export function forgetRememberedCoordinators(): void {
  appCommandStore(coordinatorSnapshotStore).setState({ remembered: new Map() });
}
