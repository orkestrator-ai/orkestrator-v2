import type { Configuration } from "electron-builder";
import { readFileSync } from "node:fs";
import { releasePublish } from "./electron-builder.release.config";
import { ARCH_DEPENDS } from "./scripts/arch-package-dependencies";

const packageJson = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as {
  build: Configuration;
};

/**
 * Linux releases are unsigned. The AppImage is the self-updating artifact (it
 * bundles its own FUSE runtime, see `toolsets.appimage`); the pacman package is
 * for Arch-based distributions such as Omarchy, which update it through their
 * package manager.
 *
 * The pacman package declares its own dependencies. Without `depends`,
 * electron-builder fills in a list that has named packages Arch dropped.
 */
export function createLinuxReleaseConfig(version?: string): Configuration {
  return {
    ...packageJson.build,
    publish: releasePublish(version),
    extraMetadata: {
      ...packageJson.build.extraMetadata,
      homepage: "https://github.com/orkestrator-ai/orkestrator-v2",
    },
    linux: {
      ...packageJson.build.linux,
      target: ["AppImage", "pacman"],
      maintainer: "Orkestrator AI contributors",
    },
    pacman: {
      ...packageJson.build.pacman,
      depends: ARCH_DEPENDS,
    },
  };
}

export default function linuxReleaseConfig(): Configuration {
  return createLinuxReleaseConfig();
}
