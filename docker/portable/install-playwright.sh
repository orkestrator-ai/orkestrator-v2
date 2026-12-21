#!/usr/bin/env bash
# The Node stage supplies only node. Install the two pinned packages without
# npm, and give the Playwright installer only checksum-verified archives.
set -euo pipefail
version=${1:?missing Playwright version}
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
install_package() {
  local name=$1 digest=$2
  curl -fsSL --retry 3 "https://registry.npmjs.org/$name/-/$name-$version.tgz" -o package.tgz
  printf '%s  package.tgz\n' "$digest" | sha256sum -c -
  mkdir -p "/opt/playwright/node_modules/$name"
  tar -xzf package.tgz --strip-components=1 --no-same-owner -C "/opt/playwright/node_modules/$name"
}
install_package playwright e2ebec5abb40f511c7a4442e83042fd8a4e654c3367e120b76e94a61a8f91e01
install_package playwright-core 6f5a60be62a4fddfbe7d10c448d8fbd54547da3358f2f8a04211440471ee863e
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
archive "cft/159.0.8154.6/$platform/chrome-$platform.zip" "$chrome_sha"
archive "cft/159.0.8154.6/$platform/chrome-headless-shell-$platform.zip" "$shell_sha"
archive "ffmpeg/1013/ffmpeg-$ffmpeg.zip" "$ffmpeg_sha"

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
