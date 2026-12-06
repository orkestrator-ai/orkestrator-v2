// The root `bunfig.toml` preload. The DOM set (every root test file not in
// scripts/root-node-test-files.ts) gets Happy DOM and the renderer mocks, exactly as
// before: tests/register-dom.ts, then tests/setup.ts. The node set runs with
// ORKESTRATOR_TEST_NODE_ONLY=1 and gets the node-only preload instead, plus a
// guard that names the fix when a node-set file touches the DOM.
//
// `require` keeps both branches synchronous, which Bun needs for reliable
// `mock.module` registration in tests/setup.ts (flake 0054), and keeps Happy
// DOM and the renderer modules out of the node set's workers entirely.
import { installNodeOnlyDomGuard, NODE_ONLY_TEST_ENV } from "./node-only";

if (process.env[NODE_ONLY_TEST_ENV] === "1") {
  installNodeOnlyDomGuard();
  require("./setup-node");
} else {
  require("./register-dom");
  require("./setup");
}
