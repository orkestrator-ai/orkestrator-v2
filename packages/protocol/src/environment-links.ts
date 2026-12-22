/**
 * The address an agent's reply uses to reference an environment:
 *
 *   orkestrator-environment://<nodeId>/<environmentId>[/<tabId>]
 *
 * It is written as an ordinary Markdown link, `[name](address)`. The address
 * names the machine, the environment and optionally one of its tabs by ID; a
 * name is only ever the visible text. It carries nothing else: no query, no
 * fragment, no action. Transcript text is untrusted, so the parser accepts
 * exactly this shape and refuses everything else, and the window still checks
 * the target against what it knows before it opens anything.
 *
 * The coordinator tools return the finished address (`environmentLink`), so an
 * agent copies it and never builds one. See
 * `docs/architecture/environment-links.md`.
 */

import { isBackendId, type BackendId } from "./federation.js";

export const ENVIRONMENT_LINK_SCHEME = "orkestrator-environment";

/** The field a tool result carries a ready-made address in. */
export const ENVIRONMENT_LINK_FIELD = "environmentLink";

const PREFIX = `${ENVIRONMENT_LINK_SCHEME}://`;
const MAX_LINK_LENGTH = 1024;
const MAX_TAB_ID_LENGTH = 256;
/** No colon: a coordinator's runtime ID (`coordinator:<id>:<tab>`) is not an environment. */
const ENVIRONMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** What a segment may contain before decoding; anything else must be escaped. */
const RAW_SEGMENT_PATTERN = /^[A-Za-z0-9._~:%-]+$/;
/** Control, line-separator and text-direction characters never name a tab. */
const UNSAFE_TAB_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export interface EnvironmentLinkTarget {
  nodeId: BackendId;
  environmentId: string;
  tabId?: string;
}

function isTabId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_TAB_ID_LENGTH && !UNSAFE_TAB_CHARACTER.test(value);
}

/** `encodeURIComponent`, plus the characters it keeps that Markdown gives a meaning. */
function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function decodeSegment(value: string): string | null {
  if (!RAW_SEGMENT_PATTERN.test(value)) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** The address of one environment, or null when an ID could not be parsed back. */
export function formatEnvironmentLink(target: {
  nodeId: string;
  environmentId: string;
  tabId?: string;
}): string | null {
  const { nodeId, environmentId, tabId } = target;
  if (!isBackendId(nodeId) || !ENVIRONMENT_ID_PATTERN.test(environmentId)) return null;
  // An unpaired surrogate is refused here; `encodeURIComponent` would throw on it.
  if (tabId !== undefined && !isTabId(tabId)) return null;
  const segments = tabId === undefined ? [nodeId, environmentId] : [nodeId, environmentId, tabId];
  const link = PREFIX + segments.map(encodeSegment).join("/");
  return link.length <= MAX_LINK_LENGTH ? link : null;
}

/** Whether an address claims this scheme, valid or not, in any letter case. */
export function hasEnvironmentLinkScheme(href: string): boolean {
  return (
    href.slice(0, ENVIRONMENT_LINK_SCHEME.length + 1).toLowerCase() ===
    `${ENVIRONMENT_LINK_SCHEME}:`
  );
}

/** The target an address names, or null for anything but the exact shape above. */
export function parseEnvironmentLink(href: string): EnvironmentLinkTarget | null {
  if (href.length > MAX_LINK_LENGTH || !href.startsWith(PREFIX)) return null;
  const segments = href.slice(PREFIX.length).split("/");
  if (segments.length !== 2 && segments.length !== 3) return null;
  const [nodeId, environmentId, tabId] = segments.map(decodeSegment);
  if (!isBackendId(nodeId) || !environmentId || !ENVIRONMENT_ID_PATTERN.test(environmentId))
    return null;
  if (segments.length === 2) return { nodeId, environmentId };
  return tabId && isTabId(tabId) ? { nodeId, environmentId, tabId } : null;
}
