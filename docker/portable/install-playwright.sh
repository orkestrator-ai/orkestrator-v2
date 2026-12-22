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
pinned_version=1.66.1
chromium_version=161.0.8219.4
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
install_package playwright 75cf49322d6650f4e7d2534a9312d940115b155de9536c498e308ac7a98d8b6d22a48237e968d61ac7fe621fc9ec7acbe5dc65e10b51dc6f3dd8afc52da6cc3f
install_package playwright-core 94fe5e7c097e8185a29c0c58e7bc3d366af1f38286e714f1c0d90ca7ec328041555c72cb8d222856a46a5b40e02652dc4ddaf8a8e2a3ca2c8c6f7b4b1f124102
ln -s /opt/playwright/node_modules/playwright/cli.js /usr/local/bin/playwright
playwright --version

case "$(dpkg --print-architecture)" in
  amd64)
    platform=linux64
    ffmpeg=linux
    chrome_sha=bab3d35844e4db61a3393fef2347fb6c8f41d2e8a5eaafb2aa87e4696684d859
    shell_sha=5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430
    ffmpeg_sha=ee986434d158f74fb5d9c5ff1092026ceedb63f324fe90b5be89460926b7b679 ;;
  arm64)
    platform=linux-arm64
    ffmpeg=linux-arm64
    chrome_sha=bf01cb7c4e50570e919d53017cd5f546c65879fe7c68ff84698ef836b2944174
    shell_sha=92677b97e77ff53aea4b4711b03521179adb880d199b90ba0b838e17273ec5e9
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
