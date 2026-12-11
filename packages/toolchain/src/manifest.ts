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
  claude: "2.1.335",
  codex: "0.177.1",
  grok: "1.0.106",
  opencode2: "2.4.4",
  pi: "1.8.0",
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
  gh: "2.106.0",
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
export type ToolchainArchiveFormat = "tar.gz" | "zip" | "raw";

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
      size: 115_524_048,
      sha256: "a54e3fd88862c08712e880e474c83f0c0a3ff0c36209c51e8c438cf8a6062f79",
    },
    {
      size: 231_611_392,
      sha256: "851e507346b7c90b3ec50b3b7034bef03f70980f3f52dc38db3a9561856013c5",
    },
  ),
  openCode2Artifact(
    "darwin",
    "x64",
    {
      size: 115_637_613,
      sha256: "7ae410ecb61743ef15e56ef2f5788d5a681eca784ad60975eabb1fd3461759e8",
    },
    {
      size: 234_326_240,
      sha256: "783a1c1cb6460db518dd6c3bd2202616478b6516de13a3fa16d3dad2e11fdab2",
    },
  ),
  openCode2Artifact(
    "linux",
    "arm64",
    {
      size: 128_630_228,
      sha256: "442f7da51e81ce8e56a3006452e5a1dd6d9cfdf0057e094023bbc0c978c04d45",
    },
    {
      size: 261_082_104,
      sha256: "e723c791a60d354708fffa446f2201548f0841fb62687dc30662bfdda44e761a",
    },
  ),
  openCode2Artifact(
    "linux",
    "x64",
    {
      size: 130_485_529,
      sha256: "199f7fedf5d86784d2143a1d2315a38dd1f1f98431acac2caf96e01391fed251",
    },
    {
      size: 266_795_184,
      sha256: "fcd03c183ab007679b84b4d0ade27cc8d71c009db5a1f5f306c87b2380c0bb40",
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
      size: 182_805_968,
      sha256: "37716c07aa6b44ea9bd131063cf9d7bfcfe56df093395bd7bcd35264ca3e6b8d",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 404_288_672,
      sha256: "b76fab0438c7eecafb5461d11bec1fa038268f393795bed932f3b124bb12d27c",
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
      size: 189_486_648,
      sha256: "0e372d63538278fc7bea9cd0a012a29a53cb0285f55107c45fa244e8e3cc16df",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 418_374_480,
      sha256: "7bdb1026ff9b96a0d91973a5ab07c8679b0568c1a4c7d26ac19f80e475135e10",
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
      size: 190_906_001,
      sha256: "fe94ef5729e60ebd3a2b7fa8a5d509b6e180353fd8f278ee9d868cf6847cfcd1",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 402_974_288,
      sha256: "118fd760c9d782a5068216f28fb5c6f47cdfe14cec629c9236685a96670dc6c8",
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
      size: 193_044_491,
      sha256: "9f43aaed22c75789d205bbe3fc6bea924aeefdbff411d95ae18fd1509d7e922f",
      allowedHosts: NPM_REGISTRY_HOSTS,
    },
    executable: {
      fileName: "claude",
      size: 420_069_944,
      sha256: "bddfd8542422b9ffa26d9d21e5cad439fa825a211ec471cbe36b79ba51fbd848",
    },
  },
  {
    name: "grok",
    version: PINNED_TOOLCHAIN_VERSIONS.grok,
    platform: "darwin",
    architecture: "arm64",
    archive: {
      format: "raw",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-macos-aarch64`,
      entryPath: "",
      size: 192_088_800,
      sha256: "3ee7ba24e3c1b8252882d5ccd4e30c3b0d0c245527266f81447a1ba20e80ae42",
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
      format: "raw",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-macos-x86_64`,
      entryPath: "",
      size: 207_534_400,
      sha256: "2dfc822e957803ccd70e5836fb74fef2b79f3aba4f232f333a6bfae631581644",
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
      format: "raw",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-linux-aarch64`,
      entryPath: "",
      size: 177_383_392,
      sha256: "235612a56544557bef8cac1b4384a1c17e817df857e640f3f945a2d848fdec13",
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
      format: "raw",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-linux-x86_64`,
      entryPath: "",
      size: 207_793_288,
      sha256: "73e6e0dcb737e85ead1f463073fae12662262493e4bbc4df5368042ae0bfa1cd",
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
        totalSize: 7_658_523,
        sha256: "5c821db5a9a3d18562d3504cb43ab382e0aec068d134118162a17137e8229180",
      },
      size: 48_179_247,
      sha256: "d5e34f47eea56ec0aad6ef1a3bebb7256dc33392cae5b642f51a35a8443604c4",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 103_640_930,
      sha256: "24b988e6dce506cffd16fe663cb737efa6b6415dbfeb82821de0179182c30b58",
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
        totalSize: 7_629_283,
        sha256: "f7f85d50a3f8e7bc32e57ac7ae0b60ccfdfa7ba7c05deba7cb2597c4d4b47fce",
      },
      size: 50_688_734,
      sha256: "54f3bfabcac202c0787aa80e5948798e4d35afeed8e492dab8e11e1cad21eccb",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 112_537_056,
      sha256: "1813e07ee4b171d72cdbd8157b9f318f7f290a2d2856c9f2461eca01c98d605c",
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
        totalSize: 7_673_739,
        sha256: "51af825124dd89e824927de11ec9ae5bad45b12ccc332b7f98f0f96b484211d1",
      },
      size: 58_892_743,
      sha256: "028f26cc2d025091b994193660d5dc08ad50a71b4ec14928661ae3c9ab6e2f9e",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 123_587_576,
      sha256: "41a90a4792ad5088822f1ee4bff60241ca9903a28aaf4266456c6d6c2484c854",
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
        totalSize: 7_624_507,
        sha256: "b96212139539a7f1cbd74d4bbca3c88fc1abaf056bcbca366d3306abb2192dd2",
      },
      size: 59_026_468,
      sha256: "acb943e33e71fe6f4db786f869724d3f43fa20dccac5d6b6b7e0d7461831a2f0",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    executable: {
      fileName: "pi",
      size: 123_492_528,
      sha256: "72aa83c6fbfb1ff3bf40a61251180f346cecd2ddff0f89e1da838aed679699bd",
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
      size: 14_183_624,
      sha256: "22b2b723dfbc69b6022b1b08604ff51c0db5aa8b6774b4ced1a47b8413a995d6",
    },
    {
      size: 39_185_520,
      sha256: "0a46446a5eb024301670cde2fc78025e5489849809bc3597234a9a01b08e18ff",
    },
  ),
  ghArtifact(
    "darwin",
    "x64",
    {
      size: 15_785_124,
      sha256: "f43a04a5ffe0717e2e39d7591cbc50db24c6c38d09d0ea4998be27cd197758e3",
    },
    {
      size: 42_437_200,
      sha256: "77b48ef833beeebc9f0e1692d6fda27a7587e1b35b68e82b592be9bb973d633b",
    },
  ),
  ghArtifact(
    "linux",
    "arm64",
    {
      size: 13_734_973,
      sha256: "5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67",
    },
    {
      size: 38_469_792,
      sha256: "a97fbba520e240e7fd12eed8abdd5325750757b4a65a2448c0f8d0e71d29a217",
    },
  ),
  ghArtifact(
    "linux",
    "x64",
    {
      size: 15_101_741,
      sha256: "a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033",
    },
    {
      size: 41_373_856,
      sha256: "8b9e0e460b7373a42296b83d2683b12af7f2c6e0c7007d01252fc066acbf83cb",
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
