/**
 * Which OpenCode providers Settings → OpenCode → Provider sign-in lists
 * without a search, and how the rest of the page points at a row.
 */
import { openCodeModelProviderId } from "@orkestrator/protocol/native-agent";
import type {
  OpenCodeProviderAuthEntry,
  OpenCodeProviderAuthSnapshot,
} from "@orkestrator/protocol/opencode-provider-auth";

/**
 * OpenCode's own providers, listed first and in this order, signed in or not.
 * This is about signing in only: which providers' models are offered is the
 * user's `openCodeModelProviders`, whose default happens to be the same pair.
 */
export const ALWAYS_LISTED_OPENCODE_PROVIDERS: readonly string[] = ["opencode", "opencode-go"];

/**
 * The provider the default model waits for: reported by this OpenCode, not
 * signed in, and with a way to sign in.
 *
 * OpenCode's own provider serves its free models without a login, so a model
 * of it that the catalog offers needs none. Only what OpenCode itself listed
 * says so: a favourite added to the catalog does not, and while no models have
 * been read a free model cannot be told from a paid one, so nothing is claimed.
 */
export function openCodeProviderNeedingSignIn(
  snapshot: OpenCodeProviderAuthSnapshot | null,
  modelId: string | undefined,
  catalog: ReadonlyArray<{ id: string; connected?: boolean; unlisted?: boolean }>,
): OpenCodeProviderAuthEntry | undefined {
  const providerId = modelId ? openCodeModelProviderId(modelId) : "";
  if (!providerId) return undefined;
  const provider = snapshot?.providers.find((candidate) => candidate.id === providerId);
  if (!provider || provider.connected || provider.methods.length === 0) return undefined;
  if (providerId !== "opencode") return provider;
  const listed = catalog.filter((model) => model.id !== "default" && !model.unlisted);
  const offered = listed.some((model) => model.id === modelId && model.connected !== false);
  return listed.length === 0 || offered ? undefined : provider;
}

/**
 * Whether Provider sign-in can show a row for this provider. One of OpenCode's
 * own needs a way to sign in, or a connection to show; any other can be opened
 * from the search.
 */
export function openCodeProviderCanHaveRow(provider: OpenCodeProviderAuthEntry): boolean {
  return (
    !ALWAYS_LISTED_OPENCODE_PROVIDERS.includes(provider.id) ||
    provider.connected ||
    provider.methods.length > 0
  );
}

export function openCodeProviderSignInButtonId(providerId: string): string {
  return `opencode-provider-sign-in-${providerId}`;
}

/** Brings a provider's row into view and puts the keyboard on its sign-in button. */
export function showOpenCodeProviderSignIn(providerId: string): void {
  const button = document.getElementById(openCodeProviderSignInButtonId(providerId));
  button?.closest("li")?.scrollIntoView?.({ block: "center" });
  button?.focus({ preventScroll: true });
}
