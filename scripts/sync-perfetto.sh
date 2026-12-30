#!/usr/bin/env bash
# Sync VizTracer's vendored Perfetto UI (web_dist) into apps/viewer/public/perfetto/.
#
# Usage:
#   scripts/sync-perfetto.sh --git-ref <repo-path-or-url> <commit-sha> [--smoke]
#   scripts/sync-perfetto.sh --pypi <viztracer-version> [--smoke]
#   scripts/sync-perfetto.sh --from-pin [--smoke]
#
# --git-ref  extracts src/viztracer/web_dist via `git archive <sha>` (never reads a working tree).
#            A local path is used directly; a URL is shallow-fetched into a temp repo.
# --pypi     uses python3 -m pip to download the wheel and extract web_dist and NOTICE.txt.
#            VizTracer 2.0.0 requires Python 3.11+ with a compatible wheel.
# --from-pin re-syncs the source pinned in apps/viewer/perfetto-version.json. Set
#            VIZTRACER_REPO=<local clone> to override the repo URL for Git pins only.
#
# Post-processing: verifies LICENSE, deletes <ver>/assets/catapult_trace_viewer.{html,js},
# asserts every file < 25 MiB, retains the immediately previous v* version directory, and
# rewrites apps/viewer/perfetto-version.json.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/apps/viewer/public/perfetto"
PIN="$ROOT/apps/viewer/perfetto-version.json"
WEB_DIST_PATH="src/viztracer/web_dist"
MAX_FILE_BYTES=$((25 * 1024 * 1024))

die() { echo "sync-perfetto: error: $*" >&2; exit 1; }
log() { echo "sync-perfetto: $*" >&2; }

MODE="" REPO="" SHA="" PYPI_VERSION="" SMOKE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --git-ref) MODE=git; REPO="${2:-}"; SHA="${3:-}"; shift 3 || die "--git-ref needs <repo> <sha>";;
    --pypi) MODE=pypi; PYPI_VERSION="${2:-}"; shift 2 || die "--pypi needs <version>";;
    --from-pin) MODE=pin; shift;;
    --smoke) SMOKE=1; shift;;
    -h|--help) sed -n '2,19p' "$0"; exit 0;;
    *) die "unknown argument: $1";;
  esac
done
[[ -n "$MODE" ]] || die "one of --git-ref, --pypi, --from-pin is required (see --help)"

pin_field() { node -e 'const p=require(process.argv[1]);const v=process.argv[2].split(".").reduce((o,k)=>o?.[k],p);process.stdout.write(v==null?"":String(v))' "$PIN" "$1"; }

if [[ "$MODE" == pin ]]; then
  case "$(pin_field source.type)" in
    git) MODE=git; REPO="${VIZTRACER_REPO:-$(pin_field source.repo)}"; SHA="$(pin_field source.commit)";;
    pypi) MODE=pypi; PYPI_VERSION="$(pin_field source.version)";;
    *) die "unrecognized source.type in $PIN";;
  esac
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/web_dist"
mkdir -p "$STAGE"

if [[ "$MODE" == git ]]; then
  [[ -n "$REPO" && -n "$SHA" ]] || die "--git-ref needs <repo> <sha>"
  if [[ -d "$REPO" ]]; then
    GIT_DIR_ARGS=(-C "$REPO")
  else
    log "fetching $SHA from $REPO"
    git init -q --bare "$WORK/repo.git"
    git -C "$WORK/repo.git" fetch -q --depth 1 "$REPO" "$SHA"
    GIT_DIR_ARGS=(-C "$WORK/repo.git")
  fi
  FULL_SHA="$(git "${GIT_DIR_ARGS[@]}" rev-parse --verify "$SHA^{commit}")"
  log "extracting $WEB_DIST_PATH @ $FULL_SHA"
  git "${GIT_DIR_ARGS[@]}" archive "$FULL_SHA" "$WEB_DIST_PATH" | tar -x -C "$WORK"
  cp -R "$WORK/$WEB_DIST_PATH/." "$STAGE/"
  if git "${GIT_DIR_ARGS[@]}" cat-file -e "$FULL_SHA:NOTICE.txt" 2>/dev/null; then
    git "${GIT_DIR_ARGS[@]}" show "$FULL_SHA:NOTICE.txt" > "$STAGE/NOTICE.txt"
  fi
  SOURCE_JSON="{\"type\":\"git\",\"repo\":$(node -p 'JSON.stringify(process.argv[1])' "$(pin_field source.repo)"),\"commit\":\"$FULL_SHA\",\"path\":\"$WEB_DIST_PATH\"}"
else
  [[ -n "$PYPI_VERSION" ]] || die "--pypi needs <version>"
  log "downloading viztracer==$PYPI_VERSION wheel"
  python3 -m pip download --quiet --no-deps --only-binary=:all: -d "$WORK/wheel" "viztracer==$PYPI_VERSION"
  WHEEL="$(ls "$WORK"/wheel/*.whl | head -1)"
  [[ -f "$WHEEL" ]] || die "no wheel downloaded"
  python3 - "$WHEEL" "$STAGE" <<'PY'
import sys, zipfile, os
wheel, stage = sys.argv[1], sys.argv[2]
prefix = "viztracer/web_dist/"
with zipfile.ZipFile(wheel) as z:
    names = [n for n in z.namelist() if n.startswith(prefix) and not n.endswith("/")]
    if not names:
        sys.exit("wheel has no viztracer/web_dist")
    for n in names:
        rel = n[len(prefix):]
        if rel.startswith("/") or ".." in rel.split("/"):
            sys.exit(f"unsafe path in wheel: {n}")
        out = os.path.join(stage, rel)
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with z.open(n) as src, open(out, "wb") as dst:
            dst.write(src.read())
    # Wheels package the repository-level notice alongside the distribution licenses.
    notices = [n for n in z.namelist() if n.endswith(".dist-info/licenses/NOTICE.txt")]
    if len(notices) == 1:
        with open(os.path.join(stage, "NOTICE.txt"), "wb") as dst:
            dst.write(z.read(notices[0]))
    if not os.path.isfile(os.path.join(stage, "NOTICE.txt")):
        sys.exit("wheel is missing NOTICE.txt")
PY
  SOURCE_JSON="{\"type\":\"pypi\",\"package\":\"viztracer\",\"version\":\"$PYPI_VERSION\",\"path\":\"viztracer/web_dist\"}"
fi

# --- Verify & post-process ----------------------------------------------------------
[[ -f "$STAGE/LICENSE" ]] || die "web_dist is missing LICENSE"
[[ -f "$STAGE/index.html" ]] || die "web_dist is missing index.html"
mapfile -t VERSION_DIRS < <(cd "$STAGE" && find . -maxdepth 1 -mindepth 1 -type d -name 'v*' -printf '%f\n')
[[ ${#VERSION_DIRS[@]} -eq 1 ]] || die "expected exactly one v* version directory, found: ${VERSION_DIRS[*]:-none}"
VERSION="${VERSION_DIRS[0]}"
grep -q "$VERSION" "$STAGE/index.html" || die "index.html does not reference $VERSION"

rm -f "$STAGE/$VERSION/assets/catapult_trace_viewer.html" "$STAGE/$VERSION/assets/catapult_trace_viewer.js"
log "removed $VERSION/assets/catapult_trace_viewer.{html,js}"

OVERSIZE="$(find "$STAGE" -type f -size +$((MAX_FILE_BYTES / 1024))k -printf '%P (%s bytes)\n')"
[[ -z "$OVERSIZE" ]] || die "files exceed 25 MiB Workers Static Assets limit:\n$OVERSIZE"

# Retain the immediately previous version directory for zero-404 rolling upgrades.
PREVIOUS=""
if [[ -f "$PIN" ]]; then
  CURRENT_PINNED="$(pin_field version)"
  if [[ -n "$CURRENT_PINNED" && "$CURRENT_PINNED" != "$VERSION" ]]; then
    if [[ -d "$DEST/$CURRENT_PINNED" ]]; then
      cp -R "$DEST/$CURRENT_PINNED" "$STAGE/$CURRENT_PINNED"
      PREVIOUS="$CURRENT_PINNED"
      log "retaining previous version $PREVIOUS"
    else
      log "warning: previous version $CURRENT_PINNED not present locally; not retained"
    fi
  elif [[ "$CURRENT_PINNED" == "$VERSION" ]]; then
    PREVIOUS="$(pin_field previousVersion)"
    if [[ -n "$PREVIOUS" && -d "$DEST/$PREVIOUS" ]]; then
      cp -R "$DEST/$PREVIOUS" "$STAGE/$PREVIOUS"
    elif [[ -n "$PREVIOUS" ]]; then
      log "warning: previous version $PREVIOUS not present locally; not retained"
    fi
  fi
fi

rm -rf "$DEST.tmp"
mv "$STAGE" "$DEST.tmp"
rm -rf "$DEST"
mv "$DEST.tmp" "$DEST"

node -e '
const fs = require("fs");
const [pin, source, version, previous] = process.argv.slice(1);
const out = { source: JSON.parse(source), version, previousVersion: previous || null };
fs.writeFileSync(pin, JSON.stringify(out, null, 2) + "\n");
' "$PIN" "$SOURCE_JSON" "$VERSION" "$PREVIOUS"

COUNT="$(find "$DEST" -type f | wc -l | tr -d ' ')"
BYTES="$(du -sb "$DEST" | cut -f1)"
log "synced $VERSION ($COUNT files, $BYTES bytes) -> apps/viewer/public/perfetto/"

if [[ "$SMOKE" == 1 ]]; then
  log "running Playwright smoke tests"
  (cd "$ROOT" && pnpm test:e2e --grep @smoke)
fi
