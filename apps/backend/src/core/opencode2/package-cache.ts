/**
 * The package cache of a launched OpenCode server
 * (#2091; docs/architecture/agent-approvals.md).
 *
 * OpenCode installs the AI SDK package of a provider it does not bundle (the
 * `provider.<id>.npm` key) at run time and imports it into the server. It
 * lands in `$XDG_CACHE_HOME/opencode`, which was node's `~/.cache`, so the
 * agent's uid could change a package's code before the next start imported it.
 * Shown on 2026-11-10 against the pinned binary: code planted in a cached
 * provider package ran inside the next 2.2.6 server.
 *
 * On an `opencode2-launch=1` image the launcher points the server's
 * `XDG_CACHE_HOME` at a root-owned directory, which the server's uid can read
 * but not write. 2.2.6 starts with a read-only cache once `opencode/bin`
 * exists, imports a package already in it without installing it again, and
 * skips the models catalogue write. So before each start, root installs every
 * provider package the user's configuration (root's copy of the host input)
 * names and the cache lacks, with the image's Bun (`--ignore-scripts`, so no
 * package code runs as root), into the directory 2.2.6 imports it from:
 * `npm/<name>@<tag>/<generation>`, where the tag is the configured version or
 * `latest`, except that a bare `@ai-sdk/<name>` is installed as
 * `@ai-sdk/<name>@ai-v6` (2.2.6's npm service, `tW` and `we` in its bundle,
 * read on 2026-11-10; unchanged in 2.3.0, whose provider import still maps a
 * bare `@ai-sdk/<name>` to `@ai-v6` and whose `packages/util/src/npm.ts`
 * changed only an error message, read 2026-11-17; unchanged again in 2.3.1,
 * whose `npm.ts` is identical and whose `sdk-factory.ts` keeps the `@ai-v6`
 * mapping, read 2026-11-18; unchanged in 2.4.4, whose `sdk-factory.ts` keeps
 * the mapping and whose `npm.ts` adds only plugin self-updates and a
 * `<generation>.rejected` marker that skips a generation, read 2026-12-03;
 * unchanged in 2.5.1, whose `sdk-factory.ts` is identical and whose `npm.ts`
 * adds only `installs()`, which names what a package spec installs, read
 * 2026-12-11. The npm cache implementation is identical in 2.6.6).
 * 2.2.6 imports the newest numeric generation whose
 * `node_modules/<name>` exists without installing again; root's is always
 * `1`, which carries no such marker. That rule is the binary's, not the configuration's, so it is pinned to
 * {@link OPENCODE2_PACKAGE_LAYOUT_VERSION} and re-checked on every bump
 * (`opencode2-package-cache.live.test.ts`). 2.x withholds npm plugins
 * (`opencode2/user-config.ts`), so only providers are installed. Packages stay
 * across starts. An install that fails (no network, a firewall without the
 * registry) leaves that provider unavailable; nothing falls back to node's
 * cache.
 *
 * A project configuration can name a provider package too; it is never
 * installed: that would let the agent choose code the server imports.
 */
import {
  OPENCODE2_LAUNCH_CACHE_HOME,
  OPENCODE2_LAUNCH_CONFIG_DIR,
} from "../agent-credential-files.js";
import { CONTAINER_BRIDGE_LAUNCHER } from "../containers/bridge-credential.js";
import { quoteShell } from "../commands/agent-support.js";

/** At most this many packages are installed per start. */
export const OPENCODE_PACKAGE_INSTALL_LIMIT = 16;
/** Seconds one package install may take. */
export const OPENCODE_PACKAGE_INSTALL_TIMEOUT_SECONDS = 120;
/** Every package install may run to its own limit, plus the rest of the script. */
export const OPENCODE_PACKAGE_CACHE_TIMEOUT_MS =
  (OPENCODE_PACKAGE_INSTALL_LIMIT * OPENCODE_PACKAGE_INSTALL_TIMEOUT_SECONDS + 60) * 1000;
/**
 * The OpenCode 2.x version whose cache layout {@link openCodePackageInstalls}
 * reproduces. A bump of the pinned `opencode2` fails a test until the layout
 * is checked against the new binary and this is moved.
 */
export const OPENCODE2_PACKAGE_LAYOUT_VERSION = "2.6.6";

/** The image's Bun, run as root from `/` with no configuration or `.env` of the working directory. */
const ROOT_BUN = "/usr/local/bin/bun --config=/dev/null --no-env-file";

export interface OpenCodePackageInstall {
  /** What to install (`name` or `name@version`). */
  spec: string;
  /** Where the server imports it from, below `<cache>/opencode/npm` (generation included). */
  directory: string;
}

/**
 * The packages a configuration document makes the server install, where it
 * looks for them. Self-contained (it uses only `Bun.JSONC`), because the root
 * script runs its source with the image's Bun. Only plain registry specs are
 * kept: a path, URL, git or `file:` spec is something OpenCode resolves
 * without installing, and anything else could not be passed to a shell.
 */
export function openCodePackageInstalls(texts: readonly string[]): OpenCodePackageInstall[] {
  const SPEC =
    /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[A-Za-z0-9][A-Za-z0-9._~^*+-]*)?$/;
  const jsonc = (globalThis as unknown as { Bun: { JSONC: { parse(text: string): unknown } } }).Bun
    .JSONC;
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const installs = new Map<string, string>();
  // 2.2.6: `@ai-sdk/<name>` without a version is installed as its `ai-v6`
  // tag; the directory is `<name>@<tag or latest>`, then the generation.
  const install2 = (npm: string) => {
    const spec = /^@ai-sdk\/[^/@]+$/.test(npm) ? `${npm}@ai-v6` : npm;
    const at = spec.lastIndexOf("@");
    const directory = at > 0 ? `${spec}/1` : `${spec}@latest/1`;
    installs.set(directory, spec);
  };
  for (const text of texts) {
    let document: unknown;
    try {
      document = jsonc.parse(text);
    } catch {
      continue;
    }
    if (!isObject(document)) continue;
    if (isObject(document.provider)) {
      for (const provider of Object.values(document.provider)) {
        const npm = isObject(provider) ? provider.npm : undefined;
        if (typeof npm !== "string" || !SPEC.test(npm)) continue;
        install2(npm);
      }
    }
    // 2.x is never given a plugin key; one here would not be its to install.
  }
  return [...installs].map(([directory, spec]) => ({ spec, directory }));
}

/**
 * Root shell that makes the server's cache root-owned and installs the
 * packages root's copy of the user's configuration names. Runs only on an
 * image whose launcher points the server at it (`opencode2-launch=1`); on an
 * older one it does nothing. Never fails the start: an install that fails is
 * reported on stderr and its package stays unavailable.
 */
export function openCodePackageCacheScript(): string {
  const cache = OPENCODE2_LAUNCH_CACHE_HOME;
  const base = "npm";
  const configDir = OPENCODE2_LAUNCH_CONFIG_DIR;
  const program = `const fs = require("node:fs");
const path = require("node:path");
const installs = (${openCodePackageInstalls.toString()});
const dir = process.env.ORK_OPENCODE_CONFIG_DIR;
const texts = [];
for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) {
  try { texts.push(fs.readFileSync(path.join(dir, name), "utf8")); } catch {}
}
for (const install of installs(texts)) {
  process.stdout.write(install.directory + "\\t" + install.spec + "\\n");
}
`;
  return [
    "set -u",
    "umask 022",
    `grep -q '^# ORKESTRATOR_CAPABILITY opencode2-launch=1$' ${CONTAINER_BRIDGE_LAUNCHER} 2>/dev/null || exit 0`,
    `cache=${cache}`,
    // A cache that is not root's (or not a directory) is rebuilt from nothing.
    `if [ -L "$cache" ] || { [ -e "$cache" ] && { [ ! -d "$cache" ] || [ "$(stat -c %u "$cache")" != 0 ]; }; }; then rm -rf "$cache"; fi`,
    // The binary creates opencode/bin at start and fails when it cannot.
    `mkdir -p "$cache/opencode/bin" "$cache/opencode/${base}"`,
    `chown -R 0:0 "$cache"`,
    `chmod -R u=rwX,go=rX "$cache"`,
    "cd /",
    `list=$(ORK_OPENCODE_CONFIG_DIR=${quoteShell(configDir)} ${ROOT_BUN} -e ${quoteShell(program)} 2>/dev/null) || list=""`,
    "attempts=0",
    "printf '%s\\n' \"$list\" | while IFS=\"$(printf '\\t')\" read -r directory spec; do",
    '  [ -n "$directory" ] && [ -n "$spec" ] || continue',
    // The program printed only specs its pattern admits, so neither can leave the cache.
    '  case "$directory/$spec" in *..* | /*) continue ;; esac',
    `  target="$cache/opencode/${base}/$directory"`,
    '  [ -d "$target/node_modules" ] && continue',
    `  [ "$attempts" -lt ${OPENCODE_PACKAGE_INSTALL_LIMIT} ] || break`,
    "  attempts=$((attempts + 1))",
    '  stage=$(mktemp -d "$cache/opencode/.stage.XXXXXX") || continue',
    `  if (cd "$stage" && printf '{}\\n' > package.json && timeout ${OPENCODE_PACKAGE_INSTALL_TIMEOUT_SECONDS} env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root ${ROOT_BUN} add --exact --ignore-scripts --no-progress --no-summary "$spec" >/dev/null 2>&1); then`,
    '    rm -rf "$target"',
    '    mkdir -p "$(dirname "$target")"',
    '    chown -R 0:0 "$stage"',
    '    chmod -R u=rwX,go=rX "$stage"',
    '    mv "$stage" "$target"',
    "  else",
    '    rm -rf "$stage"',
    "    printf 'OpenCode package %s could not be installed into its root-owned cache\\n' \"$spec\" >&2",
    "  fi",
    "done",
    "exit 0",
  ].join("\n");
}
