#!/usr/bin/env python3
"""
tass_prepare.py — gather everything TaxTriage's match_paths.py needs to score
a sample's minimap2 alignments (TASS), from what Mytax2 already has on disk.

Inputs
------
--bam      the sample's merged, coordinate-sorted + indexed BAM
--ref      the minimap2 reference the sample was aligned against (FASTA,
           FASTA.gz, or an .mmi index)
--outdir   where to write the files below (the sample's tass/ folder)

Outputs (in --outdir)
---------------------
match.tsv          accession <TAB> taxid <TAB> name, for every reference with
                   alignments (match_paths.py -m). taxids come from the same
                   seqid2taxid.map the minimap2 report converter uses (beside
                   the reference, or ~/.cache/mytax2/maps/), names from the
                   converter's <ref>.lineage.json cache when it exists.
refs.subset.fasta  the sequences of those references only (match_paths.py -f).
                   match_paths sketches every FASTA record it is given, so
                   handing it the whole reference (e.g. all of RefSeq viral)
                   would cost minutes per pass for references nobody hit.
                   Plain-gzip references are decompressed ONCE into the cache
                   dir and indexed there; bgzip / plain FASTAs are used in
                   place (an index is built in the cache dir if the
                   reference folder is read-only).

stdout: one JSON line describing what was found:
  {"total_reads", "mapped_reads", "hit_refs", "with_taxid", "fasta",
   "fasta_source", "taxdump", "map_entries", "warnings": [...]}
"""
import argparse
import gzip
import hashlib
import json
import os
import shutil
import sys
import time

import pysam

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from minimap2_to_kreport import (  # noqa: E402  (shared map/taxdump discovery)
    find_taxdump, load_seqid2taxid, strip_ref_ext,
)

FASTA_EXTS = (".fasta", ".fa", ".fna", ".ffn", ".fas")
T0 = time.time()


def log(msg):
    sys.stderr.write(f"[mytax] tass prepare [+{time.time() - T0:.1f}s]: {msg}\n")
    sys.stderr.flush()


def parse_args():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--bam", required=True)
    p.add_argument("--ref", required=True, help="minimap2 reference (FASTA[.gz] or .mmi)")
    p.add_argument("--outdir", required=True)
    p.add_argument("--map", default=None, help="explicit seqid2taxid.map")
    p.add_argument("--taxdump", default=None, help="folder with nodes.dmp + names.dmp")
    p.add_argument("--fasta", default=None, help="explicit FASTA for the reference (e.g. when --ref is an .mmi)")
    p.add_argument("--cache-dir", default=os.path.expanduser("~/.cache/mytax2/tass"))
    p.add_argument("--min-reads", type=int, default=1, help="references with fewer primary hits are left out")
    return p.parse_args()


# --- counts -------------------------------------------------------------------
def bam_counts(bam):
    """(total primary reads incl. unmapped, primary mapped reads, {ref: primary hits})."""
    total = int(pysam.view("-c", "-F", "0x900", bam).strip() or 0)
    hits = {}
    mapped = 0
    # idxstats counts every mapped record (secondary/supplementary too); a
    # stream of primary records is exact and still a single pass.
    with pysam.AlignmentFile(bam, "rb") as fh:
        for rec in fh.fetch(until_eof=True):
            if rec.is_unmapped or rec.is_secondary or rec.is_supplementary:
                continue
            mapped += 1
            hits[rec.reference_name] = hits.get(rec.reference_name, 0) + 1
    return total, mapped, hits


# --- reference FASTA ----------------------------------------------------------
def find_fasta(ref, explicit, warnings):
    """A FASTA holding the reference sequences, or None (e.g. an .mmi alone)."""
    if explicit:
        if os.path.isfile(explicit):
            return explicit
        warnings.append(f"FASTA {explicit} not found")
    low = ref.lower()
    if not low.endswith(".mmi"):
        return ref
    # foo.fasta.map-ont.mmi (Mytax2's own cache) -> foo.fasta; foo.mmi -> foo.fa/...
    stem = ref[:-4]
    for preset in (".map-ont", ".map-pb", ".map-hifi", ".sr", ".asm5", ".asm10", ".asm20"):
        if stem.endswith(preset):
            stem = stem[: -len(preset)]
    cands = [stem] if os.path.basename(stem).lower().endswith(tuple(e + z for e in FASTA_EXTS for z in ("", ".gz"))) else []
    base = strip_ref_ext(stem)
    for ext in FASTA_EXTS:
        cands += [base + ext, base + ext + ".gz"]
    for c in cands:
        if os.path.isfile(c):
            return c
    warnings.append(
        f"{os.path.basename(ref)} is a minimap2 index and no FASTA was found beside it; "
        "scoring without the MinHash/ANI term (set a FASTA next to the .mmi to enable it)"
    )
    return None


def is_gzip(path):
    with open(path, "rb") as fh:
        return fh.read(2) == b"\x1f\x8b"


def fingerprint(path):
    st = os.stat(path)
    key = f"{os.path.abspath(path)}:{st.st_size}:{int(st.st_mtime)}"
    return hashlib.sha1(key.encode()).hexdigest()[:12]


def _open_indexed(path):
    try:
        return pysam.FastaFile(path)
    except (OSError, ValueError):
        return None


def indexed_fasta(fasta, cache_dir):
    """A pysam.FastaFile for `fasta`, building/caching what's needed. -> (FastaFile, how)."""
    # 1. already indexed (plain or bgzip with .fai/.gzi) -- or indexable in place
    fa = _open_indexed(fasta)
    if fa is not None:
        return fa, "indexed in place"
    gz = is_gzip(fasta)
    if not gz and os.access(os.path.dirname(os.path.abspath(fasta)), os.W_OK):
        try:
            pysam.faidx(fasta)
            fa = _open_indexed(fasta)
            if fa is not None:
                return fa, "indexed in place"
        except pysam.SamtoolsError:
            pass
    os.makedirs(cache_dir, exist_ok=True)
    tag = fingerprint(fasta)
    base = os.path.basename(fasta)
    if gz:
        base = base[:-3] if base.endswith(".gz") else base
    cached = os.path.join(cache_dir, f"{tag}-{base}")
    # 2. bgzip that just lacks an index, or a plain FASTA in a read-only folder:
    #    a symlink in the cache gets the index instead.
    if not os.path.exists(cached):
        if gz:
            # bgzip files are also gzip; try indexing a symlink to it first
            link = cached + ".gz"
            if not os.path.lexists(link):
                os.symlink(os.path.abspath(fasta), link)
            fa = _open_indexed(link) if os.path.exists(link + ".fai") else None
            if fa is not None:
                return fa, "bgzip, indexed in cache"
            try:
                pysam.faidx(link)
                fa = _open_indexed(link)
                if fa is not None:
                    return fa, "bgzip, indexed in cache"
            except pysam.SamtoolsError:
                pass
            # 3. plain gzip: decompress once
            log(f"decompressing {fasta} once into {cached} (plain gzip cannot be indexed)")
            tmp = f"{cached}.tmp.{os.getpid()}"
            with gzip.open(fasta, "rb") as src, open(tmp, "wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
            os.replace(tmp, cached)
        elif not os.path.lexists(cached):
            os.symlink(os.path.abspath(fasta), cached)
    if not os.path.exists(cached + ".fai"):
        pysam.faidx(cached)
    fa = _open_indexed(cached)
    if fa is None:
        raise RuntimeError(f"could not index {fasta}")
    return fa, "cached copy" if gz else "indexed in cache"


def write_subset(fa, refs, out, warnings):
    names = set(fa.references)
    missing = [r for r in refs if r not in names]
    if missing:
        warnings.append(
            f"{len(missing)} aligned reference(s) are not in the FASTA (e.g. {missing[0]}); "
            "they are scored from the BAM only"
        )
    n = 0
    tmp = f"{out}.tmp.{os.getpid()}"
    with open(tmp, "w") as fh:
        for r in refs:
            if r not in names:
                continue
            seq = fa.fetch(r)
            fh.write(f">{r}\n")
            for i in range(0, len(seq), 80):
                fh.write(seq[i:i + 80])
                fh.write("\n")
            n += 1
    os.replace(tmp, out)
    return n


# --- taxids / names --------------------------------------------------------------
def lineage_names(ref):
    """taxid -> name from the minimap2 converter's <ref>.lineage.json cache."""
    path = strip_ref_ext(ref) + ".lineage.json"
    try:
        with open(path) as fh:
            cache = json.load(fh)
    except (OSError, ValueError):
        return {}
    out = {}
    for tid, lin in cache.items():
        if lin and isinstance(lin, list) and len(lin[-1]) >= 3:
            out[str(tid)] = lin[-1][2]
    return out


def main():
    a = parse_args()
    warnings = []
    os.makedirs(a.outdir, exist_ok=True)

    total, mapped, hits = bam_counts(a.bam)
    refs = sorted((r for r, n in hits.items() if n >= a.min_reads), key=lambda r: -hits[r])
    log(f"{total:,} reads, {mapped:,} aligned, {len(refs):,} reference(s) with >= {a.min_reads} hit(s)")

    fasta = find_fasta(a.ref, a.fasta, warnings)
    taxmap = load_seqid2taxid(a.ref, a.map)
    names = lineage_names(a.ref)
    if not taxmap and fasta and fasta != a.ref:
        # an .mmi chosen as the reference: the map usually sits beside the FASTA
        taxmap = load_seqid2taxid(fasta, None)
        names = names or lineage_names(fasta)
    with_taxid = 0
    tmp = os.path.join(a.outdir, f"match.tsv.tmp.{os.getpid()}")
    with open(tmp, "w") as fh:
        fh.write("accession\ttaxid\tname\n")
        for r in refs:
            tid = taxmap.get(r)
            if not tid:
                continue
            with_taxid += 1
            nm = names.get(str(tid), "").replace("\t", " ")
            fh.write(f"{r}\t{tid}\t{nm}\n")
    os.replace(tmp, os.path.join(a.outdir, "match.tsv"))
    if refs and with_taxid < len(refs):
        warnings.append(
            f"{len(refs) - with_taxid} of {len(refs)} aligned reference(s) have no taxid in the "
            "seqid2taxid.map; they are reported under their accession"
        )

    nodes, _names = find_taxdump(a.ref, None, None, a.taxdump)
    if not nodes and fasta and fasta != a.ref:
        nodes, _names = find_taxdump(fasta, None, None, None)
    taxdump = os.path.dirname(nodes) if nodes else None
    if not taxdump:
        warnings.append("no NCBI taxdump found (nodes.dmp/names.dmp); organisms cannot be grouped by rank")

    fasta_out = None
    fasta_source = None
    if fasta and refs:
        try:
            fa, how = indexed_fasta(fasta, a.cache_dir)
            out = os.path.join(a.outdir, "refs.subset.fasta")
            n = write_subset(fa, refs, out, warnings)
            fa.close()
            if n:
                fasta_out = out
                fasta_source = f"{fasta} ({how})"
            log(f"wrote {n} reference sequence(s) to {out}")
        except Exception as e:  # noqa: BLE001 - never let the FASTA step block scoring
            warnings.append(f"could not read reference FASTA {fasta}: {e}; scoring without the MinHash/ANI term")

    print(json.dumps({
        "total_reads": total,
        "mapped_reads": mapped,
        "hit_refs": len(refs),
        "with_taxid": with_taxid,
        "fasta": fasta_out,
        "fasta_source": fasta_source,
        "taxdump": taxdump,
        "map_entries": len(taxmap),
        "warnings": warnings,
    }))


if __name__ == "__main__":
    main()
