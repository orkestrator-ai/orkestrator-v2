/**
 * Where an OpenCode browser sign-in can be finished.
 *
 * OpenCode describes a method by its label alone, so this reads the labels the
 * pinned OpenCode shows. Some methods end on a loopback address
 * (`127.0.0.1`), which only a browser on OpenCode's own machine can reach; a
 * device-code method finishes in any browser. A plugin's method is `unknown`.
 */
export type OpenCodeSignInReach = "anywhere" | "opencode-machine" | "unknown";

const LOOPBACK_METHOD_LABELS =
  /\bbrowser \(legacy\)|\(browser\)|^sign in with chatgpt$|\(external browser\)|^login with digitalocean$/i;

export function openCodeSignInReach(label: string): OpenCodeSignInReach {
  if (/headless|device|\bcode\b/i.test(label)) return "anywhere";
  return LOOPBACK_METHOD_LABELS.test(label.trim()) ? "opencode-machine" : "unknown";
}
