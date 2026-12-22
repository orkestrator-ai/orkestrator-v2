/**
 * The host model catalogue (docs/architecture/agent-engines.md, "Host model
 * catalogues"): the short-lived bridge that downloads a platform's catalogue
 * on the host before any environment exists (`refresh.ts`), first-use
 * seeding and storing (`seed.ts`), the policy that decides when a saved list is
 * downloaded again (`policy.ts`), Pi's
 * own probe (`pi-seeding.ts`), and the per-backend single flights, cooldowns
 * and backoffs that `LocalServerRuntime` owns (`seeds.ts`, `pi-probes.ts`).
 * The rest of the backend imports this file, re-exported by name.
 *
 * The catalogue stores stay in `storage/`, the model commands in
 * `commands/registry-projects.ts`, and the live Codex catalogue read in
 * `codex-live-model-catalog.ts` (an environment's running Codex bridge), which
 * own them.
 *
 * Two modules are named exceptions in `.oxlintrc.json`, both for
 * `local-server-runtime.ts`: it imports `HostCatalogSeeds` from `seeds.ts`
 * and `PiCatalogProbes` from `pi-probes.ts` directly, because this file
 * reaches the bridge launchers (`commands/servers.ts`) and through them
 * `local-server-runtime.ts` again, so importing it there would close a
 * runtime import cycle. Both are leaves with no backend imports, and
 * `local-server-runtime.ts` is their only importer outside this folder, so
 * this file does not re-export them.
 */
export {
  refreshHostModelCatalog,
  type HostCatalog,
  type HostModelCatalogRefresher,
} from "./refresh.js";
export {
  downloadHostCatalog,
  HOST_OPENCODE_CATALOG_SCOPE,
  persistCodexHostCatalog,
  persistHostCatalog,
  resetHostModelCatalogSeedCooldown,
  seedEnabledHostModelCatalogs,
  seedHostModelCatalogIfMissing,
} from "./seed.js";
export {
  checkHostModelCatalogsInBackground,
  refreshHostModelCatalogAfterSignIn,
} from "./policy.js";
export { discoverHostPiModelCatalog } from "./pi-seeding.js";
