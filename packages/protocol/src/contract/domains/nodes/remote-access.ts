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
const snapshot = S.Struct({
  nodeId: S.String,
  mode,
  revision: S.Int,
  disabled: S.Array(S.String),
  machines: S.Array(S.Struct({ id: S.String, name: S.String })),
  sessions: S.Array(session),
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
