#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Set up TaxTriage for Mytax2's optional TASS scoring (minimap2 samples).
#
# Mytax2 runs TaxTriage's bin/match_paths.py from a TaxTriage checkout. The
# server uses the first usable one of:
#
#   1. a local path        (set here with --path, or in the UI, or $MYTAX_TAXTRIAGE_DIR)
#   2. a git submodule     <repo>/external/taxtriage
#   3. a downloaded copy   ~/.config/mytax2/tools/taxtriage   (--clone, or the UI's Download)
#
#   bash scripts/setup-taxtriage.sh --submodule        # add/update the submodule
#   bash scripts/setup-taxtriage.sh --clone            # shallow copy, no submodule
#   bash scripts/setup-taxtriage.sh --path ~/src/taxtriage   # use your own checkout
#   bash scripts/setup-taxtriage.sh --python-deps      # pip/conda install the packages
#   bash scripts/setup-taxtriage.sh --status           # what the server will use
#
# Options: --ref REF (branch/tag/commit, default main), --repo URL,
#          --full (no sparse checkout: fetch the whole repository)
# Clones are shallow and, unless --full, sparse: only bin/ and the small
# assets/*.csv|*.json files match_paths.py reads (a few MB instead of ~150 MB).
# Written for bash 3.2 (macOS's /bin/bash).
# -----------------------------------------------------------------------------
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TT_REPO="https://github.com/jhuapl-bio/taxtriage"
REF="main"
MODE=""
LOCAL=""
FULL=0
SUBMODULE_PATH="external/taxtriage"
MANAGED="$HOME/.config/mytax2/tools/taxtriage"
SETTINGS="$HOME/.config/mytax2/taxtriage.json"
SPARSE=('/bin/' '/assets/*.csv' '/assets/*.json' '/LICENSE' '/README.md')
PY_PKGS="pysam sourmash scipy seaborn matplotlib openpyxl tqdm"

usage() { sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "error: $*" >&2; exit 1; }
say() { echo; echo "==> $*"; }

while [ $# -gt 0 ]; do
    case "$1" in
        --submodule) MODE=submodule ;;
        --clone) MODE=clone ;;
        --path) MODE=path; LOCAL="${2:?--path needs a folder}"; shift ;;
        --python-deps) MODE=python ;;
        --status) MODE=status ;;
        --ref) REF="${2:?--ref needs a value}"; shift ;;
        --repo) TT_REPO="${2:?--repo needs a value}"; shift ;;
        --full) FULL=1 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown option: $1" ;;
    esac
    shift
done
[ -n "$MODE" ] || { usage; exit 1; }

valid_checkout() {
    local d="$1" m
    [ -f "$d/bin/match_paths.py" ] || return 1
    for m in optimize_weights.py conflict_regions.py utils.py map_taxid.py; do [ -f "$d/bin/$m" ] || return 1; done
    return 0
}

sparse_on() {
    local d="$1"
    [ "$FULL" = 1 ] && return 0
    git -C "$d" sparse-checkout set --no-cone "${SPARSE[@]}" 2>/dev/null \
        || echo "note: this git has no sparse-checkout; keeping the full tree"
}

# python that runs match_paths.py: the Mytax2 env if install.sh recorded one
mytax_python() {
    if [ -n "${MYTAX_TASS_PYTHON:-}" ]; then echo "$MYTAX_TASS_PYTHON"; return; fi
    if [ -f "$REPO/.mytax-env.json" ]; then
        local prefix
        prefix=$(sed -n 's/.*"prefix"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO/.mytax-env.json" | head -1)
        if [ -n "$prefix" ] && [ -x "$prefix/bin/python" ]; then echo "$prefix/bin/python"; return; fi
    fi
    command -v python3
}

case "$MODE" in
submodule)
    command -v git >/dev/null || die "git is required for --submodule"
    git -C "$REPO" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "$REPO is not a git repository; use --clone instead"
    if git -C "$REPO" config -f .gitmodules --get "submodule.$SUBMODULE_PATH.path" >/dev/null 2>&1; then
        say "Updating submodule $SUBMODULE_PATH"
        git -C "$REPO" submodule update --init --depth 1 "$SUBMODULE_PATH"
    else
        say "Adding $TT_REPO as submodule $SUBMODULE_PATH"
        git -C "$REPO" submodule add --depth 1 -b "$REF" "$TT_REPO" "$SUBMODULE_PATH" 2>/dev/null \
            || git -C "$REPO" submodule add --depth 1 "$TT_REPO" "$SUBMODULE_PATH"
    fi
    sparse_on "$REPO/$SUBMODULE_PATH"
    if [ "$REF" != main ]; then
        git -C "$REPO/$SUBMODULE_PATH" fetch --depth 1 origin "$REF"
        git -C "$REPO/$SUBMODULE_PATH" -c advice.detachedHead=false checkout --detach FETCH_HEAD
    fi
    valid_checkout "$REPO/$SUBMODULE_PATH" || die "the submodule has no usable bin/match_paths.py"
    echo "TaxTriage $(git -C "$REPO/$SUBMODULE_PATH" describe --tags --always) ready in $REPO/$SUBMODULE_PATH"
    echo "Commit .gitmodules and $SUBMODULE_PATH to pin this version for everyone."
    ;;
clone)
    command -v git >/dev/null || die "git is required (or use the Download button in the UI, which falls back to a tarball)"
    tmp="$(dirname "$MANAGED")/.taxtriage-tmp-$$"
    rm -rf "$tmp"; mkdir -p "$tmp"
    say "Fetching $TT_REPO@$REF into $MANAGED"
    git -C "$tmp" init -q
    git -C "$tmp" remote add origin "$TT_REPO.git"
    if [ "$FULL" = 0 ] && git -C "$tmp" sparse-checkout set --no-cone "${SPARSE[@]}" 2>/dev/null; then
        git -C "$tmp" fetch --depth 1 --filter=blob:none origin "$REF"
    else
        git -C "$tmp" fetch --depth 1 origin "$REF"
    fi
    git -C "$tmp" -c advice.detachedHead=false checkout -q --force --detach FETCH_HEAD
    valid_checkout "$tmp" || { rm -rf "$tmp"; die "$REF has no usable bin/match_paths.py"; }
    printf '{\n  "repo": "%s",\n  "ref": "%s",\n  "method": "setup-taxtriage.sh",\n  "commit": "%s",\n  "downloadedAt": "%s"\n}\n' \
        "$TT_REPO" "$REF" "$(git -C "$tmp" rev-parse --short=10 HEAD)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp/.mytax-source.json"
    rm -rf "$MANAGED.old"; [ -d "$MANAGED" ] && mv "$MANAGED" "$MANAGED.old"
    mv "$tmp" "$MANAGED"; rm -rf "$MANAGED.old"
    echo "TaxTriage $(git -C "$MANAGED" describe --tags --always) ready in $MANAGED"
    ;;
path)
    case "$LOCAL" in "~/"*) LOCAL="$HOME${LOCAL#\~}" ;; esac
    LOCAL="$(cd "$LOCAL" 2>/dev/null && pwd)" || die "folder not found"
    [ "$(basename "$LOCAL")" = bin ] && LOCAL="$(dirname "$LOCAL")"
    valid_checkout "$LOCAL" || die "$LOCAL has no usable bin/match_paths.py"
    mkdir -p "$(dirname "$SETTINGS")"
    py="$(mytax_python)"
    "$py" - "$SETTINGS" "$LOCAL" <<'PY'
import json, os, sys
path, local = sys.argv[1], sys.argv[2]
cfg = {}
if os.path.exists(path):
    with open(path) as fh:
        cfg = json.load(fh)
cfg["path"] = local
with open(path, "w") as fh:
    json.dump(cfg, fh, indent=2)
PY
    echo "Mytax2 will use $LOCAL (saved in $SETTINGS; restart the server or re-check in the UI)."
    ;;
python)
    py="$(mytax_python)"
    say "Installing TASS Python packages for $py"
    if [ -n "${CONDA_PREFIX:-}" ] && [ "$py" = "$CONDA_PREFIX/bin/python" ] && command -v conda >/dev/null; then
        tool=conda; command -v mamba >/dev/null && tool=mamba
        "$tool" install -y -p "$CONDA_PREFIX" -c conda-forge -c bioconda ${PY_PKGS/matplotlib/matplotlib-base}
    else
        # shellcheck disable=SC2086
        "$py" -m pip install $PY_PKGS
    fi
    ;;
status)
    py="$(mytax_python)"
    echo "TaxTriage checkouts (first usable one wins):"
    custom=""
    [ -f "$SETTINGS" ] && custom=$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$SETTINGS" | head -1)
    for entry in "local path|$custom" "\$MYTAX_TAXTRIAGE_DIR|${MYTAX_TAXTRIAGE_DIR:-}" "submodule|$REPO/$SUBMODULE_PATH" "submodule|$REPO/taxtriage" "downloaded|$MANAGED"; do
        label="${entry%%|*}"; dir="${entry#*|}"
        [ -n "$dir" ] || continue
        if valid_checkout "$dir"; then state="usable"; else state="not usable"; fi
        printf "  %-22s %-12s %s\n" "$label" "$state" "$dir"
    done
    echo
    echo "Python for TASS: $py"
    "$py" - <<'PY' || true
import importlib
missing = []
for m in ("pysam", "pandas", "numpy", "scipy", "sourmash", "matplotlib", "seaborn", "Bio", "openpyxl", "tqdm"):
    try:
        importlib.import_module(m)
    except Exception:
        missing.append(m)
print("  all packages present" if not missing else "  missing: " + ", ".join(missing) + "  (bash scripts/setup-taxtriage.sh --python-deps)")
PY
    ;;
esac
