/**
 * The `agent-servers` contract domain
 * (docs/architecture/version-compatibility.md). Version 3 adds the Persistent
 * Codex effort to the cached catalogue. Version 2 removed commands
 * nothing called on 2026-11-10
 * (docs/architecture/version-compatibility.md, Retired); version 1 peers are
 * still accepted (`min: 1`). The next change an older peer cannot handle
 * silently bumps it again; its commands (Phase 7) and events (`./events.ts`)
 * share it.
 *
 * Browser-safe.
 */
import { defineDomain } from "../../domain.js";

export const agentServersDomain = defineDomain({ name: "agent-servers", version: 3, min: 1 });
