/**
 * What the Arch (pacman) package needs from the system, and why.
 *
 * electron-builder has a default list for this target. It named `http-parser`,
 * which Arch dropped, so pacman refused to install v2.43.12-beta. The release
 * config declares this list instead (`electron-builder.release.linux.config.ts`).
 *
 * An entry is here for one of three reasons:
 *
 * - `links`: a file in the package is linked to these libraries (`ldd`).
 * - `opens`: Electron loads the library while it runs, for a feature the app
 *   uses. `ldd` cannot see these.
 * - `starts`: the app starts these programs. Docker and tmux are not here: only
 *   container environments and Claude tmux tabs start them, and the app says
 *   which one is missing. Nor are bubblewrap and socat, which only Claude's
 *   command sandbox needs.
 *
 * Libraries in the packages every Arch system has (`base` brings glibc, libgcc,
 * libstdc++, dbus, expat, glib2 and systemd-libs) are left out. The install
 * check runs on a system with only `base`, so it fails if one of them leaves.
 *
 * `scripts/arch-package-check.ts` installs the built package in a clean Arch
 * container and looks for all of this. How to change the list:
 * docs/development/releasing.md, "The Arch package".
 */
export type ArchDependency = {
  package: string;
  links?: readonly string[];
  opens?: readonly string[];
  starts?: readonly string[];
};

export const ARCH_DEPENDENCIES: readonly ArchDependency[] = [
  { package: "alsa-lib", links: ["libasound.so.2"] },
  {
    package: "at-spi2-core",
    links: ["libatk-1.0.so.0", "libatk-bridge-2.0.so.0", "libatspi.so.0"],
  },
  { package: "cairo", links: ["libcairo.so.2"] },
  // The backend runs Git for every project, worktree and diff.
  { package: "git", starts: ["git"] },
  { package: "gtk3", links: ["libgtk-3.so.0"] },
  { package: "libcups", links: ["libcups.so.2"] },
  // Desktop notifications (`new Notification` in apps/desktop/electron/main.ts).
  { package: "libnotify", opens: ["libnotify.so.4"] },
  // The keyring behind `safeStorage`, which encrypts saved connections.
  { package: "libsecret", opens: ["libsecret-1.so.0"] },
  { package: "libx11", links: ["libX11.so.6"] },
  { package: "libxcb", links: ["libxcb.so.1"] },
  { package: "libxcomposite", links: ["libXcomposite.so.1"] },
  { package: "libxdamage", links: ["libXdamage.so.1"] },
  { package: "libxext", links: ["libXext.so.6"] },
  { package: "libxfixes", links: ["libXfixes.so.3"] },
  { package: "libxkbcommon", links: ["libxkbcommon.so.0"] },
  { package: "libxrandr", links: ["libXrandr.so.2"] },
  { package: "mesa", links: ["libgbm.so.1"] },
  { package: "nspr", links: ["libnspr4.so"] },
  { package: "nss", links: ["libnss3.so", "libnssutil3.so", "libsmime3.so"] },
  // SSH connections to other machines, and Git remotes over SSH.
  { package: "openssh", starts: ["ssh", "ssh-keygen"] },
  { package: "pango", links: ["libpango-1.0.so.0"] },
  // `shell.openExternal` and the backend's "open in browser" and "open folder".
  { package: "xdg-utils", starts: ["xdg-open"] },
];

/** The package names the release config declares. */
export const ARCH_DEPENDS: string[] = ARCH_DEPENDENCIES.map((entry) => entry.package);
