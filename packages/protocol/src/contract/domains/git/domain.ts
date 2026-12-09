/**
 * The `git` contract domain (docs/architecture/version-compatibility.md).
 * Version 2 since `refresh_environment_diff_stats`, which only tests called,
 * was removed on 2026-11-13 (docs/architecture/version-compatibility.md,
 * Retired); version 1 peers are still accepted (`min: 1`). The next change an
 * older peer cannot handle silently bumps it again; its commands (Phase 7)
 * and events (`./events.ts`) share it.
 *
 * Browser-safe.
 */
import { defineDomain } from "../../domain.js";

export const gitDomain = defineDomain({ name: "git", version: 2, min: 1 });
