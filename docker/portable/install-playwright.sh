#!/usr/bin/env bash
# The Node stage supplies only node. Install the two pinned packages without
# npm (checked against the sha512 integrity bun.lock records), and give the
# Playwright installer only checksum-verified archives.
set -euo pipefail
version=${1:?missing Playwright version}
# Every digest and browser revision below belongs to this one release.
# tests/unit/version-drift.test.ts ties it to the Dockerfile pin, the npm
# integrity in bun.lock and playwright-core's browsers.json; refresh them all
# together on a Playwright bump.
pinned_version=1.65.1
chromium_version=159.0.8154.6
ffmpeg_revision=1013
if [ "$version" != "$pinned_version" ]; then
  echo "install-playwright.sh pins Playwright $pinned_version, not $version" >&2
  exit 1
fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
install_package() {
  local name=$1 digest=$2
  curl -fsSL --retry 3 "https://registry.npmjs.org/$name/-/$name-$version.tgz" -o package.tgz
  printf '%s  package.tgz\n' "$digest" | sha512sum -c -
  mkdir -p "/opt/playwright/node_modules/$name"
  tar -xzf package.tgz --strip-components=1 --no-same-owner -C "/opt/playwright/node_modules/$name"
}
install_package playwright bc9d45ba83ab37038a1d421512f4adde34f52fec238c3a7087022cb4ab5fbd387c5c81b8146e1b205baf35d3318bcd4b19f02152051995e54568e2d8e1121453
install_package playwright-core 86a3e9cfb6e548c3f1595768784d728814b35ec2a254e77693e9230af994cb00f618f3b60ddf477dc5a7abd34dd061db3590c5819f497c116bf97e7f04ba34ab
ln -s /opt/playwright/node_modules/playwright/cli.js /usr/local/bin/playwright
playwright --version

case "$(dpkg --print-architecture)" in
  amd64)
    platform=linux64
    ffmpeg=linux
    chrome_sha=370601106c1b5619aae5f06f7a3fdc60836486135934779461e2a208d777f596
    shell_sha=77a6442fd3c8acd3bef9e1067fc26f5ef464277d22f0e8cb58dc3e4077a3e458
    ffmpeg_sha=ee986434d158f74fb5d9c5ff1092026ceedb63f324fe90b5be89460926b7b679 ;;
  arm64)
    platform=linux-arm64
    ffmpeg=linux-arm64
    chrome_sha=4a9ea5f9422e268fff9df19908365b6d1e92da154607d0f90c7138cf6c42ce38
    shell_sha=e1262e9f4f244c441dcb54aa0e9abe4cf7b266ab02dc666fd975bd55aba9b3dc
    ffmpeg_sha=457360e803a7d8d5f8f7f5ecf562b2d338f6b4f7f86339d0c31938a451e8878b ;;
  *) exit 1 ;;
esac
archive() {
  mkdir -p "builds/${1%/*}"
  curl -fsSL --retry 3 "https://cdn.playwright.dev/builds/$1" -o "builds/$1"
  printf '%s  %s\n' "$2" "builds/$1" | sha256sum -c -
}
archive "cft/$chromium_version/$platform/chrome-$platform.zip" "$chrome_sha"
archive "cft/$chromium_version/$platform/chrome-headless-shell-$platform.zip" "$shell_sha"
archive "ffmpeg/$ffmpeg_revision/ffmpeg-$ffmpeg.zip" "$ffmpeg_sha"

# Playwright takes an HTTP mirror, not local files. Keep the mirror alive
# only during install so Playwright owns extraction and its cache layout.
bun - <<'BUN'
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/builds/") || !path.endsWith(".zip")) return new Response(null, {status: 404});
    return new Response(Bun.file("." + path));
  },
});
try {
  const installer = Bun.spawn(["playwright", "install", "--with-deps", "chromium"], {
    env: {...process.env, PLAYWRIGHT_DOWNLOAD_HOST: server.url.origin, NO_PROXY: "127.0.0.1"},
    stdout: "inherit", stderr: "inherit",
  });
  process.exitCode = await installer.exited;
} finally {
  server.stop(true);
}
BUN
