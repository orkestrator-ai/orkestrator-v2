#!/usr/bin/env bash
# Splits the bundled terminal font (FiraCode Nerd Font) into the files
# `src/index.css` declares (network-bytes plan, ticket 2020):
#
# - FiraCodeNerdFont-Regular.woff2 and FiraCodeNerdFont-Bold.woff2: the text
#   of each weight, everything outside the private-use planes plus Fira Code's
#   own progress glyphs (U+EE00-EE0B, which differ between the weights);
# - FiraCodeNerdFont-Icons.woff2: the Nerd Font icons, one file for both
#   weights because their outlines are the same in both.
#
# The sources are the full Nerd Font TTFs beside the outputs. Rerun this after
# replacing them with a new Nerd Fonts release, then rerun the build-output
# test (`src/lib/renderer-build-output.integration.test.ts`), which pins the
# ranges and sizes. Needs fontTools with brotli:
#
#   python3 -m venv /tmp/fonttools && /tmp/fonttools/bin/pip install fonttools brotli
#   PYFTSUBSET=/tmp/fonttools/bin/pyftsubset apps/web/scripts/subset-terminal-font.sh
#
# The font is licensed under the SIL Open Font License 1.1 (LICENSE beside it).
set -euo pipefail

PYFTSUBSET="${PYFTSUBSET:-pyftsubset}"
fonts="$(cd "$(dirname "$0")/../src/assets/fonts" && pwd)"

# Keep these ranges in step with the `unicode-range` descriptors in src/index.css.
TEXT_RANGES="U+0000-DFFF,U+EE00-EE0B,U+F900-EFFFF"
ICON_RANGES="U+E000-EDFF,U+EE0C-F8FF,U+F0000-10FFFF"

subset() {
  local source="$1" output="$2" ranges="$3"
  "$PYFTSUBSET" "$fonts/$source" \
    --unicodes="$ranges" \
    --layout-features='*' \
    --name-IDs='*' \
    --name-legacy \
    --name-languages='*' \
    --notdef-outline \
    --flavor=woff2 \
    --output-file="$fonts/$output"
}

subset FiraCodeNerdFont-Regular.ttf FiraCodeNerdFont-Regular.woff2 "$TEXT_RANGES"
subset FiraCodeNerdFont-Bold.ttf FiraCodeNerdFont-Bold.woff2 "$TEXT_RANGES"
subset FiraCodeNerdFont-Regular.ttf FiraCodeNerdFont-Icons.woff2 "$ICON_RANGES"
ls -l "$fonts"/*.woff2
