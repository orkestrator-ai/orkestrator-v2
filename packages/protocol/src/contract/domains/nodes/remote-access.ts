import * as S from "effect/Schema";
import { defineCommand } from "../../command.js";
import { nodesDomain } from "./domain.js";

const mode = S.Literals(["off", "ask", "always"]);
const text = S.optionalKey(S.String);
const identity = {
  sourceId: S.String,
  targetId: S.String,
  agent: S.String,
};
const session = S.Struct({
  ...identity,
  id: S.String,
  source: S.String,
  target: S.String,
  scope: S.String,
  // `closing`: access has ended, but the process is not confirmed stopped.
  state: S.Literals(["pending", "open", "closing"]),
  purpose: text,
  startedAt: S.Number,
  expiresAt: S.Number,
});
/** SHA-256 (hex) of a command node's public shell key. */
const fingerprint = S.String;
const snapshot = S.Struct({
  nodeId: S.String,
  mode,
  revision: S.Int,
  disabled: S.Array(S.String),
  machines: S.Array(
    S.Struct({
      id: S.String,
      name: S.String,
      // On a destination: the key this controller offers. `changed`: another
      // key is trusted for it. Absent until the controller offers one.
      key: S.optionalKey(
        S.Struct({ fingerprint, state: S.Literals(["new", "trusted", "changed"]) }),
      ),
    }),
  ),
  sessions: S.Array(session),
  /** On a command node: its own key, to compare with what a destination shows. */
  fingerprint: S.optionalKey(fingerprint),
  /**
   * What this caller may do here. `desktop`: only this machine's own desktop
   * window can decide. `unconfirmed`: the destination does not trust the
   * command node's key. `blocked`: the destination blocks the command node.
   */
  changes: S.Literals(["allowed", "desktop", "unconfirmed", "blocked"]),
  /** Whether this caller may take a machine off the blocked list. */
  unblock: S.Boolean,
  /** The audit store could not be written, so every session was ended. */
  auditFailed: S.Boolean,
});
export type RemoteAccessView = typeof snapshot.Type;
export type RemoteShellView = typeof session.Type;
export type RemoteShellMode = typeof mode.Type;

export const getRemoteAccessCommand = defineCommand({
  domain: nodesDomain,
  name: "get_remote_access",
  since: 1,
  access: "admin",
  read: true,
  args: S.Struct({ pendingOnly: S.optionalKey(S.Boolean) }),
  result: snapshot,
  critical: [],
});
export const manageRemoteAccessCommand = defineCommand({
  domain: nodesDomain,
  name: "manage_remote_access",
  since: 1,
  access: "admin",
  read: false,
  args: S.Struct({
    nodeId: S.String,
    action: S.Literals(["policy", "approve", "deny", "terminate"]),
    revision: S.optionalKey(S.Int),
    mode: S.optionalKey(mode),
    disabled: S.optionalKey(S.Array(S.String)),
    // The exact controller keys the user reviewed and now trusts.
    controllers: S.optionalKey(S.Array(S.Struct({ id: S.String, fingerprint }))),
    id: text,
  }),
  result: S.Struct({ ok: S.Boolean }),
  critical: [],
});
export type RemoteAccessChange = typeof manageRemoteAccessCommand.args.Type;

// Single-invoke only. The link proof is gateway metadata, never an argument.
export const remoteShellExchangeCommand = defineCommand({
  domain: nodesDomain,
  name: "remote_shell_exchange",
  since: 1,
  access: "internal",
  read: false,
  args: S.Struct({
    ...identity,
    action: S.Literals([
      "request",
      "approve",
      "deny",
      "heartbeat",
      "read",
      "write",
      "interrupt",
      "close",
    ]),
    id: text,
    ask: S.optionalKey(S.Boolean),
    containerEnvironmentId: text,
    input: text,
  }),
  result: S.Struct({
    // `exited`: only unread output is left. `closing`: the stop is unconfirmed.
    state: S.Literals([
      "pending",
      "open",
      "exited",
      "closing",
      "closed",
      "off",
      "disabled",
      "refused",
    ]),
    id: text,
    scope: text,
    output: text,
    reason: text,
    exitCode: S.optionalKey(S.Int),
  }),
  critical: [],
});
export type ShellExchange = typeof remoteShellExchangeCommand.args.Type;
export type ShellReply = typeof remoteShellExchangeCommand.result.Type;
