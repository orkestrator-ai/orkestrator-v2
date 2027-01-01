import { describe, test, expect } from "bun:test";
import { releaseBunPins } from "../../packages/cli/scripts/bun-pins";
import { semver } from "bun";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CODEX_RELEASE_BASE,
  GH_RELEASE_BASE,
  PINNED_TOOLCHAIN_ARTIFACTS,
  PINNED_TOOLCHAIN_VERSIONS,
  PINNED_TOOL_VERSIONS,
  agentPlatformForToolchain,
  agentToolchainsForPlatform,
  pinnedToolchainArtifacts,
  selectPinnedToolchainArtifacts,
} from "@orkestrator/toolchain/manifest";
import { AGENT_PLATFORMS } from "@orkestrator/protocol/agent-platforms";
import { AGENT_PLATFORM_TOOLS } from "@orkestrator/protocol/agent-tools";
import { DEFAULT_ALLOWED_DOMAINS } from "@orkestrator/protocol/network-allowlist";
import {
  DEFAULT_ALLOWED_DOMAINS_FILE,
  renderDefaultAllowedDomains,
} from "../../scripts/generate-default-allowed-domains";

const repoRoot = join(import.meta.dir, "..", "..");

function read(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
}

/** Every `bun.lock` the repo tracks: the workspace root plus any nested one. */
function lockfilePaths(): string[] {
  const found = existsSync(join(repoRoot, "bun.lock")) ? ["bun.lock"] : [];
  for (const group of ["apps", "bridges", "packages"]) {
    const groupDir = join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `${group}/${entry.name}/bun.lock`;
      if (existsSync(join(repoRoot, rel))) found.push(rel);
    }
  }
  return found;
}

/** Every tracked `package.json`: the workspace root plus each workspace member. */
function packageManifestPaths(): string[] {
  const found = ["package.json"];
  for (const group of ["apps", "bridges", "packages"]) {
    const groupDir = join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `${group}/${entry.name}/package.json`;
      if (existsSync(join(repoRoot, rel))) found.push(rel);
    }
  }
  return found;
}

/** `bun.lock` is JSONC — trailing commas are legal and `JSON.parse` rejects them. */
function lockfileRootDependencies(
  rel: string,
  section: "dependencies" | "devDependencies",
): Record<string, string> {
  const lock = Bun.JSONC.parse(read(rel)) as {
    workspaces?: Record<
      string,
      {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      }
    >;
  };
  return lock.workspaces?.[""]?.[section] ?? {};
}

/**
 * Bun resolves `workspace:*` siblings from the workspace root rather than
 * recording them in a nested lockfile, so they are not drift when absent.
 */
function externalDependencies(deps: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(deps).filter(([, spec]) => !spec.startsWith("workspace:")),
  );
}

function expectExactVersion(pkgJsonRel: string, depName: string): string {
  const pkg = JSON.parse(read(pkgJsonRel)) as {
    dependencies?: Record<string, string>;
  };
  const raw = pkg.dependencies?.[depName];
  if (!raw) {
    throw new Error(`Expected ${pkgJsonRel} to declare ${depName}`);
  }
  expect(raw).not.toMatch(/^[\^~]/);
  return raw;
}

/** The resolved version bun actually installs, not the range package.json declares. */
function lockfileResolvedVersion(rel: string, name: string): string {
  const lock = Bun.JSONC.parse(read(rel)) as {
    packages?: Record<string, unknown[]>;
  };
  const entry = lock.packages?.[name]?.[0];
  if (typeof entry !== "string") {
    throw new Error(`Expected ${rel} to resolve ${name}`);
  }
  // "playwright@1.61.1" — the name may itself contain "@" for a scoped package.
  const version = entry.slice(entry.lastIndexOf("@") + 1);
  if (!/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(`Unexpected resolved spec for ${name} in ${rel}: ${entry}`);
  }
  return version;
}

/**
 * The Dockerfile with comment lines removed. Assertions about what the image
 * does must read this: a `#` line quoting an instruction is documentation, and
 * matching it would let the instruction be deleted without failing anything.
 */
function dockerfileInstructions(): string {
  return read("docker/Dockerfile")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

function getDockerfileArg(argName: string): string {
  const dockerfile = read("docker/Dockerfile");
  const match = dockerfile.match(new RegExp(`^ARG\\s+${argName}=(\\S+)`, "m"));
  if (!match) {
    throw new Error(`Expected ARG ${argName} in docker/Dockerfile`);
  }
  return match[1]!;
}

function getDockerfileArchitectureDigest(
  digestVariable: string,
  architecture: "arm64" | "x64",
): string {
  const dockerArchitecture = architecture === "x64" ? "amd64" : "arm64";
  const dockerfile = dockerfileInstructions();
  const match = dockerfile.match(
    new RegExp(
      `^\\s*${dockerArchitecture}\\).*\\b${digestVariable}=([a-f0-9]{64})(?:\\s|;|$)`,
      "m",
    ),
  );
  if (!match) {
    throw new Error(`Expected ${digestVariable} for ${dockerArchitecture} in docker/Dockerfile`);
  }
  return match[1]!;
}

function getShellVar(scriptRel: string, varName: string): string {
  const script = read(scriptRel);
  const match = script.match(new RegExp(`^${varName}="([^"]+)"`, "m"));
  if (!match) {
    throw new Error(`Expected ${varName} in ${scriptRel}`);
  }
  return match[1]!;
}

function getMiseToolVersion(tool: string): string {
  const config = read("mise.toml");
  const match = config.match(new RegExp(`^${tool}\\s*=\\s*"([^"]+)"`, "m"));
  if (!match) {
    throw new Error(`Expected ${tool} in mise.toml [tools]`);
  }
  return match[1]!;
}

function getDockerfileBaseImageTag(): string {
  const dockerfile = read("docker/Dockerfile");
  const match = dockerfile.match(/^FROM\s+oven\/bun:([^@\s]+)/m);
  if (!match) {
    throw new Error("Expected `FROM oven/bun:<tag>` in docker/Dockerfile");
  }
  return match[1]!;
}

/** Every `FROM oven/bun` line, as `tag@digest`. */
function getDockerfileBaseImagePins(file = "docker/Dockerfile"): string[] {
  const dockerfile = read(file);
  return [...dockerfile.matchAll(/^FROM\s+oven\/bun:(\S+)/gm)].map((match) => match[1]!);
}

interface ArtifactIntegrityValues {
  target: string;
  values: Array<readonly [field: string, value: string]>;
}

function findCrossArtifactIntegrityCollisions(artifacts: ArtifactIntegrityValues[]): Array<{
  field: string;
  target: string;
  collidesWith: string;
  collidingField: string;
}> {
  const seen = new Map<string, { field: string; target: string }>();
  const collisions: Array<{
    field: string;
    target: string;
    collidesWith: string;
    collidingField: string;
  }> = [];
  for (const artifact of artifacts) {
    for (const [field, value] of artifact.values) {
      const previous = seen.get(value);
      if (previous && previous.target !== artifact.target) {
        collisions.push({
          field,
          target: artifact.target,
          collidesWith: previous.target,
          collidingField: previous.field,
        });
      } else if (!previous) {
        seen.set(value, { field, target: artifact.target });
      }
    }
  }
  return collisions;
}

/**
 * Every agent Orkestrator ships, and how each one's version reaches a running
 * environment.
 *
 * This table exists because the per-agent checks below grew one at a time, and
 * each new agent got whatever subset its author remembered. That asymmetry was
 * not cosmetic: Pi's container digests were bound to the manifest while
 * Cursor's and Grok's were not, and `@cursor/sdk` had no pin check at all — so
 * a hand-edited `GROK_SHA` would have shipped
 * unnoticed. The tests that follow iterate this table, and one of them asserts
 * the table covers every name in `PINNED_TOOLCHAIN_VERSIONS`, so another
 * managed CLI cannot be added with less coverage than the five here (OpenCode's
 * is the 2.x binary, pinned as `opencode2`).
 */
interface AgentPins {
  /** `ARG <name>=` in docker/Dockerfile. */
  dockerArg: string;
  /**
   * How the image gets the binary, which decides whether the Dockerfile
   * carries its own digests:
   *  - `npm`/`installer` resolve the version through a package manager, which
   *    does its own integrity checking, so there is nothing to pin here.
   *  - `pinned-archive` curls an exact URL and verifies it with `sha256sum`.
   *    Those digest literals are a *second* copy of the manifest's, and are
   *    what `container digests` below proves cannot drift.
   */
  containerInstall: "npm" | "installer" | "pinned-archive";
  /**
   * SDK packages pinned in a package.json.
   *
   * `tracksCli` is the load-bearing field. Pi and OpenCode publish the SDK and
   * the binary as the same program two ways, so a split gives the user two
   * different agents behind one platform name. Claude's Agent SDK has its own
   * release train and deliberately does *not* track the CLI.
   */
  sdkPins?: { file: string; dep: string; tracksCli: boolean }[];
}

const AGENT_PINS: Record<string, AgentPins> = {
  claude: {
    dockerArg: "CLAUDE_CLI_VERSION",
    containerInstall: "npm",
    sdkPins: [
      {
        file: "bridges/claude-bridge/package.json",
        dep: "@anthropic-ai/claude-agent-sdk",
        tracksCli: false,
      },
      { file: "bridges/claude-bridge/package.json", dep: "@anthropic-ai/sdk", tracksCli: false },
      // The published `orkestrator` CLI has no pin of its own: its build
      // inlines the bridge's SDK (`packages/cli/scripts/bridges.ts`), so the
      // install never pulls the SDK's Claude Code platform binary.
    ],
  },
  codex: {
    dockerArg: "CODEX_CLI_VERSION",
    containerInstall: "npm",
    // No SDK by design; `Codex: the bridge does not depend on the Codex SDK`
    // is what keeps it that way.
  },
  // OpenCode is 2.x only, pinned as `opencode2`. No SDK pin: the 2.x client is
  // the backend's own (`apps/backend/src/core/opencode2/`), not
  // `@opencode/client`; the 1.x SDK went with the 1.x provider, and `OpenCode:
  // no package depends on the retired 1.x SDK` keeps it out.
  opencode2: {
    dockerArg: "OPENCODE2_CLI_VERSION",
    containerInstall: "pinned-archive",
  },
  grok: {
    dockerArg: "GROK_BUILD_VERSION",
    containerInstall: "pinned-archive",
    sdkPins: [
      {
        file: "bridges/acp-bridge/package.json",
        dep: "@agentclientprotocol/sdk",
        tracksCli: false,
      },
    ],
  },
  // Antigravity runs on the same ACP bridge as Grok, whose SDK pin is checked
  // above; agy itself has no SDK.
  antigravity: {
    dockerArg: "ANTIGRAVITY_CLI_VERSION",
    containerInstall: "pinned-archive",
  },
  pi: {
    dockerArg: "PI_CLI_VERSION",
    containerInstall: "pinned-archive",
    sdkPins: [
      {
        file: "bridges/pi-bridge/package.json",
        dep: "@earendil-works/pi-coding-agent",
        tracksCli: true,
      },
      { file: "bridges/pi-bridge/package.json", dep: "@earendil-works/pi-ai", tracksCli: true },
      {
        file: "bridges/pi-bridge/package.json",
        dep: "@earendil-works/pi-agent-core",
        tracksCli: true,
      },
    ],
  },
};

describe("every shipped agent, uniformly", () => {
  test("the coverage table names every agent the manifest pins", () => {
    // The guarantee the rest of this block rests on. Without it, a seventh
    // agent silently gets zero of the checks below.
    expect(Object.keys(AGENT_PINS).sort()).toEqual(Object.keys(PINNED_TOOLCHAIN_VERSIONS).sort());
  });

  for (const [agent, pins] of Object.entries(AGENT_PINS)) {
    describe(agent, () => {
      const pinned = PINNED_TOOLCHAIN_VERSIONS[agent as keyof typeof PINNED_TOOLCHAIN_VERSIONS];

      test("the image installs the version the manifest pins", () => {
        expect(getDockerfileArg(pins.dockerArg)).toBe(pinned);
      });

      test("every managed artifact is present and carries the pinned version", () => {
        const artifacts = PINNED_TOOLCHAIN_ARTIFACTS.filter((entry) => entry.name === agent);
        // Four targets: darwin/linux x arm64/x64. A missing one is an agent
        // that cannot be installed on that host at all.
        expect(artifacts.length).toBe(4);
        for (const artifact of artifacts) expect(artifact.version).toBe(pinned);
      });

      if (pins.containerInstall === "pinned-archive") {
        test("container digests cannot drift from the manifest", () => {
          // The image does not read the manifest; it curls an exact URL and
          // checks it with `sha256sum`, so these digests are a second copy.
          // Both have to be the same literal or a container and a local
          // worktree are running different builds of the same agent.
          for (const architecture of ["arm64", "x64"] as const) {
            const artifact = PINNED_TOOLCHAIN_ARTIFACTS.find(
              (candidate) =>
                candidate.name === agent &&
                candidate.platform === "linux" &&
                candidate.architecture === architecture,
            );
            expect(artifact, `no linux/${architecture} artifact for ${agent}`).toBeDefined();
            expect(
              getDockerfileArchitectureDigest(`${agent.toUpperCase()}_SHA`, architecture),
              `docker/Dockerfile assigns the wrong digest to linux/${architecture} for ${agent}`,
            ).toBe(artifact!.archive.sha256);
            // A single-file compressed download (`gz`) is decompressed in the
            // image, so the image checks the executable as well, and that
            // second literal is bound to the manifest the same way.
            if (artifact!.archive.format === "gz") {
              expect(
                getDockerfileArchitectureDigest(
                  `${agent.toUpperCase()}_EXECUTABLE_SHA`,
                  architecture,
                ),
                `docker/Dockerfile assigns the wrong executable digest to linux/${architecture} for ${agent}`,
              ).toBe(artifact!.executable.sha256);
            }
          }
        });
      }

      for (const { file, dep, tracksCli } of pins.sdkPins ?? []) {
        test(`${dep} in ${file} is exact-pinned`, () => {
          // Exact, never a range: a `^` here means two machines installing the
          // same commit can drive different agent code.
          const version = expectExactVersion(file, dep);
          if (tracksCli) {
            expect(
              version,
              `${dep} and the ${agent} CLI are the same program published twice; ` +
                `they must not split`,
            ).toBe(pinned);
          }
        });
      }
    });
  }
});

describe("version drift between SDK pins and managed/container CLIs", () => {
  test("Cursor SDK is exact-pinned without a managed Cursor CLI", () => {
    expect(expectExactVersion("bridges/cursor-bridge/package.json", "@cursor/sdk")).toMatch(
      /^\d+\.\d+\.\d+$/,
    );
    expect(Object.keys(PINNED_TOOLCHAIN_VERSIONS)).not.toContain("cursor");
    expect(PINNED_TOOLCHAIN_ARTIFACTS.some(({ name }: { name: string }) => name === "cursor")).toBe(
      false,
    );
    expect(dockerfileInstructions()).not.toContain("CURSOR_AGENT_VERSION");
  });

  test("Bun: standalone release pins match mise, the CLI floor and installer archives", () => {
    const { version, sha256 } = releaseBunPins(repoRoot);
    expect(version).toBe(getMiseToolVersion("bun"));
    expect(JSON.parse(read("packages/cli/package.json")).engines.bun).toBe(`>=${version}`);
    expect(Object.keys(sha256)).toHaveLength(9);
    for (const [file, digest] of Object.entries(sha256)) {
      const target = file.slice(4, -4).toUpperCase().replaceAll("-", "_");
      expect(digest).toBe(getShellVar("apps/web-public/public/install.sh", `BUN_SHA256_${target}`));
    }
  });

  test("Bun: host-bundled runtime and container base match the mise pin", () => {
    // mise.toml is the developer and CI source of truth. The desktop still
    // bundles Bun for end users, while the container needs Bun in its base
    // image before a repository has been cloned, so both mirror that pin.
    const misePin = getMiseToolVersion("bun");
    const hostPin = getShellVar("scripts/download-bun.sh", "BUN_VERSION");
    const baseImageTag = getDockerfileBaseImageTag();
    const dockerfile = dockerfileInstructions();

    expect(hostPin).toBe(misePin);
    expect(baseImageTag).toBe(`${misePin}-debian`);
    // Builder and runtime stages share one digest-pinned base.
    const pins = getDockerfileBaseImagePins();
    expect(pins.length).toBe(2);
    expect(new Set(pins).size).toBe(1);
    expect(getDockerfileBaseImagePins("docker/portable/Dockerfile")).toEqual(pins.slice(0, 1));
    expect(pins[0]).toMatch(
      new RegExp(`^${misePin.replaceAll(".", "\\.")}-debian@sha256:[0-9a-f]{64}$`),
    );
    // The base image's Bun is registered with mise, never downloaded again.
    expect(dockerfile).not.toContain("mise install --system bun@");
    expect(dockerfile).toContain(
      `MISE_DATA_DIR=/usr/local/share/mise mise link bun@${misePin} /opt/bun`,
    );
    expect(dockerfile).toContain("ln -s /usr/local/bin/bun /opt/bun/bin/bun");
    expect(dockerfile).toContain(`mise where bun@${misePin}`);
    expect(dockerfile).toContain(`mise exec bun@${misePin} -- bun --version`);
    expect(dockerfile).toContain('test -x "$BUN_INSTALL_DIR/bin/bun"');
    expect(
      dockerfile.match(
        new RegExp(
          `test "\\$\\(/usr/local/bin/bun --version\\)" = "${misePin.replaceAll(".", "\\.")}"`,
          "g",
        ),
      ),
    ).toHaveLength(2);
    expect(dockerfile).toContain(`test "$(/usr/local/bin/bunx --version)" = "${misePin}"`);
  });

  test("Bun: host download script pins an exact version, not `latest`", () => {
    const script = read("scripts/download-bun.sh");
    expect(script).not.toContain("releases/latest");
    expect(getShellVar("scripts/download-bun.sh", "BUN_VERSION")).toMatch(/^\d+\.\d+\.\d+$/);
    for (const variable of [
      "BUN_DARWIN_AARCH64_SHA",
      "BUN_DARWIN_X64_SHA",
      "BUN_LINUX_AARCH64_SHA",
      "BUN_LINUX_X64_SHA",
    ]) {
      expect(getShellVar("scripts/download-bun.sh", variable)).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(script).toContain("shasum -a 256 -c -");
  });

  test("Bun: the site's install.sh downloads the pinned Bun against stated hashes", () => {
    // A new host without Bun gets this one; it must be the Bun the project
    // builds and ships with, checked against the archives Bun published.
    const installer = "apps/web-public/public/install.sh";
    expect(getShellVar(installer, "PINNED_BUN")).toBe(getMiseToolVersion("bun"));
    for (const [target, downloadVariable] of [
      ["DARWIN_AARCH64", "BUN_DARWIN_AARCH64_SHA"],
      ["DARWIN_X64", "BUN_DARWIN_X64_SHA"],
      ["LINUX_AARCH64", "BUN_LINUX_AARCH64_SHA"],
      ["LINUX_X64", "BUN_LINUX_X64_SHA"],
    ] as const) {
      expect(getShellVar(installer, `BUN_SHA256_${target}`)).toBe(
        getShellVar("scripts/download-bun.sh", downloadVariable),
      );
    }
    // The archives only Bun's installer would otherwise choose: no AVX2, musl.
    for (const target of [
      "DARWIN_X64_BASELINE",
      "LINUX_AARCH64_MUSL",
      "LINUX_X64_BASELINE",
      "LINUX_X64_MUSL",
      "LINUX_X64_MUSL_BASELINE",
    ]) {
      expect(getShellVar(installer, `BUN_SHA256_${target}`)).toMatch(/^[a-f0-9]{64}$/);
    }
    const script = read(installer);
    expect(script).not.toContain("bun.com/install");
    expect(script).not.toContain("releases/latest");
  });

  test("Bun: package metadata requires the pinned runtime version", () => {
    const misePin = getMiseToolVersion("bun");
    const rootPackage = JSON.parse(read("package.json")) as {
      packageManager?: string;
      engines?: { bun?: string };
    };
    const cliPackage = JSON.parse(read("packages/cli/package.json")) as {
      engines?: { bun?: string };
    };

    expect(rootPackage.packageManager).toBe(`bun@${misePin}`);
    expect(rootPackage.engines?.bun).toBe(`>=${misePin}`);
    expect(cliPackage.engines?.bun).toBe(`>=${misePin}`);
  });

  test("Bun: onboarding works without preconfigured mise shell activation", () => {
    const readme = read("README.md");

    expect(readme).toContain("mise install");
    expect(readme).toContain("mise exec -- bun install");
    expect(readme).toContain("mise run dev");
    expect(readme).toContain("mise run package:mac");
    expect(readme).toContain("mise run package:release");
    expect(readme).toContain("mise run package:linux");
  });

  test("Bun: editors use the TypeScript version embedded in bun check", () => {
    for (const lockfile of lockfilePaths()) {
      if (lockfileRootDependencies(lockfile, "devDependencies").typescript) {
        expect(process.versions.typescript, lockfile).toBe(
          lockfileResolvedVersion(lockfile, "typescript"),
        );
      }
    }
  });

  test("Bun: every declared @types/bun range tracks the pinned runtime's minor", () => {
    // `@types/bun` is published in lockstep with the runtime, so a manifest left
    // below the runtime patch may omit APIs the bridges use. `~x.y.z` rather
    // than an exact dependency pin still permits compatible type fixes.
    //
    // Discover declarations so a new workspace cannot silently use older types.
    const misePin = getMiseToolVersion("bun");
    const [major, minor] = misePin.split(".");
    const expected = `~${misePin}`;
    const nextMinor = `${major}.${Number(minor) + 1}.0`;

    const declared = packageManifestPaths().flatMap((rel) => {
      const pkg = JSON.parse(read(rel)) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const spec = pkg.devDependencies?.["@types/bun"] ?? pkg.dependencies?.["@types/bun"];
      return spec === undefined ? [] : [{ rel, spec }];
    });

    // A repo-wide rename that dropped every declaration would otherwise pass.
    expect(declared.length).toBeGreaterThan(0);
    for (const { rel, spec } of declared) {
      expect(
        spec,
        `${rel} declares @types/bun ${spec}, which does not track pinned Bun ${misePin}`,
      ).toBe(expected);
      expect(semver.satisfies(misePin, spec), `${spec} must accept the pinned runtime`).toBe(true);
      expect(
        semver.satisfies(`${major}.${minor}.999999`, spec),
        `${spec} must allow patch-only type updates`,
      ).toBe(true);
      expect(
        semver.satisfies(nextMinor, spec),
        `${spec} must reject the next Bun minor ${nextMinor}`,
      ).toBe(false);
    }
  });

  test("Bun: CI validates every supported host download and container architecture", () => {
    const workflow = read(".github/workflows/validate-bun-runtime.yml");
    const publishWorkflow = read(".github/workflows/publish-container.yml");
    const ciWorkflow = read(".github/workflows/ci.yml");
    expect(ciWorkflow).toContain(`oven/bun:${getMiseToolVersion("bun")} sh`);
    const configuredRunners = workflow
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("runner: "))
      .map((line) => line.slice("runner: ".length));

    expect(Array.from(new Set(configuredRunners)).sort()).toEqual(
      ["ubuntu-24.04", "ubuntu-24.04-arm"].sort(),
    );
    // The two Mac hosts, each building and verifying the same bundled Bun.
    const macWorkflow = read(".github/workflows/macos-check-leg.yml");
    expect(macWorkflow).toContain(
      "runs-on: ${{ inputs.check == 'bundled-bun-x64' && 'macos-15-intel' || 'macos-15' }}",
    );
    expect(macWorkflow).toContain("run: mise run download:bun");
    for (const source of [workflow, ciWorkflow, macWorkflow]) {
      expect(source).toContain("uses: jdx/mise-action@");
      expect(source).not.toContain("oven-sh/setup-bun@");
      expect(source).toContain('run: test "$(bun --version)" = "$(mise current bun)"');
    }
    expect(workflow.match(/- "mise\.toml"/g)).toHaveLength(2);
    expect(workflow).toContain("run: mise run download:bun");
    expect(workflow).toContain("platform: linux/amd64");
    expect(workflow).toContain("platform: linux/arm64");
    expect(workflow).toContain("platforms: ${{ matrix.platform }}");
    expect(publishWorkflow).toContain("runner: ubuntu-24.04");
    expect(publishWorkflow).toContain("runner: ubuntu-24.04-arm");
    expect(publishWorkflow).toContain("platforms: ${{ matrix.platform }}");
    expect(publishWorkflow).toContain("push-by-digest=true,name-canonical=true,push=true");
    expect(publishWorkflow).toContain("docker buildx imagetools create");
    expect(publishWorkflow).not.toContain("docker/setup-qemu-action@");
    expect(publishWorkflow).not.toContain("platforms: linux/amd64,linux/arm64");
  });

  test("Claude bridge: every SDK platform binary is stripped from the vendored runtime tree", () => {
    // The claude-bridge build vendors the SDK into dist/node_modules, the tree
    // the SDK would resolve its native binary from. Its vendor step already
    // leaves the platform packages out (bridges/claude-bridge/src/vendor.test.ts);
    // the builder still strips any that reappear. The container bridge always
    // passes pathToClaudeCodeExecutable (CLAUDE_CLI_PATH, the image's pinned
    // CLI), so the SDK never looks there and each ~300 MB platform binary is
    // dead weight (docs/development/container-qualification.md, "Claude bridge
    // without the SDK's platform binary"). Stripping top-level node_modules (the
    // historical location) would be a no-op against that tree.
    const dockerfile = read("docker/Dockerfile");
    expect(dockerfile).toContain("rm -rf dist/node_modules/@anthropic-ai/claude-agent-sdk-* \\");
    expect(dockerfile).not.toContain("rm -rf node_modules/@anthropic-ai/claude-agent-sdk-");
    // The main SDK package stays, and the final stage checks both halves.
    expect(dockerfile).toContain(
      "test -s /opt/claude-bridge/dist/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs",
    );
    expect(dockerfile).toContain(
      "! ls -d /opt/claude-bridge/dist/node_modules/@anthropic-ai/claude-agent-sdk-* 2>/dev/null",
    );
    // The image's CLI is what the SDK runs instead, so it must stay set.
    expect(dockerfile).toContain("ENV CLAUDE_CLI_PATH=/usr/local/share/npm-global/bin/claude");
    const core = read("bridges/claude-bridge/src/services/session-manager-core.ts");
    expect(core).toContain("pathToClaudeCodeExecutable: executable");
  });

  test("Codex: the bridge does not depend on the Codex SDK", () => {
    // A stray dependency would resurrect a second execution path and re-introduce
    // the drift this consolidation removed.
    const pkg = JSON.parse(read("bridges/codex-bridge/package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["@openai/codex-sdk"]).toBeUndefined();
    expect(pkg.devDependencies?.["@openai/codex-sdk"]).toBeUndefined();
  });

  test("Codex: no lockfile anywhere still resolves the removed Codex SDK", () => {
    // package.json alone was not enough. bridges/codex-bridge/bun.lock kept
    // resolving @openai/codex-sdk (and its ~100MB platform binaries) for three
    // upgrades after ADR 0001 removed the dependency, because no test read a
    // lockfile. That file ships: .dockerignore does not exclude bun.lock and the
    // image `mv`s the bridge to /opt/codex-bridge, leaving a lockfile with no
    // workspace root above it, where `bun install` would resurrect the second
    // execution path at a version that no longer matches the pin.
    for (const lockfile of lockfilePaths()) {
      expect(read(lockfile), `${lockfile} still resolves @openai/codex-sdk`).not.toContain(
        "@openai/codex-sdk",
      );
    }
  });

  test.each(["dependencies", "devDependencies"] as const)(
    "every nested lockfile agrees with its own package.json %s",
    (section) => {
      // A nested lockfile is only safe while it describes the package next to it.
      // Once it drifts it is a lie that survives every package.json-only check.
      for (const lockfile of lockfilePaths()) {
        if (lockfile === "bun.lock") continue;
        const packageRel = lockfile.replace(/bun\.lock$/, "package.json");
        const manifest = JSON.parse(read(packageRel)) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const locked = lockfileRootDependencies(lockfile, section);

        expect(locked, `${lockfile} ${section} disagrees with ${packageRel}`).toEqual(
          externalDependencies(manifest[section] ?? {}),
        );
      }
    },
  );

  test("root lockfile workspace versions agree with their package manifests", () => {
    // Bun rewrites stale workspace metadata as soon as a validation command
    // resolves the install. That turns a previously clean build worktree dirty
    // and prevents the review package from being anchored to a commit.
    const lock = Bun.JSONC.parse(read("bun.lock")) as {
      workspaces?: Record<string, { version?: string }>;
    };

    for (const manifestPath of packageManifestPaths()) {
      if (manifestPath === "package.json") continue;
      const workspacePath = manifestPath.replace(/\/package\.json$/, "");
      const manifest = JSON.parse(read(manifestPath)) as { version?: string };

      expect(
        lock.workspaces?.[workspacePath]?.version,
        `bun.lock workspace ${workspacePath} disagrees with ${manifestPath}`,
      ).toBe(manifest.version);
    }
  });

  test("every workspace manifest carries the root version", () => {
    // Electron reports the root manifest's version to the backend, while the
    // settings debug tab falls back to the version compiled into the web
    // bundle whenever the backend has none. A partial bump leaves those two
    // disagreeing and shows a stale version wherever the fallback is all there
    // is: development runs and the standalone backend.
    const rootVersion = (JSON.parse(read("package.json")) as { version?: string }).version;
    expect(rootVersion).toMatch(/^\d+\.\d+\.\d+/);

    for (const manifestPath of packageManifestPaths()) {
      const manifest = JSON.parse(read(manifestPath)) as { version?: string };
      expect(manifest.version, `${manifestPath} disagrees with the root package.json`).toBe(
        rootVersion,
      );
    }
  });

  test("Codex: config/codex-version.json is the single source of truth for every pin", () => {
    // The app-server binary and the generated protocol bindings are only valid
    // as a matched pair, so every place that names a Codex version has to agree
    // with this one file.
    const config = JSON.parse(read("config/codex-version.json")) as {
      version: string;
      appServerProtocol: { generatedFrom: string; outputDir: string };
    };

    expect(config.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(config.appServerProtocol.generatedFrom).toBe(config.version);
    expect(config.appServerProtocol.outputDir).toBe(
      "bridges/codex-bridge/src/app-server/generated",
    );
    expect(getDockerfileArg("CODEX_CLI_VERSION")).toBe(config.version);
    expect<string>(PINNED_TOOLCHAIN_VERSIONS.codex).toBe(config.version);
  });

  test("Codex: committed app-server protocol manifest matches the pinned version", () => {
    // A full regeneration needs the pinned binary, which normal CI does not
    // have. This cheap check still catches the common failure: bumping the
    // version without regenerating the bindings.
    const config = JSON.parse(read("config/codex-version.json")) as {
      version: string;
      appServerProtocol: { outputDir: string };
    };
    const manifest = JSON.parse(
      read(join(config.appServerProtocol.outputDir, "protocol-manifest.json")),
    ) as {
      codexVersion: string;
      typescriptDigest: string;
      schemaDigest: string;
      typescriptFileCount: number;
      schemaFileCount: number;
      clientRequestMethods: string[];
      serverNotificationMethods: string[];
      serverRequestMethods: string[];
    };

    expect(manifest.codexVersion).toBe(config.version);
    expect(manifest.typescriptDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(manifest.schemaDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(manifest.typescriptFileCount).toBeGreaterThan(0);
    expect(manifest.schemaFileCount).toBeGreaterThan(0);

    // Every method the bridge depends on must exist in the pinned protocol.
    // These are the exact methods bridges/codex-bridge/src/app-server calls.
    for (const method of [
      "initialize",
      "thread/start",
      "thread/resume",
      "thread/read",
      "thread/list",
      "thread/unsubscribe",
      "thread/name/set",
      "turn/start",
      "turn/interrupt",
      "model/list",
    ]) {
      expect(manifest.clientRequestMethods).toContain(method);
    }
    for (const method of [
      "thread/started",
      "turn/started",
      "turn/completed",
      "item/started",
      "item/completed",
      "item/agentMessage/delta",
      "item/commandExecution/outputDelta",
      "item/fileChange/patchUpdated",
      "error",
    ]) {
      expect(manifest.serverNotificationMethods).toContain(method);
    }
    // The router must stay exhaustive over this union.
    expect(manifest.serverRequestMethods.length).toBeGreaterThan(0);
  });

  test("Pi: the container downloads the same release the manifest pins", () => {
    const dockerfile = readFileSync("docker/Dockerfile", "utf8");
    // Digest agreement with the manifest is checked for every pinned-archive
    // agent by `every shipped agent, uniformly`. What is Pi-specific, and
    // checked here, is the URL shape those digests belong to.
    expect(dockerfile).toContain(
      'curl -fsSL "https://github.com/earendil-works/pi/releases/download/v${PI_CLI_VERSION}/pi-linux-${PI_ARCH}.tar.gz"',
    );
    expect(dockerfile).toContain("ENV PI_CLI_PATH=/usr/local/bin/pi");
    expect(dockerfile).toContain('&& "$PI_CLI_PATH" --version');
  });

  test("Codex: managed manifest and download script share one release base", () => {
    expect(CODEX_RELEASE_BASE).toBe(
      `https://github.com/openai/codex/releases/download/rust-v${PINNED_TOOLCHAIN_VERSIONS.codex}`,
    );
    for (const artifact of PINNED_TOOLCHAIN_ARTIFACTS.filter((entry) => entry.name === "codex")) {
      expect(artifact.archive.url.startsWith(`${CODEX_RELEASE_BASE}/`)).toBe(true);
    }
  });

  // The three tests below assert URL *shape*, which nothing else does.
  // `every managed artifact URL carries its own pinned version` only checks
  // that the version string appears somewhere in the URL, so a manifest
  // pointing at the wrong org, the wrong asset name or the wrong archive
  // format still passes it: the size and digest beside it would agree with
  // each other, and the installer would verify and install the wrong release.
  // They previously lived inside tests that also asserted properties of
  // `scripts/download-opencode.sh` and `scripts/download-claude.sh`; when the
  // shell downloaders were replaced by `scripts/download-agent.ts` those tests
  // were deleted whole, taking the manifest halves with them.

  test("OpenCode: no package depends on the retired 1.x SDK", () => {
    // The backend's OpenCode 2.x client is its own (`apps/backend/src/core/opencode2/`).
    // The 1.x SDK, its patch and its patch registration went with the 1.x provider.
    const manifests = [
      "package.json",
      ...["apps", "bridges", "packages"].flatMap((group) =>
        readdirSync(join(repoRoot, group))
          .map((name) => `${group}/${name}/package.json`)
          .filter((file) => existsSync(join(repoRoot, file))),
      ),
    ];
    for (const file of manifests) {
      const pkg = JSON.parse(read(file)) as Record<string, Record<string, string> | undefined>;
      for (const field of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
      ]) {
        expect(pkg[field]?.["@opencode-ai/sdk"], `${file} ${field}`).toBeUndefined();
      }
      expect(
        Object.keys(pkg.patchedDependencies ?? {}).filter((key) =>
          key.startsWith("@opencode-ai/sdk@"),
        ),
        file,
      ).toEqual([]);
    }
    expect(
      readdirSync(join(repoRoot, "patches")).filter((file) =>
        file.startsWith("@opencode-ai%2Fsdk@"),
      ),
    ).toEqual([]);
    for (const lockfile of ["bun.lock", "bridges/claude-bridge/bun.lock"]) {
      expect(read(lockfile), lockfile).not.toContain('"@opencode-ai/sdk');
    }
  });

  test("Cursor: the diagnostic seam patch matches the SDK pin and lockfile", () => {
    const version = expectExactVersion("bridges/cursor-bridge/package.json", "@cursor/sdk");
    const key = `@cursor/sdk@${version}`;
    const path = `patches/@cursor%2Fsdk@${version}.patch`;
    for (const file of ["package.json", "bun.lock"]) {
      const manifest = Bun.JSONC.parse(read(file)) as {
        patchedDependencies: Record<string, string>;
      };
      expect(
        Object.keys(manifest.patchedDependencies).filter((name) => name.startsWith("@cursor/sdk@")),
      ).toEqual([key]);
      expect(manifest.patchedDependencies[key]).toBe(path);
    }
    expect(read(path)).toContain("__orkestratorDiagnosticsV1");
    expect(
      readdirSync(join(repoRoot, "patches")).filter((name) => name.startsWith("@cursor%2Fsdk@")),
    ).toEqual([path.slice("patches/".length)]);
    expect(lockfileResolvedVersion("bun.lock", "@cursor/sdk")).toBe(version);
  });

  test("Claude: every managed artifact URL is the pinned npm tarball for its platform", () => {
    // Claude is fetched from the registry rather than a release page, so the
    // URL encodes the platform package name twice and the version once. All
    // three have to agree or the download is another platform's build.
    const artifacts = PINNED_TOOLCHAIN_ARTIFACTS.filter((entry) => entry.name === "claude");
    expect(artifacts.length).toBe(4);
    for (const artifact of artifacts) {
      const pkg = `claude-code-${artifact.platform}-${artifact.architecture}`;
      expect(artifact.archive.url).toBe(
        `https://registry.npmjs.org/@anthropic-ai/${pkg}/-/${pkg}-${PINNED_TOOLCHAIN_VERSIONS.claude}.tgz`,
      );
      // npm tarballs root everything under `package/`.
      expect(artifact.archive.entryPath).toBe("package/claude");
      expect(artifact.archive.format).toBe("tar.gz");
    }
  });

  test("OpenCode 2.x: every managed artifact is the pinned npm tarball, installed as opencode2", () => {
    // 2.x is fetched from `@opencode/cli-<target>`. It keeps the activation
    // name it had beside 1.x, `opencode2`, so installed toolchain directories
    // stay where they are, and is never activated as `opencode`: that name on
    // PATH is the user's own install.
    const artifacts = PINNED_TOOLCHAIN_ARTIFACTS.filter((entry) => entry.name === "opencode2");
    expect(artifacts.length).toBe(4);
    for (const artifact of artifacts) {
      const pkg = `cli-${artifact.platform}-${artifact.architecture}`;
      expect(artifact.archive.url).toBe(
        `https://registry.npmjs.org/@opencode/${pkg}/-/${pkg}-${PINNED_TOOLCHAIN_VERSIONS.opencode2}.tgz`,
      );
      expect(artifact.archive.allowedHosts).toEqual(["registry.npmjs.org"]);
      expect(artifact.archive.entryPath).toBe("package/bin/opencode");
      expect(artifact.archive.format).toBe("tar.gz");
      expect(artifact.executable.fileName).toBe("opencode2");
      expect(artifact.activationAliases ?? []).not.toContain("opencode");
    }
    expect(PINNED_TOOLCHAIN_VERSIONS.opencode2).toMatch(/^2\./);
    // OpenCode 1.x is retired: nothing pins or downloads it.
    expect(Object.keys(PINNED_TOOLCHAIN_VERSIONS)).not.toContain("opencode");
    expect(PINNED_TOOLCHAIN_ARTIFACTS.some(({ name }) => (name as string) === "opencode")).toBe(
      false,
    );
  });

  test("OpenCode 2.x belongs to the opencode platform and is not a platform itself", () => {
    expect(agentPlatformForToolchain("opencode2")).toBe("opencode");
    expect(agentToolchainsForPlatform("opencode")).toEqual(["opencode2"]);
    expect(agentToolchainsForPlatform("opencode2")).toEqual([]);
    expect<readonly string[]>(AGENT_PLATFORMS).not.toContain("opencode2");
    // Every other agent toolchain is its own platform's only binary.
    for (const name of Object.keys(PINNED_TOOLCHAIN_VERSIONS)) {
      if (name === "opencode2") continue;
      expect(agentPlatformForToolchain(name)).toBe(name);
      expect<readonly string[]>(AGENT_PLATFORMS).toContain(name);
    }
    // The renderer's copy of this mapping, which Settings' Install button reads.
    for (const platform of AGENT_PLATFORMS) {
      const tool = AGENT_PLATFORM_TOOLS[platform];
      expect<readonly string[]>(agentToolchainsForPlatform(platform)).toEqual(tool ? [tool] : []);
    }
  });

  test("Codex: every managed platform ships the code-mode host next to codex", () => {
    // Codex spawns `codex-code-mode-host` from its own directory for every
    // code-mode turn. 0.147.0 shipped without it, which made every model that
    // defaults to code mode fail with "failed to spawn code-mode host".
    // The downloader installs companions generically from the manifest, so what
    // is left to assert is that the manifest still declares this one and that
    // the image still ships it.
    expect(read("docker/Dockerfile")).toContain("-name codex-code-mode-host");

    const codexArtifacts = PINNED_TOOLCHAIN_ARTIFACTS.filter((entry) => entry.name === "codex");
    expect(codexArtifacts.length).toBe(4);
    for (const artifact of codexArtifacts) {
      const host = artifact.companions?.find(
        (companion) => companion.fileName === "codex-code-mode-host",
      );
      expect(
        host,
        `${artifact.platform}-${artifact.architecture} has no code-mode host`,
      ).toBeDefined();
      // The companion is a separate release asset, so nothing else guarantees
      // it was refreshed from the same release as the executable beside it.
      expect(host!.archive.url.startsWith(`${CODEX_RELEASE_BASE}/`)).toBe(true);
      expect(host!.archive.sha256).not.toBe(artifact.archive.sha256);
      expect(host!.executable.sha256).not.toBe(artifact.executable.sha256);
    }

    // Only `mise run verify:toolchains:live` can prove a digest matches the
    // release it names. Within the Codex release, every target and companion is
    // a distinct native asset, so duplicate digests identify a copied block.
    const digests = new Map<string, string>();
    for (const artifact of codexArtifacts) {
      const target = `${artifact.name}:${artifact.platform}:${artifact.architecture}`;
      const claim = (label: string, sha256: string) => {
        const existing = digests.get(sha256);
        expect(
          existing,
          `${label} reuses the SHA-256 already pinned by ${existing}`,
        ).toBeUndefined();
        digests.set(sha256, label);
      };
      claim(`${target} archive`, artifact.archive.sha256);
      claim(`${target} executable`, artifact.executable.sha256);
      for (const companion of artifact.companions ?? []) {
        claim(`${target} ${companion.fileName} archive`, companion.archive.sha256);
        claim(`${target} ${companion.fileName} executable`, companion.executable.sha256);
      }
    }

    // A companion asset name carries its own target, so a copied block that was
    // never retargeted downloads another platform's helper with this platform's
    // expectations and only fails at install time.
    for (const artifact of codexArtifacts) {
      const target = artifact.archive.entryPath.replace(/^codex-/, "");
      for (const companion of artifact.companions ?? []) {
        expect(companion.archive.url).toBe(
          `${CODEX_RELEASE_BASE}/${companion.fileName}-${target}.tar.gz`,
        );
        expect(companion.archive.entryPath).toBe(`${companion.fileName}-${target}`);
      }
    }
  });

  test("every managed artifact URL carries its own pinned version", () => {
    // Guards the failure mode where PINNED_TOOLCHAIN_VERSIONS, the Dockerfile and
    // the download scripts are all bumped but a URL keeps a stale version: the
    // stale binary's size and digest would still agree with each other, so the
    // installer would happily verify and install the wrong release.
    for (const artifact of PINNED_TOOLCHAIN_ARTIFACTS) {
      expect(artifact.version).toBe(PINNED_TOOL_VERSIONS[artifact.name]);
      expect(artifact.archive.url).toContain(artifact.version);
    }
  });

  test("gh is a support tool: pinned outside the agents and installed unmodified", () => {
    // The container image installs gh from the distribution, so it has no
    // Dockerfile pin and must not be mistaken for an agent.
    expect(Object.keys(PINNED_TOOLCHAIN_VERSIONS)).not.toContain("gh");
    const ghArtifacts = PINNED_TOOLCHAIN_ARTIFACTS.filter((artifact) => artifact.name === "gh");
    expect(ghArtifacts).toHaveLength(4);
    for (const artifact of ghArtifacts) {
      expect(artifact.version).toBe(PINNED_TOOL_VERSIONS.gh);
      expect(artifact.archive.url.startsWith(`${GH_RELEASE_BASE}/`)).toBe(true);
      expect(artifact.archive.entryPath).toMatch(
        /^gh_[\d.]+_(macOS|linux)_(arm64|amd64)\/bin\/gh$/,
      );
      // GitHub signs and notarizes the macOS binary; repairing it would replace that.
      expect(artifact.executable.repairInvalidMacSignature).toBeUndefined();
    }
  });

  test("every managed artifact allowlists the host it actually downloads from", () => {
    for (const artifact of PINNED_TOOLCHAIN_ARTIFACTS) {
      const { hostname, protocol } = new URL(artifact.archive.url);
      expect(protocol).toBe("https:");
      expect(artifact.archive.allowedHosts).toContain(hostname);
    }
  });

  test("only artifacts that are re-signed locally omit pinned installed digests", () => {
    // `repairInvalidMacSignature` re-signs the binary with the *local* codesign,
    // whose output is not reproducible across machines. Pinning a post-repair
    // digest in the manifest makes installation fail on any machine that
    // produces different bytes, which blocks app startup entirely. Those
    // artifacts must rely on the install record written at install time instead.
    for (const artifact of PINNED_TOOLCHAIN_ARTIFACTS) {
      const { repairInvalidMacSignature, installedSha256, installedSize } = artifact.executable;
      if (repairInvalidMacSignature) {
        expect(artifact.platform).toBe("darwin");
        expect(installedSha256).toBeUndefined();
        expect(installedSize).toBeUndefined();
      } else {
        expect(installedSha256 === undefined).toBe(installedSize === undefined);
      }
    }

    // Pi 0.85.0 ships binaries with invalid linker signatures. Both
    // architectures must opt into repair or installation fails before the
    // executable can be probed. (OpenCode 2.x's are validly signed.)
    for (const name of ["pi"] as const) {
      const darwinArtifacts = PINNED_TOOLCHAIN_ARTIFACTS.filter(
        (artifact) => artifact.name === name && artifact.platform === "darwin",
      );
      expect(darwinArtifacts).toHaveLength(2);
      for (const artifact of darwinArtifacts) {
        expect(artifact.executable.repairInvalidMacSignature).toBe(true);
      }
    }
  });

  test("Docker: the pinned CLI versions are what the image actually installs", () => {
    const dockerfile = read("docker/Dockerfile");
    const nodeVersion = dockerfile.match(/^ARG NODE_VERSION=(\d+\.\d+\.\d+)$/m)?.[1];

    expect(nodeVersion).toBeDefined();
    // Keep the security floor when updating the image runtime.
    expect(semver.satisfies(nodeVersion!, ">=26.15.0")).toBe(true);
    expect(dockerfile).toContain(
      'npm install -g "@anthropic-ai/claude-code@${CLAUDE_CLI_VERSION}"',
    );
    expect(dockerfile).toContain('npm install -g "@openai/codex@${CODEX_CLI_VERSION}"');
    expect(dockerfile).toMatch(/amd64\) GIT_DELTA_SHA=[a-f0-9]{64}/);
    expect(dockerfile).toMatch(/arm64\) GIT_DELTA_SHA=[a-f0-9]{64}/);
    // OpenCode 1.x is retired: no version, download or digest of it is left.
    expect(dockerfile).not.toContain("OPENCODE_CLI_VERSION");
    expect(dockerfile).not.toContain("OPENCODE_SHA=");
    expect(dockerfile).not.toContain("anomalyco/opencode/releases");
    expect(dockerfile).not.toContain("OPENCODE_CLI_PATH=");
    // The CLI paths the backend resolves at runtime.
    expect(dockerfile).toContain("ENV CLAUDE_CLI_PATH=/usr/local/share/npm-global/bin/claude");
    expect(dockerfile).toContain("ENV CODEX_CLI_PATH=/usr/local/share/npm-global/bin/codex");
    expect(dockerfile).toContain("/home/node/.opencode/bin");
    // A terminal's `opencode` is the root-owned wrapper around the 2.x binary,
    // proven to report the same version at build time.
    expect(dockerfile).toContain("COPY docker/opencode-cli.sh /opt/opencode/bin/opencode");
    expect(dockerfile).toContain(
      "ln -s /opt/opencode/bin/opencode /home/node/.opencode/bin/opencode",
    );
    expect(read("docker/opencode-cli.sh")).toContain('exec /opt/opencode/bin/opencode2 "$@"');
    expect(dockerfile).toContain('RUN "$CLAUDE_CLI_PATH" --version');
    expect(dockerfile).toContain('&& "$CODEX_CLI_PATH" --version');
    // OpenCode 2.x: the npm platform tarball, digest-checked, installed under
    // its own name, and proven runnable at build time.
    expect(dockerfile).toContain(
      "https://registry.npmjs.org/@opencode/cli-${OPENCODE2_TARGET}/-/cli-${OPENCODE2_TARGET}-${OPENCODE2_CLI_VERSION}.tgz",
    );
    expect(dockerfile).toMatch(/amd64\) OPENCODE2_TARGET=linux-x64; OPENCODE2_SHA=[a-f0-9]{64}/);
    expect(dockerfile).toMatch(/arm64\) OPENCODE2_TARGET=linux-arm64; OPENCODE2_SHA=[a-f0-9]{64}/);
    expect(dockerfile).toContain("printf '%s  %s\\n' \"$OPENCODE2_SHA\" /tmp/opencode2.tgz");
    expect(dockerfile).toContain("ENV OPENCODE2_CLI_PATH=/home/node/.opencode/bin/opencode2");
    expect(dockerfile).toContain('&& "$OPENCODE2_CLI_PATH" --version');
    // 2.x must not self-update past its pin.
    expect(dockerfile).toContain("ENV OPENCODE_DISABLE_AUTOUPDATE=1");
  });

  test("portable worker shares tool versions, both architecture digests and the system Bun link", () => {
    const worker = read("docker/portable/Dockerfile");
    for (const tool of ["GIT_DELTA", "STARSHIP", "MISE", "PLAYWRIGHT"]) {
      const arg = tool + "_VERSION";
      expect(worker.split("\n")).toContain(`ARG ${arg}=${getDockerfileArg(arg)}`);
      if (tool === "PLAYWRIGHT") continue;
      for (const arch of ["x64", "arm64"] as const) {
        const digest = getDockerfileArchitectureDigest(tool + "_SHA", arch);
        const branch = arch === "x64" ? "amd64" : arch;
        expect(worker).toMatch(new RegExp(`${branch}\\).* ${tool}_SHA=${digest} ;;`));
      }
    }
    expect(worker).toContain(
      `MISE_DATA_DIR=/usr/local/share/mise mise link bun@${getMiseToolVersion("bun")} /opt/bun`,
    );
  });

  test("portable worker's Playwright installer pins match the resolved Playwright release", () => {
    // install-playwright.sh hardcodes digests and browser paths that belong to
    // one Playwright release, so a bump that moves only PLAYWRIGHT_VERSION has
    // to fail here rather than in the multi-architecture publish build.
    const script = read("docker/portable/install-playwright.sh");
    const assignment = (name: string) => script.match(new RegExp(`^${name}=(\\S+)$`, "m"))?.[1];
    const pin = getDockerfileArg("PLAYWRIGHT_VERSION");
    expect(assignment("pinned_version")).toBe(pin);
    expect(script).toContain('if [ "$version" != "$pinned_version" ]; then');

    // The npm tarballs are checked against the sha512 integrity bun.lock
    // recorded for the same release.
    const lock = Bun.JSONC.parse(read("bun.lock")) as { packages: Record<string, unknown[]> };
    for (const name of ["playwright", "playwright-core"]) {
      const entry = lock.packages[name] ?? [];
      expect(entry[0]).toBe(`${name}@${pin}`);
      const integrity = entry[3];
      expect(typeof integrity === "string" && integrity.startsWith("sha512-")).toBe(true);
      const hex = Buffer.from((integrity as string).slice("sha512-".length), "base64").toString(
        "hex",
      );
      expect(script.split("\n")).toContain(`install_package ${name} ${hex}`);
    }

    // Browser paths come from the browsers.json of the playwright-core the
    // repo resolves at that same version.
    const core = dirname(Bun.resolveSync("playwright-core", join(repoRoot, "apps/backend")));
    expect(
      (JSON.parse(readFileSync(join(core, "package.json"), "utf8")) as { version: string }).version,
    ).toBe(pin);
    const browsers = (
      JSON.parse(readFileSync(join(core, "browsers.json"), "utf8")) as {
        browsers: { name: string; revision: string; browserVersion?: string }[];
      }
    ).browsers;
    const browser = (name: string) => browsers.find((b) => b.name === name);
    expect(assignment("chromium_version")).toBe(browser("chromium")?.browserVersion);
    expect(browser("chromium-headless-shell")?.browserVersion).toBe(
      browser("chromium")?.browserVersion,
    );
    expect(assignment("ffmpeg_revision")).toBe(browser("ffmpeg")?.revision);
    for (const path of [
      'archive "cft/$chromium_version/$platform/chrome-$platform.zip"',
      'archive "cft/$chromium_version/$platform/chrome-headless-shell-$platform.zip"',
      'archive "ffmpeg/$ffmpeg_revision/ffmpeg-$ffmpeg.zip"',
    ]) {
      expect(script).toContain(path);
    }
    for (const arch of ["amd64", "arm64"]) {
      const branch = script.match(new RegExp(`^  ${arch}\\)\\n([\\s\\S]*?);;`, "m"))?.[1] ?? "";
      for (const name of ["chrome_sha", "shell_sha", "ffmpeg_sha"]) {
        expect(branch).toMatch(new RegExp(`\\b${name}=[a-f0-9]{64}\\b`));
      }
    }
  });

  test("mise: Docker version and Linux checksums match the independent pin", () => {
    const config = JSON.parse(read("config/mise-version.json")) as {
      version: string;
      linux: { x64Sha256: string; arm64Sha256: string };
    };
    const dockerfile = read("docker/Dockerfile");

    expect(getDockerfileArg("MISE_VERSION")).toBe(config.version);
    expect(config.linux.x64Sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(config.linux.arm64Sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(dockerfile).toContain(`amd64) MISE_ARCH=x64; MISE_SHA=${config.linux.x64Sha256} ;;`);
    expect(dockerfile).toContain(`arm64) MISE_ARCH=arm64; MISE_SHA=${config.linux.arm64Sha256} ;;`);
  });

  test("Playwright: the container pin tracks the version the repo actually resolves", () => {
    // Browser revisions are tied to the Playwright package. Keep the complete
    // resolved version aligned so a lockfile update cannot leave the image on a
    // different package/browser manifest while this guard still passes.
    //
    // Compared against the lockfile, not the `^`/`~` range in package.json: the
    // range's floor stays put across a resolution bump, so asserting on it would
    // pass through exactly the drift this test exists to catch.
    const dockerfilePin = getDockerfileArg("PLAYWRIGHT_VERSION");
    const resolved = lockfileResolvedVersion("bun.lock", "playwright");

    expect(dockerfilePin).toMatch(/^\d+\.\d+\.\d+$/);
    expect(dockerfilePin).toBe(resolved);

    // `@playwright/test` drags in its own pinned `playwright`, so a split
    // between the two would silently resolve a second browser revision.
    expect(lockfileResolvedVersion("bun.lock", "@playwright/test")).toBe(resolved);
  });

  test("Artifact preview worker: npm lockfile, manifest, backend pin and base image agree", () => {
    // docker/artifact-preview-worker installs with `npm ci` from its own
    // package-lock.json (npm, because the image runs Node). It is not a second
    // Bun workspace lockfile; it only has to describe the package next to it
    // and the playwright-core the backend itself pins.
    const dir = "docker/artifact-preview-worker";
    const manifest = JSON.parse(read(`${dir}/package.json`)) as {
      dependencies: Record<string, string>;
    };
    const lock = JSON.parse(read(`${dir}/package-lock.json`)) as {
      lockfileVersion: number;
      packages: Record<string, { version?: string; integrity?: string; dependencies?: object }>;
    };
    const backend = JSON.parse(read("apps/backend/package.json")) as {
      dependencies: Record<string, string>;
    };
    const pin = backend.dependencies["playwright-core"] ?? "";
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.dependencies).toEqual({ "playwright-core": pin });
    expect(lock.packages[""]?.dependencies).toEqual(manifest.dependencies);
    expect(lock.packages["node_modules/playwright-core"]?.version).toBe(pin);
    expect(lock.packages["node_modules/playwright-core"]?.integrity).toMatch(/^sha512-/);
    expect(lockfileResolvedVersion("bun.lock", "playwright-core")).toBe(pin);
    const dockerfile = read(`${dir}/Dockerfile`);
    expect(dockerfile).toContain(`FROM mcr.microsoft.com/playwright:v${pin}-noble@sha256:`);
    expect(dockerfile).toMatch(/^RUN npm ci /m);
    expect(dockerfile).toMatch(/^COPY package\.json package-lock\.json/m);
  });

  test("Docker: Playwright ships a usable browser, and never branded Chrome", () => {
    // Every assertion below is about what the image *does*, so all of them read
    // the instruction stream. Matching the raw file would let a comment that
    // merely quotes one of these lines stand in for the instruction itself.
    const instructions = dockerfileInstructions();

    // Baked in because the restricted-network firewall is not a reliable path to
    // Playwright's CDN: a container that had to install its own browser on first
    // use would fail there.
    expect(instructions).toContain("ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright");
    expect(instructions).toContain("playwright install --with-deps chromium");
    // Both container users must be able to read the shared browser root, and
    // `node` must be able to add a browser to it.
    expect(instructions).toContain("chown -R node:node /ms-playwright");

    // `playwright install chrome` pulls Google's own package, which has no
    // linux/arm64 build — it would break the image build on Apple Silicon.
    expect(instructions).not.toMatch(/playwright install[^\n]*\bchrome\b/);
  });

  test("Docker: an agent CLI bump does not rebuild Chromium, Starship or mise", () => {
    // Every RUN after an ARG carries that ARG in its build cache key. With the
    // agent pins declared in one block above the browser, a bump of any CLI
    // rebuilt (and every host re-pulled) Chromium and every layer above it.
    // So each agent pin is declared after the rarely changing layers, and
    // after every earlier agent's install (network bytes 2026).
    const instructions = dockerfileInstructions();
    const finalStage = instructions.lastIndexOf("\nFROM ");
    const after = (needle: string) => instructions.indexOf(needle, finalStage);
    const rarelyChanging = [
      after("playwright install --with-deps chromium"),
      after("STARSHIP_TARBALL="),
      after("MISE_TARBALL="),
    ];
    for (const position of rarelyChanging) expect(position).toBeGreaterThan(finalStage);
    const lastRarelyChanging = Math.max(...rarelyChanging);
    for (const pins of Object.values(AGENT_PINS)) {
      const declared = instructions.indexOf(`\nARG ${pins.dockerArg}=`, finalStage);
      expect(declared, `ARG ${pins.dockerArg}`).toBeGreaterThan(lastRarelyChanging);
      // The ARG belongs to the next RUN: nothing but USER may sit between.
      const between = instructions
        .slice(declared, instructions.indexOf("\nRUN ", declared + 1))
        .split("\n")
        .slice(2)
        .filter((line) => line.trim() !== "");
      expect(
        between.every((line) => line.startsWith("USER ")),
        `ARG ${pins.dockerArg} is not declared directly before its install`,
      ).toBe(true);
    }
  });

  test("Docker: the Chromium launch check runs as `node` and as uid 0", () => {
    // Chromium will not start as uid 0 without --no-sandbox, which Playwright
    // supplies only because `chromiumSandbox` defaults to false. That makes the
    // root-terminal path a separate claim from the `node` path, and the image
    // build is the only place either is proven — so both must be exercised.
    const instructions = dockerfileInstructions();
    const verifyRuns = [
      ...instructions.matchAll(/node\s+\/usr\/local\/share\/verify-playwright\.cjs/g),
    ].map((match) => match.index);
    expect(verifyRuns).toHaveLength(2);

    // The two runs must straddle the USER switch; two checks as the same user
    // would satisfy the count above while proving only one identity.
    const [rootRun, nodeRun] = verifyRuns as [number, number];
    const rootUser = instructions.lastIndexOf("USER root", rootRun);
    const userNode = instructions.indexOf("USER node", rootRun);
    expect(rootUser).toBeGreaterThan(-1);
    expect(rootRun).toBeGreaterThan(rootUser);
    expect(userNode).toBeGreaterThan(rootRun);
    expect(nodeRun).toBeGreaterThan(userNode);

    // Default options only: an explicit `chromiumSandbox: true` or a hand-added
    // --no-sandbox would make the check stop resembling how an agent launches it.
    // Comments stripped for the same reason as the Dockerfile above: the script's
    // header explains why `chromiumSandbox` is left alone, and that prose must
    // not be what satisfies an assertion about the code.
    const script = read("docker/verify-playwright.cjs")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(script).toContain("chromium.launch()");
    expect(script).not.toContain("chromiumSandbox");
    expect(script).not.toContain("no-sandbox");
  });

  test("Docker: containers get a /dev/shm large enough for Chromium", () => {
    // Docker's 64MB default is well under what a Chromium renderer needs, and it
    // fails as a mid-run renderer crash rather than a launch error — invisible
    // until an agent loads a real page. `--ipc=host` is the other documented fix
    // but shares the host IPC namespace, so the mount size is what is asserted.
    // Without a memory budget the mount is the default below; under a budget
    // it is capped at half the limit, because shared memory is charged to it.
    const containers = read("apps/backend/src/core/commands/containers.ts");
    expect(containers).toMatch(/"--shm-size",\s*`\$\{sharedMemoryMiB\(/);
    const resources = read("apps/backend/src/core/containers/resources.ts");
    const size = resources.match(/DEFAULT_SHARED_MEMORY_MIB = (\d+);/);
    expect(size).not.toBeNull();
    expect(Number(size![1])).toBeGreaterThanOrEqual(512);
  });

  test("allowlists: one canonical default list, generated into the image fallback", () => {
    // The backend persists DEFAULT_ALLOWED_DOMAINS on a new install, the
    // renderer seeds its unloaded config from the same constant, and the
    // firewall's fallback (used when a container has no ALLOWED_DOMAINS) is a
    // committed file generated from it plus every platform's required hosts.
    expect(read(DEFAULT_ALLOWED_DOMAINS_FILE)).toBe(renderDefaultAllowedDomains());

    // No second copy of the list survives anywhere it used to live.
    expect(read("packages/protocol/src/app-config-defaults.ts")).toContain(
      "allowedDomains: [...DEFAULT_ALLOWED_DOMAINS],",
    );
    expect(read("apps/web/src/stores/configStore.ts")).toContain("createDefaultAppConfig");
    expect(read("apps/backend/src/core/storage/shared-config.ts")).toContain(
      "createDefaultAppConfig",
    );
    for (const rel of [
      "apps/web/src/stores/configStore.ts",
      "apps/backend/src/core/storage/shared-config.ts",
      "docker/init-firewall.sh",
      "docker/update-firewall.sh",
      "docker/firewall-domains.sh",
    ]) {
      expect({ rel, copy: read(rel).includes('"registry.npmjs.org"') }).toEqual({
        rel,
        copy: false,
      });
    }
    expect(read("docker/init-firewall.sh")).not.toContain("DOMAIN_ARRAY");
    expect(read("docker/Dockerfile")).toContain(
      "COPY docker/default-allowed-domains /usr/local/lib/orkestrator/default-allowed-domains",
    );

    // The hosts the image itself depends on being reachable.
    const miseConfig = JSON.parse(read("config/mise-version.json")) as {
      runtimeAllowedHosts: string[];
    };
    for (const host of [
      "github.com",
      "registry.npmjs.org",
      "cdn.playwright.dev",
      ...miseConfig.runtimeAllowedHosts,
    ]) {
      expect({ host, listed: DEFAULT_ALLOWED_DOMAINS.includes(host) }).toEqual({
        host,
        listed: true,
      });
    }
  });

  test("managed manifest covers every supported platform and architecture with immutable checksums", () => {
    const expected = new Set<string>();
    for (const platform of ["darwin", "linux"]) {
      for (const architecture of ["arm64", "x64"]) {
        for (const name of Object.keys(PINNED_TOOL_VERSIONS)) {
          expected.add(`${name}:${platform}:${architecture}`);
        }
      }
    }

    const actual = new Set(
      PINNED_TOOLCHAIN_ARTIFACTS.map((artifact) => {
        expect(artifact.archive.url).toMatch(/^https:\/\//);
        expect(artifact.archive.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(artifact.executable.sha256).toMatch(/^[a-f0-9]{64}$/);
        if (artifact.executable.installedSha256) {
          expect(artifact.executable.installedSha256).toMatch(/^[a-f0-9]{64}$/);
          expect(artifact.executable.installedSize).toBeGreaterThan(0);
        }
        if (artifact.archive.bundleIntegrity) {
          expect(artifact.archive.bundleIntegrity.sha256).toMatch(/^[a-f0-9]{64}$/);
          expect(artifact.archive.bundleIntegrity.fileCount).toBeGreaterThan(0);
          expect(artifact.archive.bundleIntegrity.totalSize).toBeGreaterThan(0);
        }
        expect(artifact.archive.size).toBeGreaterThan(0);
        expect(artifact.executable.size).toBeGreaterThan(0);
        expect(artifact.version).toBe(PINNED_TOOL_VERSIONS[artifact.name]);
        return `${artifact.name}:${artifact.platform}:${artifact.architecture}`;
      }),
    );

    expect(actual).toEqual(expected);
    expect(PINNED_TOOLCHAIN_ARTIFACTS).toHaveLength(expected.size);
  });

  test("no pinned checksum is shared between two different artifacts", () => {
    /**
     * Shape checks (`/^[a-f0-9]{64}$/`) cannot tell a real digest from a
     * plausible one, and nothing in CI downloads the releases: live verification
     * is `RUN_LIVE_TOOLCHAIN_ARTIFACTS=1 bun scripts/verify-toolchain-artifacts.ts`
     * (see `mise run verify:toolchains:live`), which is a manual step in the
     * upgrade guide.
     *
     * The realistic offline-detectable failure is a version bump that updates
     * every version string but re-uses one artifact's digest for another — a
     * copy-paste while filling in the twelve entries from `--emit` output.
     * Distinct binaries cannot share a digest or an exact byte count, so any
     * collision here is a manifest mistake, and it would otherwise sail through
     * the entire suite.
     */
    const values = PINNED_TOOLCHAIN_ARTIFACTS.map((artifact) => ({
      target: `${artifact.name}:${artifact.platform}:${artifact.architecture}`,
      values: [
        ["archive.url", artifact.archive.url],
        ["archive.sha256", artifact.archive.sha256],
        // Cursor's launcher script is intentionally byte-identical across
        // targets; its target-specific runtime files and containing archive
        // are pinned independently.
        ...(artifact.archive.bundleRoot
          ? []
          : [["executable.sha256", artifact.executable.sha256] as const]),
        ...(artifact.archive.bundleIntegrity
          ? [["archive.bundleIntegrity.sha256", artifact.archive.bundleIntegrity.sha256] as const]
          : []),
        ...(artifact.executable.installedSha256
          ? [["executable.installedSha256", artifact.executable.installedSha256] as const]
          : []),
      ] as Array<readonly [string, string]>,
    }));
    expect(findCrossArtifactIntegrityCollisions(values)).toEqual([]);

    // Regression: include the field independently from the lookup key. A copied
    // archive digest must collide with another artifact's executable digest.
    expect(
      findCrossArtifactIntegrityCollisions([
        { target: "first", values: [["archive.sha256", "same-digest"]] },
        { target: "second", values: [["executable.sha256", "same-digest"]] },
      ]),
    ).toEqual([
      {
        field: "executable.sha256",
        target: "second",
        collidesWith: "first",
        collidingField: "archive.sha256",
      },
    ]);

    // Sizes may legitimately repeat across fields of the same artifact, but two
    // different downloads having byte-identical archives would mean one URL
    // points at the wrong release.
    const archiveSizes = PINNED_TOOLCHAIN_ARTIFACTS.map((artifact) => artifact.archive.size);
    expect(new Set(archiveSizes).size).toBe(archiveSizes.length);
  });

  test("selects exactly one complete tool set for each supported target", () => {
    for (const platform of ["darwin", "linux"] as const) {
      for (const architecture of ["arm64", "x64"] as const) {
        const selected = pinnedToolchainArtifacts(platform, architecture);
        expect<string[]>(selected.map((artifact) => artifact.name).sort()).toEqual(
          Object.keys(PINNED_TOOL_VERSIONS).sort(),
        );
        expect(
          selected.every(
            (artifact) => artifact.platform === platform && artifact.architecture === architecture,
          ),
        ).toBe(true);
      }
    }
  });

  test("rejects unsupported toolchain platforms and architectures", () => {
    expect(() => pinnedToolchainArtifacts("win32", "x64")).toThrow(
      "Unsupported toolchain platform",
    );
    expect(() => pinnedToolchainArtifacts("darwin", "ia32")).toThrow(
      "Unsupported toolchain architecture",
    );
  });

  test("rejects incomplete or duplicate target manifests", () => {
    const darwinArm64 = pinnedToolchainArtifacts("darwin", "arm64");
    expect(darwinArm64).toHaveLength(Object.keys(PINNED_TOOL_VERSIONS).length);

    expect(() =>
      selectPinnedToolchainArtifacts(
        darwinArm64.filter((artifact) => artifact.name !== "claude"),
        "darwin",
        "arm64",
      ),
    ).toThrow("Pinned toolchain manifest is incomplete for darwin-arm64");

    expect(() =>
      selectPinnedToolchainArtifacts(
        [darwinArm64[0]!, darwinArm64[0]!, darwinArm64[1]!],
        "darwin",
        "arm64",
      ),
    ).toThrow("Pinned toolchain manifest is incomplete for darwin-arm64");
  });
});

describe("base image refresh check", () => {
  test("reads one consistent pinned base from the Dockerfile", async () => {
    const { pinnedBase } = await import("../../scripts/check-base-image-digest");
    const digest = `sha256:${"a".repeat(64)}`;
    expect(pinnedBase(`FROM img:1@${digest} AS build\nFROM img:1@${digest}\n`)).toEqual({
      image: "img:1",
      digest,
    });
    expect(pinnedBase(`FROM img:1@${digest}\nFROM img:1@sha256:${"b".repeat(64)}\n`)).toBeNull();
    expect(pinnedBase("FROM img:1\n")).toBeNull();
    expect(pinnedBase(read("docker/Dockerfile"))).not.toBeNull();
  });
});
