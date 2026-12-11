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
  codex: "0.173.0",
  grok: "1.0.100",
  opencode2: "2.4.4",
  pi: "1.8.0",
  antigravity: "1.5.23",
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
 * were computed from the 1.5.23 release assets, whose published `sha256`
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
      size: 115_316_842,
      sha256: "b86f5558ea21fbbbbd17bab6144484ef22988cc9cefb3e58e2d438b463ad949e",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "aarch64-apple-darwin",
        {
          size: 22_359_579,
          sha256: "ee9283ce93e73728f4c9563f4d606daa085620a6d684f8eb9ceb435136fa2fe0",
        },
        {
          size: 62_445_328,
          sha256: "755edf56bbeae75078388b6d23bd4bf9520ae200b26a1f73116d02a98f1b3d40",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 290_131_264,
      sha256: "c1b28ffe0db1902e6b4e0c8c7df8c028cd0f4509e248ed13e0008bd3923df6f2",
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
      size: 125_124_562,
      sha256: "3e12f3da9e9fadfabaf1985b27dc7fd6f320a015f5f807670d71cdc4d033f3db",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "x86_64-apple-darwin",
        {
          size: 24_098_023,
          sha256: "422429c30c59bf2ffeec044da57c361a7fd2eca9e5f937bbf8cdd3a05c9cc7d0",
        },
        {
          size: 66_104_288,
          sha256: "9bf43ac76f0215f2335af1f8882df7109b02c1f421a90864653d9eb1ab7d43be",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 310_337_552,
      sha256: "e520b31380cd74fbe0b1cc5d353955fd5b42de274963833dbd9fccea7cdd2c1e",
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
      size: 121_883_287,
      sha256: "a85c2cbc13783d191e1828c2474e86099a6d9350dddff42aa5fd88b6d07c39cc",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "aarch64-unknown-linux-musl",
        {
          size: 24_664_637,
          sha256: "7cfb7a5aa5d80639a0986cb1b4efc12c73468aaf5cf8dbf381c4c1badb60305b",
        },
        {
          size: 64_416_096,
          sha256: "27b20a221a2a90f86771caa3d7a0856134ab7ccd8a6415a597bb78683200ac86",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 298_788_632,
      sha256: "873b852e63cd9f3b0fb7da3f7429c74ab5fd8a5b0fb84f8d227f517da031415a",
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
      size: 119_950_327,
      sha256: "9f2e6e3cc1979d74c262aab702db9c1140d3c7480594e7bc02955544ccd24619",
      allowedHosts: GITHUB_RELEASE_HOSTS,
    },
    companions: [
      codexCodeModeHost(
        "x86_64-unknown-linux-musl",
        {
          size: 24_479_155,
          sha256: "637c7ff464ad1fc2bc5f21cafb4ceef4a638f9d247f762b754d295bb10faa61d",
        },
        {
          size: 62_278_168,
          sha256: "ce6427e9edfadc3bf1fbc0c60b4724eff534e4dabd1193185897c87ce5838da8",
        },
      ),
    ],
    executable: {
      fileName: "codex",
      size: 302_638_264,
      sha256: "fd23df981d9e8453e0ce40dd40017ea0d171bc46d78e47dde3ce793ee31d9d63",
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
  {
    name: "grok",
    version: PINNED_TOOLCHAIN_VERSIONS.grok,
    platform: "darwin",
    architecture: "arm64",
    archive: {
      format: "raw",
      url: `https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-${PINNED_TOOLCHAIN_VERSIONS.grok}-macos-aarch64`,
      entryPath: "",
      size: 192_271_936,
      sha256: "e35c309dcda56476eb8866ed1e675e17b0d461a14d917734384ee368683ca68b",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 192_271_936,
      sha256: "e35c309dcda56476eb8866ed1e675e17b0d461a14d917734384ee368683ca68b",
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
      size: 207_291_024,
      sha256: "f6764ee9cf4e02afd0943c77fb77c68aa65973353021d639601720a2f9c9d576",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 207_291_024,
      sha256: "f6764ee9cf4e02afd0943c77fb77c68aa65973353021d639601720a2f9c9d576",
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
      size: 179_582_936,
      sha256: "a23eaf7042b7858cecd01435e08e8bf5ffcfffc2e05325e68e2c9bfa10a111bd",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 179_582_936,
      sha256: "a23eaf7042b7858cecd01435e08e8bf5ffcfffc2e05325e68e2c9bfa10a111bd",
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
      size: 210_856_224,
      sha256: "0d124621fd4e6fa9267fb9983779c037d9df0a4b47b0acc23724c9cae5924cba",
      allowedHosts: GROK_DOWNLOAD_HOSTS,
    },
    executable: {
      fileName: "grok",
      size: 210_856_224,
      sha256: "0d124621fd4e6fa9267fb9983779c037d9df0a4b47b0acc23724c9cae5924cba",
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
      size: 87_513_136,
      sha256: "98bd322ad95bb05f874082d401d6948ccc1cf653333b4c3e9e0235f4f51da407",
    },
    {
      size: 234_095_040,
      sha256: "11b89f933b5657a42eb487f3ba20ede6520441989d89776a4a30a41ceb4b7744",
    },
  ),
  antigravityArtifact(
    "darwin",
    "x64",
    "mac_x64",
    {
      size: 93_239_524,
      sha256: "c71caa59a73d76a3fe06062dfed8ed3772366f76716d70f3933aadc109a7650f",
    },
    {
      size: 244_355_840,
      sha256: "76ba85d180d449831b2023cf08882ea44f9d60e21ec215cb4b6a3cc24d7ac924",
    },
  ),
  antigravityArtifact(
    "linux",
    "arm64",
    "linux_arm64",
    {
      size: 96_008_628,
      sha256: "ddfafac9ff4370d5d47b62ce941c54489c2baa3d9dfce941807abe98102e9bd9",
    },
    {
      size: 268_391_400,
      sha256: "06216df2b020c80b012e1e931a2926e83252c45949fb985848db4d4c9d85e53b",
    },
  ),
  antigravityArtifact(
    "linux",
    "x64",
    "linux_x64",
    {
      size: 105_384_468,
      sha256: "c393f8dbcfc97c1b240b7475500ae18779e84036169b388fabd13f19e29f955c",
    },
    {
      size: 286_528_488,
      sha256: "df8abb2cbdec63537fef6ff2dc4b9cc5791b5de73630dfcc0e6c83339d18d6c9",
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
