/**
 * The `web-annotations` contract domain (docs/architecture/version-compatibility.md).
 * Version 1 until a change an older peer cannot handle silently; its
 * commands (Phase 7) and events (`./events.ts`) share it.
 *
 * Browser-safe.
 */
import { defineDomain } from "../../domain.js";

export const webAnnotationsDomain = defineDomain({ name: "web-annotations", version: 1 });
