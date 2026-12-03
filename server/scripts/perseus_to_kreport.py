#!/usr/bin/env python3
"""
perseus_to_kreport.py

Rebuild a Kraken2-style report from Perseus' per-read output so Perseus can act
as a drop-in classifier inside Mytax2 (combine_kreports.py and the sunburst /
Sankey / heatmap views all consume the Kraken2 report format).

Perseus (https://github.com/matnguyen/Perseus) does not classify reads itself:
it takes Kraken2's per-read output, scores each call at every canonical rank and
either keeps it, backs it off to a lineage-consistent ancestor, or turns it into
"unclassified". Its `filter` output is a TSV with one row per read:

    classified  sequence_id  kraken_taxonomy  length  kraken_taxid
    perseus_taxid  perseus_taxonomy  chosen_rank  chosen_prob_at_rank  prob_<rank>...

Because Perseus only ever moves a read UP its Kraken2 lineage (or drops it), every
taxon it can assign is already a node in the Kraken2 report for the same file.
So instead of needing a separate taxdump we reuse that report as the tree:

  1. parse the Kraken2 report -> ordered nodes with parent links (from indent),
  2. recount each node's *direct* reads from the Perseus assignments,
  3. recompute clade counts / percentages and write the report back out in the
     same order, dropping taxa that no longer have any reads.

Placement per read, most to least preferred:
  * perseus_taxid, when it is in the tree (normally an ancestor-or-self of the
    Kraken2 call);
  * otherwise the ancestor of the Kraken2 call at Perseus' `chosen_rank` (covers
    taxid drift between the Kraken2 DB taxonomy and Perseus' ETE3/NCBI copy);
  * otherwise the read is counted at root and reported as "unplaced".
Reads Perseus leaves without a confident rank (perseus_taxid empty/0) and reads
Kraken2 never classified are counted as unclassified.

Standard library only; Python >= 3.8.
"""

import argparse
import csv
import sys

# Perseus canonical rank -> Kraken2 report rank codes, in preference order.
# Perseus folds kingdom/domain into "superkingdom".
RANK_CODES = {
    "superkingdom": ("D", "K"),
    "phylum": ("P",),
    "class": ("C",),
    "order": ("O",),
    "family": ("F",),
    "genus": ("G",),
    "species": ("S",),
}


def log(msg):
    sys.stderr.write("[mytax] perseus convert: %s\n" % msg)


def parse_args():
    p = argparse.ArgumentParser(description="Convert Perseus filter output to a Kraken2-style report")
    p.add_argument("--kreport", required=True, help="Kraken2 report for the same reads (used as the taxonomy tree)")
    p.add_argument("--perseus", required=True, help="Perseus `filter` output TSV")
    p.add_argument("--report", required=True, help="Output Kraken2-style report path")
    return p.parse_args()


def read_kreport(path):
    """Return (nodes, by_taxid). Each node: dict(taxid, rank, name, depth, parent)."""
    nodes = []
    by_taxid = {}
    stack = []  # (depth, index)
    with open(path) as fh:
        for raw in fh:
            line = raw.rstrip("\n")
            if not line.strip():
                continue
            cols = line.split("\t")
            # 6 columns normally; 8 with --report-minimizer-data.
            if len(cols) < 6:
                continue
            rank, taxid_s, name_col = cols[-3], cols[-2], cols[-1]
            try:
                taxid = int(taxid_s)
            except ValueError:
                continue
            stripped = name_col.lstrip(" ")
            depth = (len(name_col) - len(stripped)) // 2
            if taxid == 0 or rank == "U":
                # unclassified line: not part of the tree
                continue
            while stack and stack[-1][0] >= depth:
                stack.pop()
            parent = stack[-1][1] if stack else None
            idx = len(nodes)
            nodes.append({"taxid": taxid, "rank": rank, "name": stripped, "depth": depth, "parent": parent})
            by_taxid.setdefault(taxid, idx)
            stack.append((depth, idx))
    return nodes, by_taxid


def ancestors(nodes, idx):
    """Yield idx and every ancestor index up to the root."""
    while idx is not None:
        yield idx
        idx = nodes[idx]["parent"]


def to_int(value):
    try:
        v = int(float(value))
        return v
    except (TypeError, ValueError):
        return 0


def main():
    args = parse_args()
    nodes, by_taxid = read_kreport(args.kreport)
    root_idx = by_taxid.get(1)
    if root_idx is None and nodes:
        root_idx = 0

    direct = [0] * len(nodes)
    unclassified = 0
    stats = {"total": 0, "kept": 0, "backed_off": 0, "to_unclassified": 0,
             "kraken_unclassified": 0, "rank_fallback": 0, "unplaced": 0}

    csv.field_size_limit(min(sys.maxsize, 2 ** 31 - 1))
    with open(args.perseus, newline="") as fh:
        reader = csv.DictReader(fh, delimiter="\t")
        for row in reader:
            stats["total"] += 1
            if (row.get("classified") or "").strip() == "U":
                unclassified += 1
                stats["kraken_unclassified"] += 1
                continue
            k_tax = to_int(row.get("kraken_taxid"))
            p_tax = to_int(row.get("perseus_taxid"))
            if p_tax <= 0:
                unclassified += 1
                stats["to_unclassified"] += 1
                continue

            k_idx = by_taxid.get(k_tax)
            p_idx = by_taxid.get(p_tax)
            target = None
            if p_idx is not None:
                target = p_idx
            elif k_idx is not None:
                codes = RANK_CODES.get((row.get("chosen_rank") or "").strip().lower(), ())
                for code in codes:
                    for a in ancestors(nodes, k_idx):
                        if nodes[a]["rank"] == code:
                            target = a
                            break
                    if target is not None:
                        break
                if target is not None:
                    stats["rank_fallback"] += 1
            if target is None:
                if root_idx is None:
                    unclassified += 1
                    stats["to_unclassified"] += 1
                    continue
                target = root_idx
                stats["unplaced"] += 1

            direct[target] += 1
            if nodes[target]["taxid"] == k_tax:
                stats["kept"] += 1
            else:
                stats["backed_off"] += 1

    # clade counts: children always follow their parent in report order, so a
    # reverse pass accumulates each subtree into its parent.
    clade = list(direct)
    for i in range(len(nodes) - 1, -1, -1):
        par = nodes[i]["parent"]
        if par is not None:
            clade[par] += clade[i]

    total = unclassified + (clade[root_idx] if root_idx is not None else sum(direct))
    if total == 0:
        total_div = 1
    else:
        total_div = total

    def pct(n):
        return "%6.2f" % (100.0 * n / total_div)

    with open(args.report, "w") as out:
        if unclassified > 0 or total == 0:
            out.write("%s\t%d\t%d\tU\t0\tunclassified\n" % (pct(unclassified), unclassified, unclassified))
        for i, n in enumerate(nodes):
            if clade[i] <= 0 and i != root_idx:
                continue
            out.write("%s\t%d\t%d\t%s\t%d\t%s%s\n" % (
                pct(clade[i]), clade[i], direct[i], n["rank"], n["taxid"], "  " * n["depth"], n["name"]))

    log("%d reads: %d kept at Kraken2 call, %d backed off to a higher rank, %d made unclassified by Perseus, "
        "%d unclassified by Kraken2%s%s" % (
            stats["total"], stats["kept"], stats["backed_off"], stats["to_unclassified"],
            stats["kraken_unclassified"],
            (", %d placed via rank fallback" % stats["rank_fallback"]) if stats["rank_fallback"] else "",
            (", %d unplaced (counted at root)" % stats["unplaced"]) if stats["unplaced"] else ""))


if __name__ == "__main__":
    main()
