#!/usr/bin/env bash
# Run the given command on the display the Electron agent specs need
# (`mise run test:agent:electron` passes their Playwright command).
#
# On a signed-in Linux Wayland desktop the specs get a private X display. On the
# session's own compositor their windows open in front of the user, and the specs
# fail for reasons of the desktop: Wayland ignores `window.blur()`, a tiling
# compositor resizes the windows, and the session's X socket can be missing.
# A Linux shell with no display at all gets the private one too: a backend that
# started before anyone signed in runs its commands without one.
#
# ORKESTRATOR_AGENT_TEST_ELECTRON_DISPLAY=desktop keeps the session's display,
# which the native Wayland rendering case needs. An X-only DISPLAY (CI's
# `xvfb-run`, or a caller's own) is used as it is.
#
# On Linux the specs also get a private loopback-only network: Chromium aborts
# their windows' requests, loopback included, whenever a host interface changes,
# as other builds' Docker networks do (flake 2340). Two runs keep the host's
# network: the container cases, which open ports Docker publishes there, and a
# DISPLAY that names a host, such as an SSH-forwarded one.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if (($# == 0)); then
  echo "Usage: test-agent-electron.sh <command> [argument...]" >&2
  exit 2
fi

network=()
if [[ "$(uname -s)" == Linux && "${ORKESTRATOR_AGENT_TEST_ELECTRON_CONTAINER:-}" != 1 &&
  "${DISPLAY:-}" != [!:]* ]]; then
  network=(bun scripts/loopback-network.ts --caller-user --)
fi

if [[ "$(uname -s)" == Linux && (-n "${WAYLAND_DISPLAY:-}" || -z "${DISPLAY:-}") &&
  "${ORKESTRATOR_AGENT_TEST_ELECTRON_DISPLAY:-}" != desktop ]]; then
  if command -v xvfb-run >/dev/null; then
    echo "[test:agent:electron] using a private X display, not the signed-in desktop" >&2
    # The session's display and scale variables would reach Electron, which could
    # then still choose the compositor or shrink the screen the specs see.
    exec env -u DISPLAY -u WAYLAND_DISPLAY -u WAYLAND_SOCKET -u ELECTRON_OZONE_PLATFORM_HINT \
      -u HYPRLAND_INSTANCE_SIGNATURE -u GDK_BACKEND -u GDK_SCALE XDG_SESSION_TYPE=x11 \
      "${network[@]}" xvfb-run -a -s "-screen 0 1280x800x24" "$@"
  fi
  if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
    echo "[test:agent:electron] xvfb-run is not installed: the specs open windows on the signed-in desktop" >&2
  else
    echo "[test:agent:electron] xvfb-run is not installed, and this shell has no display for the specs" >&2
  fi
fi

# macOS's bash 3.2 calls an empty array unbound under `set -u`.
exec ${network[@]+"${network[@]}"} "$@"
