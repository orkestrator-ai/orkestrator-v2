/**
 * The agent CLIs. Each is installed only when its agent platform is enabled
 * (see `agentPlatformForToolchain`), and the container image carries the same
 * versions (see `tests/unit/version-drift.test.ts`).
 *
 * `opencode2` is OpenCode 2.x, the `opencode` platform's only binary. The
 * name is the toolchain's, not a platform's: it kept the name it had while it
 * was installed beside OpenCode 1.x, so installed toolchain directories stay
 * where they are.
 */
export const PINNED_TOOLCHAIN_VERSIONS = {
  claude: "2.1.341",
  codex: "0.177.1",
  grok: "1.0.106",
  opencode2: "2.5.1",
  pi: "1.9.1",
  antigravity: "1.5.29",
} as const;

/**
 * Host tools installed for every profile, whichever agent platforms are
 * enabled. They are not agents: nothing selects them in the platform picker,
 * and the container image installs its own copies from the distribution.
 *
 * - `gh` backs PR detection, reviews and GitHub cloning. The managed copy is
 *   preferred for those calls and sign-in; a host `gh` on PATH is used when
 *   the managed copy is unavailable.
 */
export const PINNED_SUPPORT_TOOL_VERSIONS = {
  gh: "2.107.0",
} as const;

export type AgentToolchainName = keyof typeof PINNED_TOOLCHAIN_VERSIONS;
export type SupportToolName = keyof typeof PINNED_SUPPORT_TOOL_VERSIONS;
export type ToolchainName = AgentToolchainName | SupportToolName;

/** Every pinned tool, agents and support tools alike. */
export const PINNED_TOOL_VERSIONS: Readonly<Record<ToolchainName, string>> = {
  ...PINNED_TOOLCHAIN_VERSIONS,
  ...PINNED_SUPPORT_TOOL_VERSIONS,
};

export function isToolchainName(value: string): value is ToolchainName {
  return Object.hasOwn(PINNED_TOOL_VERSIONS, value);
}

export function isSupportToolName(value: string): value is SupportToolName {
  return Object.hasOwn(PINNED_SUPPORT_TOOL_VERSIONS, value);
}

/**
 * Agent toolchains whose name is not an agent platform id, with the platform
 * that installs them. Every other agent toolchain is named after its platform.
 */
const TOOLCHAIN_PLATFORM_OVERRIDES: Readonly<Partial<Record<AgentToolchainName, string>>> = {
  opencode2: "opencode",
};

/**
 * The agent platform whose selection installs this tool.
 *
 * Toolchain names and agent platform ids used to coincide, and the selection
 * filters compared them directly. OpenCode's binary is named `opencode2`, so
 * every such filter goes through this instead: enabling `opencode` installs
 * `opencode2`. Support tools and unknown names map to themselves; no platform
 * has their id.
 */
export function agentPlatformForToolchain(name: string): string {
  return Object.hasOwn(TOOLCHAIN_PLATFORM_OVERRIDES, name)
    ? TOOLCHAIN_PLATFORM_OVERRIDES[name as AgentToolchainName]!
    : name;
}

/** The agent toolchains a platform installs, in manifest order; empty for SDK-only platforms. */
export function agentToolchainsForPlatform(platform: string): AgentToolchainName[] {
  return (Object.keys(PINNED_TOOLCHAIN_VERSIONS) as AgentToolchainName[]).filter(
    (name) => agentPlatformForToolchain(name) === platform,
  );
}
export type ToolchainPlatform = "darwin" | "linux";
export type ToolchainArchitecture = "arm64" | "x64";
/**
 * - `tar.gz` and `zip` hold the executable at `entryPath`.
 * - `gz` is the executable itself as one gzip member (`entryPath` is empty).
 * - `raw` is the executable itself, uncompressed (`entryPath` is empty).
 */
export type ToolchainArchiveFormat = "tar.gz" | "zip" | "gz" | "raw";

type InstalledExecutableIntegrity =
  | {
      installedSize: number;
      installedSha256: string;
    }
  | {
      installedSize?: undefined;
      installedSha256?: undefined;
    };

export type ToolchainArchive = {
  format: ToolchainArchiveFormat;
  url: string;
  entryPath: string;
  /** Extract every regular file below this prefix, stripping the prefix. */
  bundleRoot?: string;
  /** Runtime files the launcher needs, pinned for cache revalidation. */
  bundleFiles?: readonly { path: string; size: number; sha256: string }[];
  /**
   * Integrity root for a complete launcher bundle. Every regular file below
   * `bundleRoot`, except the separately pinned launcher, is extracted and
   * included in this deterministic tree digest. Use this when the runtime can
   * load chunks or native modules dynamically and cannot be reduced to a small
   * fixed `bundleFiles` allowlist.
   */
  bundleIntegrity?: { fileCount: number; totalSize: number; sha256: string };
  size: number;
  sha256: string;
  allowedHosts: readonly string[];
};

/**
 * A second executable that the primary executable spawns from its own
 * directory. It is installed next to the primary one and activated under the
 * same generated `bin` directory, so the primary tool finds it whether it
 * resolves siblings from the activation symlink or from the version directory.
 *
 * Companions are never probed with `--version`: they are helper processes with
 * their own protocols, not CLIs.
 */
export type ToolchainCompanion = {
  fileName: string;
  archive: ToolchainArchive;
  executable: {
    size: number;
    sha256: string;
  };
};

export type ToolchainArtifact = {
  name: ToolchainName;
  version: string;
  platform: ToolchainPlatform;
  architecture: ToolchainArchitecture;
  archive: ToolchainArchive;
  /** Additional unambiguous command names exposed in the activation directory. */
  activationAliases?: readonly string[];
  companions?: readonly ToolchainCompanion[];
  executable: {
    fileName: ToolchainName;
    /** Size and digest of the executable exactly as published upstream. */
    size: number;
    sha256: string;
    /**
     * Size and digest of the executable as it sits on disk after installation,
     * for artifacts whose on-disk bytes are still byte-identical to the upstream
     * download. Omit for artifacts that set `repairInvalidMacSignature`: the
     * ad-hoc re-signature is produced by the local `codesign`, so its output is
     * not reproducible across machines and must not be pinned here. Those
     * artifacts retain a read-only, manifest-pinned copy of the upstream bytes
     * and regenerate the locally signed executable from it on every startup.
     * See `manager.ts`.
     */
    repairInvalidMacSignature?: boolean;
    /** Script launchers whose signed runtime lives beside them in a bundle. */
    skipMacSignatureVerification?: boolean;
  } & InstalledExecutableIntegrity;
};

const GITHUB_RELEASE_HOSTS = [
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
] as const;
const NPM_REGISTRY_HOSTS = ["registry.npmjs.org"] as const;
const GROK_DOWNLOAD_HOSTS = ["x.ai", "storage.googleapis.com", "storage.cloud.google.com"] as const;

// Release bases are derived from PINNED_TOOLCHAIN_VERSIONS so a version bump
// cannot leave a stale version behind in a URL. This file is the only place
// these URLs are built: `scripts/download-agent.ts` reads them from here rather
// than reconstructing them, which is what the three shell downloaders used to
// do and what needed drift tests to police.
export const CODEX_RELEASE_BASE =
  `https://github.com/openai/codex/releases/download/rust-v${PINNED_TOOLCHAIN_VERSIONS.codex}` as const;
export const PI_RELEASE_BASE =
  `https://github.com/earendil-works/pi/releases/download/v${PINNED_TOOLCHAIN_VERSIONS.pi}` as const;
export const ANTIGRAVITY_RELEASE_BASE =
  `https://github.com/google-antigravity/antigravity-cli/releases/download/${PINNED_TOOLCHAIN_VERSIONS.antigravity}` as const;
export const GH_RELEASE_BASE =
  `https://github.com/cli/cli/releases/download/v${PINNED_SUPPORT_TOOL_VERSIONS.gh}` as const;

/**
 * Google's official Antigravity CLI release (`google-antigravity/antigravity-cli`
 * on GitHub). Each archive holds one `antigravity` executable; `agy` is the
 * documented command name, so it is exposed as an activation alias. Digests
 * were computed from the 1.5.29 release assets, whose published `sha256`
 * digests the archive values match.
 */
function antigravityArtifact(
  platform: ToolchainPlatform,
  architecture: ToolchainArchitecture,
  asset: string,
  archive: { size: number; sha256: string },
  executable: { size: number; sha256: string },
): ToolchainArtifact {
  return {
    name: "antigravity",
    version: PINNED_TOOLCHAIN_VERSIONS.antigravity,
    platform,
    architecture,
    archive: {
      format: "tar.gz",
      url: `${ANTIGRAVITY_RELEASE_BASE}/agy_cli_${asset}.tar.gz`,
      entryPath: "antigravity",
      size: archive.size,
      sha256: archive.sha256,
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    activationAliases: ["agy"],
    executable: { fileName: "antigravity", size: executable.size, sha256: executable.sha256 },
  };
}

export const CODEX_CODE_MODE_HOST_FILE_NAME = "codex-code-mode-host";

/**
 * Codex 0.147 runs code mode inside a separate `codex-code-mode-host` process
 * that it spawns from the directory it was launched from. Shipping `codex`
 * alone makes every code-mode turn fail with
 * `failed to spawn code-mode host …: No such file or directory`, which is how
 * the whole model family that defaults to code mode became unusable.
 */
function codexCodeModeHost(
  target: string,
  archive: { size: number; sha256: string },
  executable: { size: number; sha256: string },
): ToolchainCompanion {
  return {
    fileName: CODEX_CODE_MODE_HOST_FILE_NAME,
    archive: {
      format: "tar.gz",
      url: `${CODEX_RELEASE_BASE}/${CODEX_CODE_MODE_HOST_FILE_NAME}-${target}.tar.gz`,
      entryPath: `${CODEX_CODE_MODE_HOST_FILE_NAME}-${target}`,
      size: archive.size,
      sha256: archive.sha256,
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable,
  };
}

/**
 * GitHub publishes `gh` as a signed and notarized binary inside a versioned
 * folder, so it installs byte-for-byte with no signature repair. The digests
 * were checked against the release's `gh_<version>_checksums.txt`.
 */
function ghArtifact(
  platform: ToolchainPlatform,
  architecture: ToolchainArchitecture,
  archive: { size: number; sha256: string },
  executable: { size: number; sha256: string },
): ToolchainArtifact {
  const version = PINNED_SUPPORT_TOOL_VERSIONS.gh;
  const target = `${platform === "darwin" ? "macOS" : "linux"}_${architecture === "x64" ? "amd64" : "arm64"}`;
  const folder = `gh_${version}_${target}`;
  return {
    name: "gh",
    version,
    platform,
    architecture,
    archive: {
      format: platform === "darwin" ? "zip" : "tar.gz",
      url: `${GH_RELEASE_BASE}/${folder}.${platform === "darwin" ? "zip" : "tar.gz"}`,
      entryPath: `${folder}/bin/gh`,
      size: archive.size,
      sha256: archive.sha256,
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: { fileName: "gh", ...executable },
  };
}

function claudeArchiveUrl(target: string): string {
  const pkg = `claude-code-${target}`;
  return `https://registry.npmjs.org/@anthropic-ai/${pkg}/-/${pkg}-${PINNED_TOOLCHAIN_VERSIONS.claude}.tgz`;
}

/**
 * OpenCode 2.x publishes each platform's native binary as its own npm package
 * (`@opencode/cli-<target>`, the optional dependencies of `@opencode/cli`),
 * with the executable at `package/bin/opencode`. It is installed as
 * `opencode2`, the name it had beside OpenCode 1.x. These are the glibc
 * builds; upstream also publishes `-musl` and `-baseline` variants, which
 * nothing here uses.
 *
 * The darwin binaries are published with a valid signature, so they need no
 * local re-signing.
 */
function openCode2Artifact(
  platform: ToolchainPlatform,
  architecture: ToolchainArchitecture,
  archive: { size: number; sha256: string },
  executable: { size: number; sha256: string },
): ToolchainArtifact {
  const version = PINNED_TOOLCHAIN_VERSIONS.opencode2;
  const pkg = `cli-${platform}-${architecture}`;
  return {
    name: "opencode2",
    version,
    platform,
    architecture,
    archive: {
      format: "tar.gz",
      url: `https://registry.npmjs.org/@opencode/${pkg}/-/${pkg}-${version}.tgz`,
      entryPath: "package/bin/opencode",
      size: archive.size,
      sha256: archive.sha256,
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: { fileName: "opencode2", ...executable },
  };
}

export const PINNED_TOOLCHAIN_ARTIFACTS: readonly ToolchainArtifact[] = [
  {
    name: "codex",
    version: PINNED_TOOLCHAIN_VERSIONS.codex,
    platform: "darwin",
    architecture: "arm64",
    archive: {
      format: "tar.gz",
      url: `${CODEX_RELEASE_BASE}/codex-aarch64-apple-darwin.tar.gz`,
      entryPath: "codex-aarch64-apple-darwin",
      size: 114_972_377,
      sha256: "fa0640e9c260af6d9165c773e521c1644d62b9a922eed4c3d4604ba97b9dbc7c",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "aarch64-apple-darwin",
        {
          size: 21_049_063,
          sha256: "c9e3fd6ac5d3c0be745680dfeb396dc8ee031296659b49a7bc626da46eefdae8",
        },
        {
          size: 59_679_408,
          sha256: "7b8a39001b59bf3f841420526b0ea403571ee00be43b600a06b7af9e914f4f5c",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 286_834_592,
      sha256: "fc5f968354111f6318ab7efacac8562c464e9bbf0ea5610a10a88b71a56b2989",
    },
  },
  {
    name: "codex",
    version: PINNED_TOOLCHAIN_VERSIONS.codex,
    platform: "darwin",
    architecture: "x64",
    archive: {
      format: "tar.gz",
      url: `${CODEX_RELEASE_BASE}/codex-x86_64-apple-darwin.tar.gz`,
      entryPath: "codex-x86_64-apple-darwin",
      size: 124_764_440,
      sha256: "322e7f28d9578c0157a680584d4b0b0d6d53985159e85126a901121d2878f3ff",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "x86_64-apple-darwin",
        {
          size: 22_645_344,
          sha256: "a495d9e4b91f4e95578d2f912a1b7726de7934b9d66626e50a990e2f634647a0",
        },
        {
          size: 62_405_328,
          sha256: "c3ac2fbe416ea503362cd96ea3d8020ac07c881c80b6b5b1e66ac32b5322a0ae",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 307_067_424,
      sha256: "e0729dcbe244195fe7d6152db5276f3397a918e3879f775ca8fc1a40fb9d7883",
    },
  },
  {
    name: "codex",
    version: PINNED_TOOLCHAIN_VERSIONS.codex,
    platform: "linux",
    architecture: "arm64",
    archive: {
      format: "tar.gz",
      url: `${CODEX_RELEASE_BASE}/codex-aarch64-unknown-linux-musl.tar.gz`,
      entryPath: "codex-aarch64-unknown-linux-musl",
      size: 121_828_735,
      sha256: "e62e2d1610d6d98aed7885e88f7042f9d77f94dcd4dbf44f6fde35b9ebd58186",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "aarch64-unknown-linux-musl",
        {
          size: 23_442_316,
          sha256: "01f0e5dd1dbe0468f259d9069e2cef024edfbc7c0ff1f6bc88469b93b6673b05",
        },
        {
          size: 61_925_720,
          sha256: "416e39c521e448107f21d1c8c6264f95dd746faee868260dff133989f9fc430b",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 296_823_840,
      sha256: "c8d97fa26b48408d81bf4ec6b942010de8e0eedd6f6827426ad42d28d334cafb",
    },
  },
  {
    name: "codex",
    version: PINNED_TOOLCHAIN_VERSIONS.codex,
    platform: "linux",
    architecture: "x64",
    archive: {
      format: "tar.gz",
      url: `${CODEX_RELEASE_BASE}/codex-x86_64-unknown-linux-musl.tar.gz`,
      entryPath: "codex-x86_64-unknown-linux-musl",
      size: 120_021_521,
      sha256: "0304e5c3ff83b47a2aa6ba64799b9c5fcbb94ade19c6129afa10b64900e154d5",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "x86_64-unknown-linux-musl",
        {
          size: 23_140_780,
          sha256: "bb7b732c395abb83a985245cd522b42d4c21bbbf6a8efdf236137d211eb6b135",
        },
        {
          size: 58_927_640,
          sha256: "c44160dedf11941afb996a4d320058faf6eb5635d62ac74421f2ca1fb6286871",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 300_382_776,
      sha256: "601d7a778446c76f8d1df3521d5a72b4a302fd758785f07d533e6ae185230b40",
    },
  },
  openCode2Artifact(
    "darwin",
    "arm64",
    {
      size: 118_247_088,
      sha256: "fec6baef922b37ce0e6f9b8bc01fa15a745091ac4ca780d2edde19173070ea47",
    },
    {
      size: 237_783_808,
      sha256: "4f257ba99f62159f66a449b3142b094789a65b24cdfc6954aecb4d707dd3bd05",
    },
  ),
  openCode2Artifact(
    "darwin",
    "x64",
    {
      size: 118_510_321,
      sha256: "923c53f35fdad4338743ebe688d6d32e6e1483d41d6f92c7d2d35916446fc86d",
    },
    {
      size: 240_914_528,
      sha256: "2597d42cb7b5397ffa2616a1ddc169574b187d5bdc4aa8319d8f257ff3afb4d8",
    },
  ),
  openCode2Artifact(
    "linux",
    "arm64",
    {
      size: 131_421_417,
      sha256: "c9d41425539eb25d55270ef97ab8ea24275f533d34d2eb08ce7101fb41207b14",
    },
    {
      size: 267_832_312,
      sha256: "4b96d3cd2390ee0479eb9214510a3885b144f7d61f25cbfe913afa12bb58efd3",
    },
  ),
  openCode2Artifact(
    "linux",
    "x64",
    {
      size: 133_651_831,
      sha256: "1619d2272a1431b2fe3404a630d916b358979af24de908b1edf01048f849e308",
    },
    {
      size: 274_344_112,
      sha256: "68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b",
    },
  ),
  {
    name: "claude",
    version: PINNED_TOOLCHAIN_VERSIONS.claude,
    platform: "darwin",
    architecture: "arm64",
    archive: {
      format: "tar.gz",
      url: claudeArchiveUrl("darwin-arm64"),
      entryPath: "package/claude",
      size: 147_104_525,
      sha256: "8bb802ed31d1dc6bd1cd7836ef0ad52b817560e56ad350426d73a1c3273bd299",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 313_691_088,
      sha256: "d8764aa714ef64a5b11dfc56015586a1c93f9d013444c721a86d9bc8b1fbebcd",
    },
  },
  {
    name: "claude",
    version: PINNED_TOOLCHAIN_VERSIONS.claude,
    platform: "darwin",
    architecture: "x64",
    archive: {
      format: "tar.gz",
      url: claudeArchiveUrl("darwin-x64"),
      entryPath: "package/claude",
      size: 146_392_603,
      sha256: "cfebdc4e5378741cab774a49bf65684323dbeafac756afe40b2cbb4deaac1391",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 293_514_224,
      sha256: "d2977486f82fc6ae92767a0858195e8cac62b68f21d83824f79ede195cd22f33",
    },
  },
  {
    name: "claude",
    version: PINNED_TOOLCHAIN_VERSIONS.claude,
    platform: "linux",
    architecture: "arm64",
    archive: {
      format: "tar.gz",
      url: claudeArchiveUrl("linux-arm64"),
      entryPath: "package/claude",
      size: 156_638_641,
      sha256: "d7845203e07d7121e17eaa5a00f04e5009d1339a51df973fb3f6cc8370aaec14",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 321_906_432,
      sha256: "b406fb810df10643416b6699bcab0c64a4bb6c7a766b5c09a591ae0f7d3f6b91",
    },
  },
  {
    name: "claude",
    version: PINNED_TOOLCHAIN_VERSIONS.claude,
    platform: "linux",
    architecture: "x64",
    archive: {
      format: "tar.gz",
      url: claudeArchiveUrl("linux-x64"),
      entryPath: "package/claude",
      size: 152_620_353,
      sha256: "e2fe8660f0e4724317fb08cfd66c90de8c6fd1b1885710ec43e11b308b210365",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 300_528_488,
      sha256: "7ed575937424744e244f16560d71438c1f4e77f3d1487b24d153d2750eb4baaa",
    },
  },
  // Grok publishes each executable three ways beside one another: raw, `.gz`
  // and `.zst`. The `.gz` member is about 40% of the raw size and decompresses
  // with the `node:zlib` every installer runtime has (Electron's Node, Bun and
  // the image's `gzip`); `.zst` is smaller still but would need zstd support in
  // all three. `executable` pins the decompressed bytes, which are the raw
  // asset's.
  {
    name: "grok",
    version: PINNED_TOOLCHAIN_VERSIONS.grok,
    platform: "darwin",
    architecture: "arm64",
    archive: {
      format: "gz",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-macos-aarch64.gz`,
      entryPath: "",
      size: 78_051_996,
      sha256: "a9fa3a41963b573a37cd0667278deea3c2f713e070926baa933516e6057d1f28",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 192_088_800,
      sha256: "3ee7ba24e3c1b8252882d5ccd4e30c3b0d0c245527266f81447a1ba20e80ae42",
    },
  },
  {
    name: "grok",
    version: PINNED_TOOLCHAIN_VERSIONS.grok,
    platform: "darwin",
    architecture: "x64",
    archive: {
      format: "gz",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-macos-x86_64.gz`,
      entryPath: "",
      size: 83_863_052,
      sha256: "fb6c79dca53e9993f4bc52db7dc8edfbefcb5debe237673ddf91a4a670a7ef85",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 207_534_400,
      sha256: "2dfc822e957803ccd70e5836fb74fef2b79f3aba4f232f333a6bfae631581644",
    },
  },
  {
    name: "grok",
    version: PINNED_TOOLCHAIN_VERSIONS.grok,
    platform: "linux",
    architecture: "arm64",
    archive: {
      format: "gz",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-linux-aarch64.gz`,
      entryPath: "",
      size: 75_600_267,
      sha256: "17cd3e231246a38f11ef4c253ad836980b8cdd13155a6d88c28347782dfc4bf2",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 177_383_392,
      sha256: "235612a56544557bef8cac1b4384a1c17e817df857e640f3f945a2d848fdec13",
    },
  },
  {
    name: "grok",
    version: PINNED_TOOLCHAIN_VERSIONS.grok,
    platform: "linux",
    architecture: "x64",
    archive: {
      format: "gz",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-linux-x86_64.gz`,
      entryPath: "",
      size: 80_924_201,
      sha256: "36ab53f0c7e602cc61ef19dedea66ea33d7b104e229d1355e35f2da195a7d9a4",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 207_793_288,
      sha256: "73e6e0dcb737e85ead1f463073fae12662262493e4bbc4df5368042ae0bfa1cd",
    },
  },
  {
    name: "pi",
    version: PINNED_TOOLCHAIN_VERSIONS.pi,
    platform: "darwin",
    architecture: "arm64",
    archive: {
      format: "tar.gz",
      url: `${PI_RELEASE_BASE}/pi-darwin-arm64.tar.gz`,
      entryPath: "pi/pi",
      // Pi ships a launcher beside the themes, docs, examples and a native
      // helper module it loads at runtime, so the whole tree is retained and
      // verified as one digest rather than reduced to a file allowlist.
      bundleRoot: "pi/",
      bundleIntegrity: {
        fileCount: 208,
        totalSize: 7_672_095,
        sha256: "84a5bad8feb9320fb47729e00439bb45373caf88b86b499f58e39c3e1340dbbe",
      },
      size: 48_212_422,
      sha256: "583b9dfb0c676e9737961d992ce5b16bf364d3650b7a313fca023d7cf0529339",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 103_756_514,
      sha256: "e9484441f77fae47605a9f923be302a3e3aaa10c528c17a742af9977d12b1f2a",
      repairInvalidMacSignature: true,
    },
  },
  {
    name: "pi",
    version: PINNED_TOOLCHAIN_VERSIONS.pi,
    platform: "darwin",
    architecture: "x64",
    archive: {
      format: "tar.gz",
      url: `${PI_RELEASE_BASE}/pi-darwin-x64.tar.gz`,
      entryPath: "pi/pi",
      // Pi ships a launcher beside the themes, docs, examples and a native
      // helper module it loads at runtime, so the whole tree is retained and
      // verified as one digest rather than reduced to a file allowlist.
      bundleRoot: "pi/",
      bundleIntegrity: {
        fileCount: 208,
        totalSize: 7_642_855,
        sha256: "992f3737642526f07a7a5246db1be36dc77e4ff2fdce7186bef4ef0f98fb6749",
      },
      size: 50_720_122,
      sha256: "4dd2b4211572806b786c0b556cb7a43effd62b007d7235394df1afcc335cc91f",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 112_651_744,
      sha256: "2321cd4fb09eb9e29e55e2260298e9de85de551449325f04d0a569f868398d52",
      repairInvalidMacSignature: true,
    },
  },
  {
    name: "pi",
    version: PINNED_TOOLCHAIN_VERSIONS.pi,
    platform: "linux",
    architecture: "arm64",
    archive: {
      format: "tar.gz",
      url: `${PI_RELEASE_BASE}/pi-linux-arm64.tar.gz`,
      entryPath: "pi/pi",
      // Pi ships a launcher beside the themes, docs, examples and a native
      // helper module it loads at runtime, so the whole tree is retained and
      // verified as one digest rather than reduced to a file allowlist.
      bundleRoot: "pi/",
      bundleIntegrity: {
        fileCount: 208,
        totalSize: 7_687_311,
        sha256: "34e850a1b3838131aabcafc52fb6859c16501bb940febc8f4c9baf7f90c08a19",
      },
      size: 58_921_120,
      sha256: "b746a2f2b2f0bb1d6c6219ae370c23b91170b33652423d6f138fce703f00f225",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 123_718_648,
      sha256: "3d2c4db7c6320725db2207b2e642a12962e7a06c6e08cd34fa3586f40590b83e",
    },
  },
  {
    name: "pi",
    version: PINNED_TOOLCHAIN_VERSIONS.pi,
    platform: "linux",
    architecture: "x64",
    archive: {
      format: "tar.gz",
      url: `${PI_RELEASE_BASE}/pi-linux-x64.tar.gz`,
      entryPath: "pi/pi",
      // Pi ships a launcher beside the themes, docs, examples and a native
      // helper module it loads at runtime, so the whole tree is retained and
      // verified as one digest rather than reduced to a file allowlist.
      bundleRoot: "pi/",
      bundleIntegrity: {
        fileCount: 208,
        totalSize: 7_638_079,
        sha256: "c49ab9b68041d31ddd7fa691b0336e8da774921cb89268805e5f1bd18a84c4bd",
      },
      size: 59_058_225,
      sha256: "14ec898a01f6d0b7ab5a7ce4f91727a34f643ad4061bf1da33bdf3b9a0b242a0",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 123_615_408,
      sha256: "f399e8d4ac4c1cc4d872ba050c6d34dce7af139d60657693e93540dfc1338bf0",
    },
  },
  antigravityArtifact(
    "darwin",
    "arm64",
    "mac_arm64",
    {
      size: 97_139_070,
      sha256: "66fd36a9d337ab7328d1c5fc617724c2bc1e4cd42918c4cb59dcaa8e4c26e664",
    },
    {
      size: 275_538_896,
      sha256: "73515a20ad4c9902aabf1bb2198099eaf1d9b5d96b700c96d16dbc166a1093a4",
    },
  ),
  antigravityArtifact(
    "darwin",
    "x64",
    "mac_x64",
    {
      size: 103_991_761,
      sha256: "3a7daf4897fca675e52cba96a81a94feb8f62d78812b22c27d80621f3acecf5d",
    },
    {
      size: 288_820_160,
      sha256: "51eea34d9f30d9398c2bd5a6c1a680ef268f111e696fc43f2a911a01ef208dff",
    },
  ),
  antigravityArtifact(
    "linux",
    "arm64",
    "linux_arm64",
    {
      size: 107_400_959,
      sha256: "b9669b72775e0fe604ae71389b2b4fd34bf4a0dc8ed4edae7806349a677a6a20",
    },
    {
      size: 318_395_368,
      sha256: "7d562636369fb1106e2149c7dc20bfa63e4ef23a8e689acd3bd67aacc4a19e3b",
    },
  ),
  antigravityArtifact(
    "linux",
    "x64",
    "linux_x64",
    {
      size: 117_410_993,
      sha256: "617ab53be8c77ad6c496ca9d3d108f569612b82785d639c69c45b0075b263555",
    },
    {
      size: 338_625_512,
      sha256: "1cb441ddb6f4dd38e8c3a1e1bf1e11b9509da7a2deac5d1e9bba9de27111a608",
    },
  ),
  ghArtifact(
    "darwin",
    "arm64",
    {
      size: 14_294_049,
      sha256: "91e143fc21df77ec3130b7e68711f71075dd6aae330296f25fc8819a2f574fbe",
    },
    {
      size: 39_471_216,
      sha256: "9a2e84a10b145de385dd4aa8a5a70ee05cf0c960a9cdc6b392eed4017b047d4f",
    },
  ),
  ghArtifact(
    "darwin",
    "x64",
    {
      size: 15_907_589,
      sha256: "fdaeb8bc75e2af94ef5beb57723c9d7521e546070479dffa370f98de95f006be",
    },
    {
      size: 42_753_472,
      sha256: "bd80dc6703b82b40cf17cde660afbb9d2179c285ea95adf2a5333a5c04ce645a",
    },
  ),
  ghArtifact(
    "linux",
    "arm64",
    {
      size: 13_842_874,
      sha256: "2aa49071b5cc4665ae6f3af7d513f874fa9a648daf0aa4107f0630444ffbca1f",
    },
    {
      size: 38_731_936,
      sha256: "5570224fa0dd3c12f2a4cd32118d5321674f4418c618c2438881a1154bf7bcb4",
    },
  ),
  ghArtifact(
    "linux",
    "x64",
    {
      size: 15_217_140,
      sha256: "3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270",
    },
    {
      size: 41_676_960,
      sha256: "65e098a13a11574c11336202c5fb2bf7dea32988af63786a9f70ce9e12ac7514",
    },
  ),
] as const;

export function selectPinnedToolchainArtifacts(
  artifacts: readonly ToolchainArtifact[],
  platform: NodeJS.Platform,
  architecture: string,
): readonly ToolchainArtifact[] {
  if (platform !== "darwin" && platform !== "linux") {
    throw new Error(`Unsupported toolchain platform: ${platform}`);
  }
  if (architecture !== "arm64" && architecture !== "x64") {
    throw new Error(`Unsupported toolchain architecture: ${architecture}`);
  }

  const matches = artifacts.filter(
    (artifact) => artifact.platform === platform && artifact.architecture === architecture,
  );
  const expectedNames = Object.keys(PINNED_TOOL_VERSIONS) as ToolchainName[];
  const matchedNames = new Set(matches.map((artifact) => artifact.name));
  if (
    matches.length !== expectedNames.length ||
    expectedNames.some((name) => !matchedNames.has(name))
  ) {
    throw new Error(`Pinned toolchain manifest is incomplete for ${platform}-${architecture}`);
  }
  return matches;
}

export function pinnedToolchainArtifacts(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
): readonly ToolchainArtifact[] {
  return selectPinnedToolchainArtifacts(PINNED_TOOLCHAIN_ARTIFACTS, platform, architecture);
}

/**
 * The pinned artifacts for an enabled-platform selection, plus the support
 * tools. An empty selection downloads nothing at all; any other selection,
 * even an SDK-only one such as Cursor, gets the support tools.
 *
 * Each artifact reaches its platform through `agentPlatformForToolchain`, so
 * `opencode` selects `opencode2`. Keeping the filter here means the
 * selection-to-download mapping is testable without starting Electron.
 */
export function pinnedArtifactsForPlatforms(
  enabled: readonly string[],
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
): readonly ToolchainArtifact[] {
  const selected = new Set(enabled);
  if (selected.size === 0) return [];
  return pinnedToolchainArtifacts(platform, architecture).filter(
    (artifact) =>
      selected.has(agentPlatformForToolchain(artifact.name)) || isSupportToolName(artifact.name),
  );
}
