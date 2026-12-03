#!/usr/bin/env bash
# Verify that the active environment (conda env or venv) has what Mytax2 needs.
#
#   bash scripts/check-env.sh            # after `conda activate mytax2`
#                                        # or `source venvs/mytax2/bin/activate`
#
# Exit status 0 when every REQUIRED item is present; optional items only warn.
# Written for bash 3.2 (macOS's /bin/bash).

missing_required=0
missing_optional=0

if [ -t 1 ]; then G=$'\033[32m'; R=$'\033[31m'; Y=$'\033[33m'; D=$'\033[2m'; N=$'\033[0m'; else G=; R=; Y=; D=; N=; fi

# check_bin <required|optional> <binary> <version command> <what it is for>
check_bin() {
    local need="$1" bin="$2" vcmd="$3" what="$4" path ver
    path=$(command -v "$bin" 2>/dev/null)
    if [ -n "$path" ]; then
        ver=$(eval "$vcmd" 2>&1 | grep -m1 -v '^[[:space:]]*$' | cut -c1-60)
        printf "  ${G}ok${N}   %-20s %-34s ${D}%s${N}\n" "$bin" "${ver:-}" "$path"
    elif [ "$need" = required ]; then
        printf "  ${R}MISS${N} %-20s ${R}%s (required)${N}\n" "$bin" "$what"
        missing_required=$((missing_required + 1))
    else
        printf "  ${Y}miss${N} %-20s ${Y}%s (optional)${N}\n" "$bin" "$what"
        missing_optional=$((missing_optional + 1))
    fi
}

# check_py <required|optional> <module> <what it is for>
check_py() {
    local need="$1" mod="$2" what="$3" ver
    if ver=$(python3 -c "import $mod as m; print(getattr(m, '__version__', 'installed'))" 2>/dev/null); then
        printf "  ${G}ok${N}   %-20s %s\n" "python: $mod" "$ver"
    elif [ "$need" = required ]; then
        printf "  ${R}MISS${N} %-20s ${R}%s (required)${N}\n" "python: $mod" "$what"
        missing_required=$((missing_required + 1))
    else
        printf "  ${Y}miss${N} %-20s ${Y}%s (optional)${N}\n" "python: $mod" "$what"
        missing_optional=$((missing_optional + 1))
    fi
}

echo "Mytax2 environment check"
if [ -n "$CONDA_PREFIX" ] && [ -z "$VIRTUAL_ENV" ]; then echo "  conda env: $CONDA_PREFIX"; fi
if [ -n "$VIRTUAL_ENV" ]; then echo "  venv:      $VIRTUAL_ENV"; fi
echo
echo "Runtimes"
check_bin required python3 "python3 --version" "Python 3"
check_bin required node    "node --version"    "Node.js (server + frontend)"
check_bin required npm     "npm --version"     "npm (frontend packages)"
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)
if [ -n "$node_major" ] && [ "$node_major" -lt 18 ]; then
    echo "  ${Y}warn${N} node $node_major is old; Node 20-22 is recommended"
fi
echo
echo "Classification"
check_bin required kraken2             "kraken2 --version" "core classifier"
check_bin required combine_kreports.py "echo KrakenTools"  "KrakenTools, merges per-file reports"
check_bin optional bracken             "bracken -v"        "Bracken classifier"
check_bin optional minimap2            "minimap2 --version" "minimap2 classifier"
check_bin optional samtools            "samtools --version" "minimap2 BAM handling"
check_bin optional fastp               "fastp --version"   "read pre-filtering"
check_bin optional "${MYTAX_PERSEUS_BIN:-perseus}" "${MYTAX_PERSEUS_BIN:-perseus} --version" "Perseus classifier"
echo
echo "Utilities"
check_bin optional jq      "jq --version"      "JSON tool used by helper scripts"
check_bin optional gawk    "gawk --version"    "awk used by helper scripts"
check_bin optional blastn  "blastn -version"   "BLAST"
check_bin optional esearch "echo entrez-direct" "NCBI entrez-direct"
echo
echo "Python packages"
check_py required pandas  "report generation (server/src)"
check_py required anytree "report generation (server/src)"
check_py optional Bio     "biopython"
check_py optional torch   "Perseus model"
check_py optional ete3    "Perseus taxonomy"

echo
echo "TASS scoring (optional, minimap2 samples)"
check_py optional pysam    "TASS: BAM reading"
check_py optional sourmash "TASS: MinHash sketches"
check_py optional scipy    "TASS: scoring"
check_py optional seaborn  "TASS: plots"
check_py optional openpyxl "TASS: removal stats"
tt_found=""
tt_settings="$HOME/.config/mytax2/taxtriage.json"
tt_custom=""
[ -f "$tt_settings" ] && tt_custom=$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$tt_settings" | head -1)
for d in "$tt_custom" "${MYTAX_TAXTRIAGE_DIR:-}" "$(dirname "$0")/../external/taxtriage" "$(dirname "$0")/../taxtriage" "$HOME/.config/mytax2/tools/taxtriage"; do
    if [ -n "$d" ] && [ -f "$d/bin/match_paths.py" ]; then tt_found="$d"; break; fi
done
if [ -n "$tt_found" ]; then
    printf "  ${G}ok${N}   %-20s %s\n" "TaxTriage" "$tt_found"
else
    printf "  ${Y}miss${N} %-20s ${Y}%s${N}\n" "TaxTriage" "not found; bash scripts/setup-taxtriage.sh --clone (or --submodule), or Download in the UI"
fi

perseus_db="${MYTAX_PERSEUS_DB:-$HOME/.config/mytax2/databases/perseus_ete3}"
echo
if [ -s "$perseus_db/taxa.sqlite" ]; then
    echo "Perseus taxonomy: ${G}ready${N} ($perseus_db)"
else
    echo "Perseus taxonomy: ${D}not built yet; the first Perseus job builds it, or run: bash scripts/install.sh --perseus-db-only${N}"
fi
if [ ! -d node_modules ] && [ ! -d "$(dirname "$0")/../node_modules" ]; then
    echo "npm packages:     ${Y}node_modules missing; run: npm install${N}"
fi

echo
if [ "$missing_required" -gt 0 ]; then
    echo "${R}$missing_required required item(s) missing.${N}"
    exit 1
fi
if [ "$missing_optional" -gt 0 ]; then
    echo "${G}Required items present${N} (${missing_optional} optional item(s) missing; the matching features stay unavailable)."
else
    echo "${G}Everything present.${N}"
fi
exit 0
