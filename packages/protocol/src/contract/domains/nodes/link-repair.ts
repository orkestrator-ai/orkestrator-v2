/**
 * Repairing the link of a connected node that is bound to another link proof
 * than this command node's, so it refuses its logs
 * (`NodeConnectionView.linkRefused`, `repair_node_link`). A node from before
 * `AttachControllerResult.linkAccepted` is only known to refuse once a read
 * was refused. Apart from `command-nodes.ts`, which every window loads at start.
 */

/**
 * What repairing a node's link ends there, and the user has to agree to:
 *
 * - `remote-access-key`: the key its user trusted for this command node's shells;
 * - `ticket-changes`: ticket changes made there that this node could not collect;
 * - `work-in-transit`: messages agents send and ticket changes made there in the
 *   moment between detaching and attaching again.
 *
 * The last two are only for a node without the `node-link-release` capability:
 * any other one stays attached while its link proof is replaced.
 */
export type NodeLinkRepairLoss = "remote-access-key" | "ticket-changes" | "work-in-transit";

/** `repair_node_link`. Nothing changed on the node unless the outcome is `repaired`. */
export interface NodeLinkRepairResult {
  /** `confirm`: ask the user about `ends`, then call again with them as `accepted`. */
  outcome: "repaired" | "not-needed" | "confirm";
  ends: NodeLinkRepairLoss[];
}
