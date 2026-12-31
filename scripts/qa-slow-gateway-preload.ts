/**
 * Preload for `qa-node-diagnostics.ts`: the gateway starts 1.5 seconds late,
 * as it does on a machine with much to recover at startup. The node links
 * open before the gateway, so they attach while its token is not known yet.
 */
import { OrkestratorGateway } from "../apps/backend/src/gateway.js";

const start = OrkestratorGateway.prototype.start;
OrkestratorGateway.prototype.start = async function (this: OrkestratorGateway) {
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  return start.call(this);
};
