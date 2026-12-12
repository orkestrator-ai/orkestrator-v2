# Smaller Docker inputs for the five bridges

12 December 2026 · [Repository efficiency review](2026-12-12-repository-efficiency.md#additional-opportunities-to-measure) · measured at `81d6da00471ca6386e5e2a56a814a7bc251a9bde`.

**Revise before adoption.** Keep the shipping ignore file as it is and take these three rules to a native Linux arm64 qualification run. The candidate cut clean context transfer by 53% and kept every bridge build cached on test edits. Both architectures produced matching bridge trees, but only amd64 passed the complete image checks. Require matching runtime trees and passing final-image smoke on both platforms before applying the rules. Repeat the comparison if the build scripts start reading new files.

## What the build reads

I appended these three lines to [.dockerignore](../../.dockerignore) in a disposable archive only.

```dockerignore
packages/protocol/contracts
packages/protocol/**/*.test.ts
bridges/*-bridge/**/*.test.ts
```

| Removed from the input | Regular files | Source bytes |
| --- | ---: | ---: |
| Protocol contract records, schemas and release history | 1,223 | 4,952,140 |
| Protocol tests | 375 | 3,627,053 |
| Bridge tests (Pi 66, Cursor 68, ACP 75, Claude 148, Codex 149) | 506 | 8,594,711 |
| Total | 2,104 | 17,173,904 |

A scratch `COPY . /` export contained 5,467 regular files (51,945,414 bytes) before and 3,363 (34,771,600 bytes) after. That includes the 90 extra bytes in the ignore file. Among distinct paths actually selected by the [bridge stage](../../docker/Dockerfile), source bytes fell from **32,250,754 to 15,076,850** (4,237 to 2,133 regular files). These counts omit directory metadata and symlinks. BuildKit can request just the paths a target reads.

I compared both exports by relative path, mode, SHA-256 and symlink target. Apart from the ignore file and the exclusions, every entry matched. In particular the root and workspace manifests, both Bun lockfiles, patches, test helpers, JSON fixtures, snapshots and generated Codex types survived. The filtered frozen install runs before any excluded tree arrives. The contract data directory is separate from the TypeScript under `packages/protocol/src/contract`. The reference to `contracts/adapters.json` in `client-adapters.ts` names a CI input. No bridge needed that file to bundle, vendor or start on amd64.

Each build starts at its own `src/index.ts`. ACP and Codex bundle dependencies. Claude vendors the installed SDK and drops the platform binaries. Cursor follows installed SDK dependencies including the Linux helper package. Pi preserves the isolated Bun dependency layout for its external packages, including runtime resources. The rules leave the vendor scripts and installed dependency trees alone. Avoid a broader `*test*` rule that would also match support code and fixture names.

## Linux amd64 bridge-stage measurements

The target was `bridge-build` with cache-only output. Times include Docker client startup and solving the target. Transfer is the maximum byte count on BuildKit’s **load build context** vertex, including metadata. It excludes the separate Dockerfile and ignore transfers, registry traffic and final image export. It measures local BuildKit traffic, so extrapolating to network charges would require a remote builder.

| Change | Original transfer (B) | Candidate transfer (B) | Original seconds | Candidate seconds | Cached bridge builds original → candidate |
| --- | ---: | ---: | ---: | ---: | ---: |
| Clean | 32,656,142 | 15,290,249 | 11.824 | 10.640 | 0 → 0 |
| Contract manifest | 754,677 | 184,627 | 7.760 (7.494–7.775) | 0.792 (0.697–0.974) | 0 → 5 |
| Protocol test | 356,503 | 184,627 | 7.353 (7.331–7.748) | 0.818 (0.783–0.826) | 0 → 5 |
| Codex test | 356,413 | 184,627 | 1.452 (1.428–1.602) | 0.873 (0.706–1.550) | 4 → 5 |
| ACP source | 348,572 | 185,378 | 2.828 (2.805–2.962) | 2.991 (2.922–2.998) | 2 → 2 |
| Shared protocol source | 360,068 | 196,876 | 7.519 (7.453–8.031) | 6.960 (6.765–7.218) | 0 → 0 |

**Clean** used `--no-cache`, touched every file to force fresh context transfer and kept the shared builder and base image. Both installs and all ten bridge runs executed. The transfer saving was 17,365,893 bytes. Do not infer a reliable clean time saving. The first paired run is shown. A repeat amid competing work took 63.887 s for the original. I interrupted the waiting harness during the candidate install. The underlying build finished after 305.318 s with the same transfer count and no cache hits. These installs depend on external downloads.

**Edits** use a fresh archive per sequence, primed with an ordinary build. Each row adds one change on top of the preceding edits. Random fixed-width content avoids reuse of earlier edited states. Count only the five build RUN instructions. The separate frozen install hit on every measured edit. A cached build can still transfer metadata.

Edit rows show medians across three sequences per variant, with minimum–maximum seconds in parentheses. The order was original, candidate, candidate, original, original, candidate. Cache results were identical across repeats. All byte counts were constant except the candidate Codex test (184,627, 15,290,249, 184,627). Even the full transfer reused all five bridge builds. The clearest time saving was on shared test and contract changes. ACP source edits were slightly slower in the candidate. With three observations on a shared host, small timing differences are inconclusive.

The protocol COPY precedes Pi → Cursor → ACP → Claude → Codex. The ACP edit kept Pi and Cursor cached and rebuilt the last three. Editing shared rejection handling rebuilt all five. These synthetic edits exercise invalidation, while the parity checks below use unmodified runtime code. A change to a retained fixture or test helper can still invalidate the corresponding COPY.

## Runtime comparison

I exported the eight final-stage bridge copies into an empty filesystem from each unedited source variant. On each architecture all **24,252 entries** matched by path, mode, file digest and link target, including directories. The following sizes count regular file contents once per path. Local export does not establish image ownership, timestamps or layer identity.

| Bridge | Files per variant | amd64 bytes each | arm64 bytes each |
| --- | ---: | ---: | ---: |
| Pi | 19,680 | 142,948,374 | 142,948,374 |
| Cursor | 1,489 | 48,454,729 | 46,592,875 |
| ACP | 1 | 997,233 | 997,233 |
| Claude | 32 | 6,548,482 | 6,548,482 |
| Codex | 1 | 1,506,307 | 1,506,307 |

**Final image size** from `docker image inspect` was 5,721,687,887 bytes for each amd64 variant. The ordered root filesystem layer digests matched. Both passed [final-image-smoke.sh](../../docker/tests/final-image-smoke.sh), including authenticated health checks on all five bridges and the dist-only layout. The later build could reuse downstream layers. The image figures give no evidence of smaller downloads or disk savings.

**Linux arm64 (QEMU on amd64).** Both final builds stopped at [Dockerfile line 245](../../docker/Dockerfile#L245), before copying bridge outputs. Chromium reported an unusable GPU process and QEMU reported signal 5. Neither arm64 final image size nor final-image smoke is available. No native arm64 host was used.

As a narrower check I built both variants with the same bridge stage, the pinned Bun base as the second stage and just the eight bridge copies. In each image all five entry points returned successful authenticated loopback responses from `/global/health`. I used UID 1000, a temporary home, no external network, per-bridge state under `/tmp`, the smoke script’s ports and token variables, and `--provider=grok` for ACP. This checks startup without Chromium, the production entrypoint or installed agent CLIs. No provider turns were run.

## Reproduce

Use Bash on Linux with the Docker driver (here Engine 29.9.2, Buildx 0.38.1), Python 3, OpenSSL and the repository toolchain. Run from the repository root. Keep exports outside the source trees. These builds use the pinned Bun 1.4.4 image and need registry access. No builder reset is needed.

```bash
set -eu
rev=81d6da00471ca6386e5e2a56a814a7bc251a9bde
bench=$(mktemp -d)
mkdir "$bench"/{base,small,trial}
archive() { git archive "$rev" | tar xf - -C "$1"; }
narrow() {
  printf '\npackages/protocol/contracts\npackages/protocol/**/*.test.ts\nbridges/*-bridge/**/*.test.ts\n' >> "$1/.dockerignore"
}
archive "$bench/base"
archive "$bench/small"
narrow "$bench/small"

cat > "$bench/measure.py" <<'PY'
import json, subprocess, sys, time
root, case = sys.argv[1:]
cmd = ['docker','buildx','build','--progress=rawjson','--target','bridge-build',
       '--output','type=cacheonly','-f',root+'/docker/Dockerfile']
if case.endswith('clean'):
    cmd.append('--no-cache')
start = time.monotonic()
p = subprocess.run(cmd+[root], stderr=subprocess.PIPE, check=True)
elapsed = time.monotonic()-start
if case.endswith('seed'):
    sys.exit(0)
events = [json.loads(line) for line in p.stderr.splitlines()]
vertices = {v['digest']:v for e in events for v in e.get('vertexes',[])}
context = next(k for k,v in vertices.items() if v['name'].endswith('load build context'))
size = max(s.get('current',0) for e in events for s in e.get('statuses',[])
           if s.get('vertex')==context)
runs = [v for v in vertices.values() if '] RUN ' in v['name']]
assert len(runs)==6
hits = [v['name'].split('bridges/')[1].split('-bridge')[0]
        if 'bridges/' in v['name'] else 'install' for v in runs if v.get('cached')]
with open(root+'.tsv','a') as out:
    print(case, size, round(elapsed,3), sorted(hits), sep='\t', file=out)
PY

d=$bench/trial
measure() {
  mise run test:logged -- --name "$variant-$1" -- python3 "$bench/measure.py" "$d" "$variant-$1"
}
for variant in base small; do
  archive "$d"
  if [ "$variant" = small ]; then narrow "$d"; fi
  find "$d" -type f -exec touch {} +
  measure clean
done
for variant in base small small base base small; do
  archive "$d"
  if [ "$variant" = small ]; then narrow "$d"; fi
  find "$d" -type f -exec touch {} +
  measure seed
  openssl rand -hex 32 | tr '0-7' ' ' | tr '89a-f' '\t' >> "$d/packages/protocol/contracts/manifest.json"
  measure contract
  nonce=$(openssl rand -hex 8)
  echo "// $nonce" >> "$d/packages/protocol/src/action-defaults.test.ts"
  measure protocol-test
  echo "// $nonce" >> "$d/bridges/codex-bridge/src/app-server-http.test.ts"
  measure codex-test
  echo "export const benchmarkProbe = '$nonce';" >> "$d/bridges/acp-bridge/src/index.ts"
  measure acp
  echo "process.stderr.write('$nonce');" >> "$d/packages/protocol/src/fatal-rejections.ts"
  measure protocol
done
cat "$d.tsv"
```

For parity, use the pristine archives. Appending a scratch target reuses exactly the runtime copy instructions and skips unrelated development tools. The alternative Dockerfiles live outside the archives.

```bash
printf 'FROM scratch\nCOPY . /\n' > "$bench/all"
recipe=$bench/base/docker/Dockerfile
{ cat "$recipe"; echo 'FROM scratch'; grep '^COPY --from=bridge-build' "$recipe"; } > "$bench/runtime"
for v in base small; do
  mise run test:logged -- --name "source-$v" -- docker buildx build \
    -f "$bench/all" -o "$bench/$v-src" "$bench/$v"
  (cd "$bench/$v-src"
   find . -type f -printf '%s\n' | awk '{s+=$1} END{print NR,s}'
   find packages/protocol bridges/{acp,claude,codex,pi,cursor}-bridge patches \
     apps/*/package.json packages/{cli,toolchain}/package.json package.json bun.lock \
     -type f -printf '%s\n' | awk '{s+=$1} END{print NR,s}')
  for arch in amd64 arm64; do
    mise run test:logged -- --name "runtime-$v-$arch" -- docker buildx build \
      --platform "linux/$arch" -f "$bench/runtime" -o "$bench/$v-$arch" "$bench/$v"
  done
done
(cd "$bench" && python3 - <<'PY'
from pathlib import Path
from hashlib import sha256
import os
def inventory(root):
    out={}
    for p in Path(root).rglob('*'):
        key=str(p.relative_to(root))
        value=os.readlink(p) if p.is_symlink() else sha256(p.read_bytes()).hexdigest() if p.is_file() else None
        out[key]=(p.lstat().st_mode,value)
    return out
a,b=inventory('base-src'),inventory('small-src')
exclude=set(str(p.relative_to('base-src')) for g in ['packages/protocol/contracts','packages/protocol/contracts/**/*','packages/protocol/**/*.test.ts','bridges/*-bridge/**/*.test.ts'] for p in Path('base-src').glob(g))
a.pop(".dockerignore")
b.pop(".dockerignore")
assert {k:v for k,v in a.items() if k not in exclude}==b
for arch in ['amd64','arm64']:
    a,b=inventory('base-'+arch),inventory('small-'+arch)
    print(arch,len(a),len(b),[k for k in a.keys()|b.keys() if a.get(k)!=b.get(k)][:10])
    assert a==b
    for p in sorted(Path('base-'+arch+'/opt').iterdir()):
        files=[f for f in p.rglob('*') if not f.is_symlink() and f.is_file()]
        print(p.name,len(files),sum(f.stat().st_size for f in files))
PY
)
```

For final qualification repeat on each Linux architecture. Use a fresh session label and unique local tags. The wrapper adds the session label to the suite's own disposable containers and removes anonymous volumes on cleanup. No daemon changes are needed. Check the labels for survivors before leaving the host.

```bash
export session_id=${session_id:-$(openssl rand -hex 16)}
export arch=amd64   # repeat with arm64
cat > "$bench/smoke" <<'SH'
  set -eu
  function docker {
    if [[ $1 == run ]]; then
      shift
      command docker run --platform "linux/$arch" --label "orkestrator.agent-session=$session_id" "$@"
    elif [[ $1 == rm ]]; then
      shift
      command docker rm -v "$@"
    else command docker "$@"; fi
  }
  export -f docker
  bash "$bench/base/docker/tests/final-image-smoke.sh" "$1"
SH
export bench
status=0
for v in small base; do
  tag="ork-bench-$session_id:$v-$arch"
  result=passed
  if mise run test:logged -- --name "image-$v-$arch" -- docker buildx build \
      --platform "linux/$arch" --load -t "$tag" -f "$bench/$v/docker/Dockerfile" "$bench/$v"; then
    docker image inspect "$tag" --format '{{.Size}} {{json .RootFS.Layers}}' || result=inspect-failed
    if [ "$result" = passed ]; then
      mise run test:logged -- --name "smoke-$v-$arch" -- bash "$bench/smoke" "$tag" || result=smoke-failed
    fi
  else
    result=build-failed
  fi
  if docker image inspect "$tag" >/dev/null 2>&1; then
    docker image rm "$tag" || result="$result,tag-not-removed"
  fi
  echo "$v-$arch: $result"
  [ "$result" = passed ] || status=1
done
docker ps -aq --filter "label=orkestrator.agent-session=$session_id"
docker volume ls -q --filter "label=orkestrator.agent-session=$session_id"
docker network ls -q --filter "label=orkestrator.agent-session=$session_id"
test "$status" -eq 0
```

The loop records each variant's outcome instead of stopping at the first failure, so a failing `small` build still lets `base` run and shows whether both stop at the same step. Each variant's tag is removed if it was created, and the survivor checks run before the final `test` returns a non-zero status when any variant failed.
