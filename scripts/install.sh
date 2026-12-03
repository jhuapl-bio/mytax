#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Mytax2 installer: pick a conda env (the usual way) or a Python venv.
#
#   bash scripts/install.sh              # asks which one
#   bash scripts/install.sh --conda      # conda env "mytax2" from environment.yml
#   bash scripts/install.sh --venv       # venv at <repo>/venvs/mytax2
#
# Both routes install the same things: Python + the report scripts' packages,
# Node, kraken2, KrakenTools, bracken, fastp, minimap2, samtools, BLAST,
# entrez-direct, jq, gawk and Perseus, then run `npm install` and
# scripts/check-env.sh.
#
#   conda route: everything from environment.yml in one conda env.
#   venv route:  Python packages from requirements.txt via pip; the compiled
#                command-line tools (not pip-installable) go into
#                <venv>/tools via micromamba, a single downloaded binary, so
#                no conda installation is needed. `activate` puts both on PATH.
#
# Re-running updates an existing env/venv in place; --force recreates it.
#
# The chosen method + location are recorded in .mytax-env.json (repo root,
# git-ignored). server/envconfig.mjs reads it at startup and puts that env's
# bin directories on PATH, so `npm run server` / `npm run serveBoth` work
# without activating anything first.
# Written for bash 3.2 (macOS's /bin/bash).
# -----------------------------------------------------------------------------
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE=""
NAME="mytax2"
PREFIX=""
PY=""
NO_TOOLS=0
CPU_TORCH=0
NO_PERSEUS=0
NO_TASS=0
WITH_TAXTRIAGE=0
PERSEUS_DB=0
PERSEUS_DB_ONLY=0
SKIP_NPM=0
FORCE=0

usage() {
    cat <<'EOF'
Usage: bash scripts/install.sh [--conda | --venv] [options]

Choose one (asked interactively if omitted):
  --conda             Conda env from environment.yml (needs conda or mamba)
  --venv              Python venv (default <repo>/venvs/mytax2); no conda needed

Options:
  --name NAME         conda: env name (default: mytax2)
  --prefix DIR        conda: create the env at DIR instead of by name
                      venv:  venv location (default: <repo>/venvs/mytax2)
  --python BIN        venv: Python interpreter to use (3.10-3.12 preferred)
  --no-tools          venv: skip the command-line tools (bring your own on PATH)
  --cpu-torch         venv: install CPU-only PyTorch (Linux without a GPU;
                      avoids multi-GB CUDA wheels). Not needed on macOS.
  --no-perseus        Leave out Perseus (and PyTorch)
  --no-tass           Leave out the Python packages for TASS scoring (pysam,
                      sourmash, scipy, seaborn, ...)
  --with-taxtriage    Also fetch TaxTriage (the scripts TASS scoring runs) into
                      ~/.config/mytax2/tools/taxtriage. Or use a submodule:
                      bash scripts/setup-taxtriage.sh --submodule
  --perseus-db        Also build Perseus' NCBI taxonomy now (downloads the NCBI
                      taxdump) instead of on the first Perseus job
  --perseus-db-only   Only build the Perseus taxonomy (uses `perseus` on PATH)
  --skip-npm          Don't run `npm install`
  --force             Delete and recreate the env/venv instead of updating it
  -h, --help          Show this help
EOF
}

die() { echo "error: $*" >&2; exit 1; }
say() { echo; echo "==> $*"; }
warn() { echo "warning: $*" >&2; }

while [ $# -gt 0 ]; do
    case "$1" in
        --conda) MODE=conda ;;
        --venv) MODE=venv ;;
        --name) NAME="${2:?--name needs a value}"; shift ;;
        --prefix) PREFIX="${2:?--prefix needs a value}"; shift ;;
        --python) PY="${2:?--python needs a value}"; shift ;;
        --no-tools) NO_TOOLS=1 ;;
        --cpu-torch) CPU_TORCH=1 ;;
        --no-perseus) NO_PERSEUS=1 ;;
        --no-tass) NO_TASS=1 ;;
        --with-taxtriage) WITH_TAXTRIAGE=1 ;;
        --perseus-db) PERSEUS_DB=1 ;;
        --perseus-db-only) PERSEUS_DB_ONLY=1 ;;
        --skip-npm) SKIP_NPM=1 ;;
        --force) FORCE=1 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown option: $1" ;;
    esac
    shift
done

# expand a leading ~ in --prefix / --python
case "$PREFIX" in "~"|"~/"*) PREFIX="$HOME${PREFIX#\~}" ;; esac
case "$PY" in "~/"*) PY="$HOME${PY#\~}" ;; esac

TMPFILES=""
cleanup() { [ -n "$TMPFILES" ] && rm -rf $TMPFILES; return 0; }
trap cleanup EXIT

# ---- Perseus taxonomy -------------------------------------------------------
build_perseus_db() {
    local db="${MYTAX_PERSEUS_DB:-$HOME/.config/mytax2/databases/perseus_ete3}"
    local bin="${MYTAX_PERSEUS_BIN:-perseus}"
    command -v "$bin" >/dev/null 2>&1 || die "'$bin' not found on PATH; activate the env/venv first"
    if [ -s "$db/taxa.sqlite" ]; then
        say "Perseus taxonomy already present: $db"
        return 0
    fi
    say "Building Perseus NCBI taxonomy in $db (downloads NCBI taxdump; takes a few minutes)"
    local work; work="$(mktemp -d)"; TMPFILES="$TMPFILES $work"
    mkdir -p "$(dirname "$db")"
    # perseus setup downloads taxdump.tar.gz into the current directory
    (cd "$work" && "$bin" setup "$db")
}

if [ "$PERSEUS_DB_ONLY" = 1 ]; then
    build_perseus_db
    exit 0
fi

# ---- choose mode ------------------------------------------------------------
if [ -z "$MODE" ]; then
    if [ -t 0 ]; then
        echo "How should Mytax2 be installed?"
        echo "  1) conda env '$NAME' from environment.yml (the usual way; needs conda/mamba)"
        echo "  2) Python venv in ${PREFIX:-$REPO/venvs/mytax2} (no conda needed; tools via micromamba)"
        read -r -p "Choose [1/2]: " ans
        case "$ans" in
            1|conda) MODE=conda ;;
            2|venv) MODE=venv ;;
            *) die "please answer 1 or 2" ;;
        esac
    else
        usage >&2
        die "pass --conda or --venv"
    fi
fi

# filtered copy of a file without Perseus lines (for --no-perseus)
without_perseus() {
    local src="$1" out
    out="$(mktemp "${TMPDIR:-/tmp}/mytax2-env.XXXXXX")"; TMPFILES="$TMPFILES $out"
    sed -E '/^[[:space:]]*(-[[:space:]]*)?perseus/d' "$src" > "$out"
    echo "$out"
}

# filtered copy of a file without the TASS-scoring lines (marked "# tass")
without_tass() {
    local src="$1" out
    out="$(mktemp "${TMPDIR:-/tmp}/mytax2-env.XXXXXX")"; TMPFILES="$TMPFILES $out"
    sed -E '/#[[:space:]]*tass[[:space:]]*$/d' "$src" > "$out"
    echo "$out"
}

# =============================================================================
# conda route
# =============================================================================
conda_install() {
    local tool envfile ver major minor exists=0
    local -a target
    if command -v mamba >/dev/null 2>&1; then tool=mamba
    elif command -v conda >/dev/null 2>&1; then tool=conda
    else die "conda/mamba not found. Install Miniforge (https://github.com/conda-forge/miniforge) or use --venv."
    fi

    envfile="$REPO/environment.yml"
    [ "$NO_PERSEUS" = 1 ] && envfile="$(without_perseus "$envfile")"
    [ "$NO_TASS" = 1 ] && envfile="$(without_tass "$envfile")"

    # Old conda (< 23.10) defaults to the classic solver, which takes ages on
    # this env. Use libmamba when the plugin is installed; otherwise say how.
    export CONDA_CHANNEL_PRIORITY=strict
    if [ "$tool" = conda ]; then
        ver="$(conda --version 2>/dev/null | awk '{print $2}')"
        major="${ver%%.*}"; minor="$(echo "$ver" | cut -d. -f2)"
        if [ "${major:-0}" -lt 23 ] || { [ "${major:-0}" -eq 23 ] && [ "${minor:-0}" -lt 10 ]; }; then
            if conda list -n base conda-libmamba-solver 2>/dev/null | grep -q '^conda-libmamba-solver'; then
                export CONDA_SOLVER=libmamba
            else
                warn "conda $ver uses the slow classic solver. To speed this up (recommended), stop and run:"
                warn "    conda install -n base -c conda-forge conda-libmamba-solver && conda config --set solver libmamba"
                warn "or update conda / install Miniforge. Continuing with the classic solver..."
            fi
        fi
    fi

    if [ -n "$PREFIX" ]; then
        target=(-p "$PREFIX")
        [ -d "$PREFIX/conda-meta" ] && exists=1
    else
        target=(-n "$NAME")
        if $tool env list 2>/dev/null | awk '!/^#/ {print $1}' | grep -qx "$NAME"; then exists=1; fi
    fi

    if [ "$exists" = 1 ] && [ "$FORCE" = 1 ]; then
        say "Removing existing env (${target[*]})"
        $tool remove -y --all "${target[@]}"
        exists=0
    fi
    if [ "$exists" = 1 ]; then
        say "Updating existing conda env (${target[*]}) from environment.yml"
        $tool env update "${target[@]}" -f "$envfile" --prune
    else
        say "Creating conda env (${target[*]}) from environment.yml with $tool"
        $tool env create "${target[@]}" -f "$envfile"
    fi

    # Resolve the env's prefix so later steps use its node/python/perseus.
    if [ -n "$PREFIX" ]; then
        ENV_PREFIX="$PREFIX"
    else
        ENV_PREFIX="$($tool env list 2>/dev/null | awk -v n="$NAME" '$1==n {print $NF}' | head -1)"
    fi
    [ -d "$ENV_PREFIX/bin" ] || die "could not locate the env's prefix ($ENV_PREFIX)"
    export PATH="$ENV_PREFIX/bin:$PATH"
    export CONDA_PREFIX="$ENV_PREFIX"
    if [ -n "$PREFIX" ]; then ACTIVATE="conda activate $PREFIX"; else ACTIVATE="conda activate $NAME"; fi
}

# =============================================================================
# venv route
# =============================================================================
pick_python() {
    local c p v fallback=""
    if [ -n "$PY" ]; then
        set -- "$PY"
    else
        set -- python3.12 python3.11 python3.10 \
            "$HOME"/.pyenv/versions/3.12*/bin/python3 "$HOME"/.pyenv/versions/3.11*/bin/python3 \
            "$HOME"/.pyenv/versions/3.10*/bin/python3 \
            /opt/homebrew/bin/python3.12 /usr/local/bin/python3.12 \
            python3 python3.13
    fi
    for c in "$@"; do
        p="$(command -v "$c" 2>/dev/null || true)"
        [ -n "$p" ] && [ -x "$p" ] || continue
        v="$("$p" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || true)"
        case "$v" in
            3.10|3.11|3.12) echo "$p"; return 0 ;;
            3.13) [ -z "$fallback" ] && fallback="$p" ;;
        esac
    done
    if [ -n "$fallback" ]; then
        warn "no Python 3.10-3.12 found; using 3.13 ($fallback), which Perseus supports via pip but is less tested"
        echo "$fallback"; return 0
    fi
    return 1
}

micromamba_platform() {
    case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) echo osx-arm64 ;;
        Darwin-x86_64) echo osx-64 ;;
        Linux-x86_64) echo linux-64 ;;
        Linux-aarch64|Linux-arm64) echo linux-aarch64 ;;
        Linux-ppc64le) echo linux-ppc64le ;;
        *) return 1 ;;
    esac
}

get_micromamba() {
    local plat url dest="$PREFIX/bin/micromamba"
    if command -v micromamba >/dev/null 2>&1; then command -v micromamba; return 0; fi
    if [ -x "$dest" ]; then echo "$dest"; return 0; fi
    plat="$(micromamba_platform)" || die "no micromamba build for $(uname -s)-$(uname -m); re-run with --no-tools and install the tools yourself"
    url="https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-$plat"
    echo "    downloading micromamba ($plat)" >&2
    if command -v curl >/dev/null 2>&1; then curl -fsSL -o "$dest" "$url"
    elif command -v wget >/dev/null 2>&1; then wget -q -O "$dest" "$url"
    else die "need curl or wget to download micromamba"
    fi
    chmod +x "$dest"
    echo "$dest"
}

patch_activate() {
    local act="$PREFIX/bin/activate"
    grep -q '>>> mytax2 tools >>>' "$act" 2>/dev/null && return 0
    cat >> "$act" <<'EOF'

# >>> mytax2 tools >>>
# Command-line tools (kraken2, KrakenTools, minimap2, node, ...) installed by
# mytax's scripts/install.sh. Added after the venv's own bin so `python` and
# `pip` stay the venv's. `deactivate` restores the original PATH.
if [ -d "$VIRTUAL_ENV/tools/bin" ]; then
    PATH="$VIRTUAL_ENV/bin:$VIRTUAL_ENV/tools/bin:$PATH"
    export PATH
    hash -r 2>/dev/null || true
fi
# <<< mytax2 tools <<<
EOF
}

venv_install() {
    local pybin req mm
    PREFIX="${PREFIX:-$REPO/venvs/mytax2}"
    pybin="$(pick_python)" || die "Python 3.10-3.12 not found. On macOS: brew install python@3.12 (or pyenv install 3.12), then re-run, or pass --python /path/to/python3.12"
    say "Using $pybin ($("$pybin" --version 2>&1))"

    if [ -e "$PREFIX" ] && [ ! -f "$PREFIX/pyvenv.cfg" ]; then
        die "$PREFIX exists and is not a venv; choose another --prefix"
    fi
    if [ -f "$PREFIX/pyvenv.cfg" ] && [ "$FORCE" = 1 ]; then
        say "Removing existing venv $PREFIX"
        rm -rf "$PREFIX"
    fi
    if [ -f "$PREFIX/pyvenv.cfg" ]; then
        say "Updating existing venv $PREFIX"
    else
        say "Creating venv $PREFIX"
        mkdir -p "$(dirname "$PREFIX")"
        "$pybin" -m venv "$PREFIX"
    fi

    local vpy="$PREFIX/bin/python"
    "$vpy" -m pip install --upgrade pip wheel >/dev/null

    req="$REPO/requirements.txt"
    [ "$NO_PERSEUS" = 1 ] && req="$(without_perseus "$req")"
    [ "$NO_TASS" = 1 ] && req="$(without_tass "$req")"
    if [ "$NO_PERSEUS" = 0 ]; then
        if [ "$CPU_TORCH" = 1 ]; then
            say "Installing CPU-only PyTorch"
            "$vpy" -m pip install torch --index-url https://download.pytorch.org/whl/cpu
        elif [ "$(uname -s)" = Linux ] && ! "$vpy" -c 'import torch' 2>/dev/null; then
            warn "on Linux, PyPI's default torch wheels bundle CUDA (several GB). Use --cpu-torch if there's no NVIDIA GPU."
        fi
    fi
    say "Installing Python packages from requirements.txt"
    "$vpy" -m pip install --upgrade -r "$req"

    if [ "$NO_TOOLS" = 0 ]; then
        say "Installing command-line tools into $PREFIX/tools (micromamba, envs/tools.yml)"
        mm="$(get_micromamba)"
        export MAMBA_ROOT_PREFIX="$PREFIX/.mamba"
        if [ -d "$PREFIX/tools/conda-meta" ]; then
            "$mm" install -y -p "$PREFIX/tools" -f "$REPO/envs/tools.yml"
        else
            "$mm" create -y -p "$PREFIX/tools" -f "$REPO/envs/tools.yml"
        fi
        "$mm" clean -a -y >/dev/null 2>&1 || true
        patch_activate
    else
        say "Skipping command-line tools (--no-tools): kraken2, combine_kreports.py, node, ... must already be on PATH"
    fi

    export VIRTUAL_ENV="$PREFIX"
    export PATH="$PREFIX/bin:$PREFIX/tools/bin:$PATH"
    unset CONDA_PREFIX || true
    ACTIVATE="source $PREFIX/bin/activate"
}

# Record how/where Mytax2 was installed for server/envconfig.mjs.
write_env_file() {
    local f="$REPO/.mytax-env.json" method="$1" prefix="$2" name="${3:-}"
    printf '{\n  "method": "%s",\n  "prefix": "%s",\n  "name": "%s",\n  "installedAt": "%s"\n}\n' \
        "$method" "$prefix" "$name" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$f"
    say "Recorded $method install at $prefix in .mytax-env.json (used by the server to find its tools)"
}

# =============================================================================
if [ "$MODE" = conda ]; then
    conda_install
    if [ -n "$PREFIX" ]; then write_env_file conda "$ENV_PREFIX" ""; else write_env_file conda "$ENV_PREFIX" "$NAME"; fi
else
    venv_install
    write_env_file venv "$PREFIX" ""
fi

if [ "$SKIP_NPM" = 0 ]; then
    if command -v npm >/dev/null 2>&1; then
        say "Installing npm packages ($(node --version 2>/dev/null))"
        (cd "$REPO" && npm install)
    else
        warn "npm not found; skipping npm install"
    fi
fi

if [ "$PERSEUS_DB" = 1 ] && [ "$NO_PERSEUS" = 0 ]; then
    build_perseus_db
fi

if [ "$WITH_TAXTRIAGE" = 1 ]; then
    say "Fetching TaxTriage for TASS scoring"
    bash "$REPO/scripts/setup-taxtriage.sh" --clone || warn "could not fetch TaxTriage; use the Download button under Backend dependencies later"
fi

say "Checking the environment"
(cd "$REPO" && bash scripts/check-env.sh) || warn "some required items are missing (see above)"

cat <<EOF

Done. Start Mytax2 (the server finds the env by itself via .mytax-env.json):

    cd "$REPO"
    npm run serveBoth          # dev: frontend :8080 + backend :7689

To use the tools in your own shell (kraken2, perseus, ...):

    $ACTIVATE

EOF
