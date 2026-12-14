// ---------------------------------------------------------------------------
// tass.mjs — optional TASS (TaxTriage confidence) scoring for minimap2 samples.
//
// The minimap2 classifier writes one sorted, indexed BAM per FASTQ
// (<outputdir>/<file>.report.bam). TASS needs the whole sample at once, so
// after classification jobs finish a TassScorer, one per sample:
//
//   1. merges the per-file BAMs into tass/merged.bam (incrementally: the
//      previous merged.bam + only the BAMs that are new since; a full merge
//      when one it already holds was rewritten, e.g. by a rerun)
//   2. runs scripts/tass_prepare.py: total/aligned read counts, an
//      accession -> taxid -> name match file from the reference's
//      seqid2taxid.map, and a FASTA of just the references that were hit
//   3. runs TaxTriage's bin/match_paths.py on it (see taxtriage.mjs for
//      where TaxTriage comes from) -> tass/<sample>.paths.json
//   4. condenses that into tass/summary.json for the UI.
//
// Queueing. Scoring is sample-level post-processing, so it does NOT go on the
// per-file classification queue (it would stall every other barcode's
// classification behind a multi-minute Python job). It has its own queue,
// shared by all samples (concurrency 1 by default, $MYTAX_TASS_CONCURRENCY),
// and each scorer is single-flight and debounced:
//   * at most one pass per sample queued or running at any time;
//   * BAMs that land meanwhile are picked up by ONE follow-up pass;
//   * passes are spaced at least `interval` seconds apart (default 60) while
//     reads keep arriving, so a real-time run is re-scored periodically
//     rather than once per FASTQ. The last file always triggers a final pass.
//   * a pass whose input BAMs are unchanged since the last result is skipped.
// ---------------------------------------------------------------------------
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import PQueue from 'p-queue'
import { logger } from './logger.js'
import { killProcessTree } from './controllers.mjs'
import { resolveTaxtriage, tassPathogenSheet, tassPython, checkoutVersion, checkTassPython } from './taxtriage.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PREPARE = path.join(__dirname, 'scripts', 'tass_prepare.py')
const CACHE_DIR = path.join(os.homedir(), '.cache', 'mytax2', 'tass')
const MYTAX_TAXDUMP = path.join(os.homedir(), '.config', 'mytax2', 'databases', 'taxdump')

export const tassQueue = new PQueue({ concurrency: Math.max(1, Number(process.env.MYTAX_TASS_CONCURRENCY) || 1) })

// Body sites TaxTriage knows (docs/samplesheet.md "Sample Types").
export const TASS_SAMPLE_TYPES = ['unknown', 'blood', 'csf', 'sterile', 'nasal', 'oral', 'sputum', 'lung',
    'gut', 'stool', 'skin', 'abscess', 'ear', 'urine', 'vaginal']

export const TASS_DEFAULTS = {
    sampleType: 'unknown',
    minReads: 3,        // match_paths -r (min reads per organism)
    minmapq: 5,         // match_paths --minmapq (TaxTriage's default)
    rank: 'genus',      // match_paths --rank (top-level grouping)
    interval: 60,       // seconds between passes while reads keep arriving
    noReadRemoval: false
}
const SETTLE_MS = 3000          // let a burst of finishing jobs land first
const LOG_TAIL = 200

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const fingerprint = (p) => { try { const st = fs.statSync(p); return st.size > 0 ? `${st.size}:${Math.round(st.mtimeMs)}` : null } catch (e) { return null } }
const exists = (p) => { try { fs.accessSync(p); return true } catch (e) { return false } }

// The seqid2taxid map(s) tass_prepare.py / minimap2_to_kreport.py read for a
// reference. Part of the input key: when an accession gets linked to a taxid
// after scoring (the converter appends to the map), the old TASS result still
// names it by accession, so it must be re-scored.
function taxidMapKey(ref) {
    if (!ref) return ''
    let stem = String(ref)
    for (const ext of ['.fasta.gz', '.fa.gz', '.fna.gz', '.gz', '.fasta', '.fa', '.fna', '.mmi']) {
        if (stem.toLowerCase().endsWith(ext)) { stem = stem.slice(0, -ext.length); break }
    }
    const cands = [`${stem}.seqid2taxid.map`, `${ref}.seqid2taxid.map`, path.join(path.dirname(ref), 'seqid2taxid.map'),
        path.join(os.homedir(), '.cache', 'mytax2', 'maps', `${path.basename(stem)}.seqid2taxid.map`)]
    return cands.map((p) => fingerprint(p)).filter(Boolean).join(',')
}

function platformFor(p) {
    const s = String(p || '').toLowerCase()
    if (/^(ill|mis|next|nova|hiseq|sr|short)/.test(s)) return 'illumina'
    if (/pac|hifi|^pb/.test(s)) return 'pacbio'
    return 'ont'
}

export function normaliseTassConfig(cfg) {
    const c = { ...TASS_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) }
    const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d }
    c.sampleType = TASS_SAMPLE_TYPES.includes(String(c.sampleType || '').toLowerCase()) ? String(c.sampleType).toLowerCase() : 'unknown'
    c.minReads = Math.round(num(c.minReads, TASS_DEFAULTS.minReads, 1, 1e6))
    c.minmapq = Math.round(num(c.minmapq, TASS_DEFAULTS.minmapq, 0, 60))
    c.interval = Math.round(num(c.interval, TASS_DEFAULTS.interval, 0, 86400))
    c.rank = ['genus', 'family', 'species'].includes(c.rank) ? c.rank : TASS_DEFAULTS.rank
    c.noReadRemoval = c.noReadRemoval === true || c.noReadRemoval === 'true'
    return c
}

// ---- match_paths JSON -> compact summary for the UI ---------------------------------
const r2 = (v, d = 2) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10 ** d) / 10 ** d)
function row(o) {
    return {
        key: o.key != null ? String(o.key) : (o.subkey != null ? String(o.subkey) : null),
        name: o.name || o.subkeyname || o.toplevelname || String(o.key || ''),
        tass: r2(o.tass_score, 2),
        reads: r2(o.numreads, 0),
        coverage: r2(o.coverage, 4),
        depth: r2(o.meandepth, 2),
        mapq: r2(o.meanmapq, 1),
        rpm: r2(o.rpm, 1),
        gini: r2(o.gini_coefficient, 3),
        minhash: r2(o.minhash_score, 3),
        breadth: r2(o.breadth_log_score, 3),
        category: o.microbial_category || o.is_pathogen || null,
        highCons: o.high_cons === true || o.high_cons === 'True',
        assignment: r2(o.assignment_confidence, 1)
    }
}
export function summariseTass(json, extra = {}) {
    const meta = (json && json.metadata) || {}
    const gran = meta.preferred_granularity || 'key'
    const cut = meta.best_cutoffs || {}
    const threshold = r2((cut[gran] && cut[gran].best_threshold) || (cut.key && cut.key.best_threshold), 2)
    const organisms = ((json && json.organisms) || []).map((o) => {
        const top = row(o)
        top.key = o.toplevelkey != null ? String(o.toplevelkey) : top.key
        top.name = o.toplevelname || top.name
        top.taxonomy = o.taxonomy || null
        top.members = (o.members || []).map((m) => {
            const mm = row(m)
            const strains = (m.members || []).filter((s) => String(s.subkey ?? s.key) !== String(m.key))
            if (strains.length) mm.strains = strains.map((s) => ({ ...row(s), key: String(s.subkey ?? s.key), name: s.subkeyname || s.name }))
            return mm
        }).sort((a, b) => (b.tass || 0) - (a.tass || 0))
        top.passes = threshold != null ? (top.tass || 0) >= threshold : null
        return top
    }).sort((a, b) => (b.tass || 0) - (a.tass || 0) || (b.reads || 0) - (a.reads || 0))
    return {
        ...extra,
        sampleType: meta.sample_type || extra.sampleType || null,
        platform: meta.platform || extra.platform || null,
        totalReads: r2(meta.total_reads, 0),
        alignedReads: r2(meta.aligned_reads, 0),
        threshold,
        thresholdLevel: gran,
        weights: meta.weights || null,
        organisms,
        passing: threshold != null ? organisms.filter((o) => o.passes).length : null
    }
}

// Every live scorer, so a fixed setup (TaxTriage downloaded, a path set,
// Python packages installed) can wake the samples that were waiting on it.
const SCORERS = new Set()
export function retryUnavailableTass() {
    let n = 0
    for (const s of SCORERS) {
        if (s.state === 'unavailable' && s.enabled()) { s.request({ now: true }); n++ }
    }
    if (n) logger.info(`TASS: set-up changed, retrying ${n} sample(s) that were waiting on it`)
    return n
}

// ---- per-sample scorer -----------------------------------------------------------------
export class TassScorer {
    constructor(sample) {
        this.sample = sample
        this.state = 'idle'          // idle|waiting|queued|running|done|error|unavailable
        this.step = null
        this.error = null
        this.warnings = []
        this.result = null           // last good summary (kept while a new pass runs / after a failure)
        this.included = null         // Map(bam -> fingerprint) held by tass/merged.bam; null = unknown
        this.generation = 0
        this.timer = null
        this.nextAt = null
        this.queued = false
        this.running = false
        this.again = false
        this.forceNext = false
        this.child = null
        this.logTail = []
        this.lastFinished = 0
        this.passes = 0
        this._loadPrevious()
        SCORERS.add(this)
        // Server start / sample re-created: files that were already classified
        // are not re-run (so they never report back), so check once whether
        // the stored result still matches the BAMs on disk.
        this.notify(false)
    }

    // sample deleted for good
    dispose() {
        if (this._ensureTimer) { clearTimeout(this._ensureTimer); this._ensureTimer = null }
        this.cancel({ quiet: true })
        SCORERS.delete(this)
    }

    get dir() { return path.join(this.sample.outputdir, 'tass') }
    get settings() { return normaliseTassConfig(this.sample.tassConfig) }
    get label() { return this.sample.sample }
    enabled() {
        return !!(this.sample.tass === true || this.sample.tass === 'true') &&
            String(this.sample.classifier || '').toLowerCase() === 'minimap2'
    }
    resultPath() { return path.join(this.dir, 'summary.json') }
    jsonPath() { return path.join(this.dir, `${this.sample.sample}.paths.json`) }

    _loadPrevious() {
        try {
            this.result = JSON.parse(fs.readFileSync(this.resultPath(), 'utf8'))
            this.state = 'done'
        } catch (e) { this.result = null }
    }

    _push() {
        try { if (typeof this.sample.pushStatus === 'function') this.sample.pushStatus() } catch (e) { logger.error(`${e} pushing TASS status`) }
    }
    _log(text) {
        for (const raw of String(text).split(/\r?\n|\r/)) {
            const line = raw.trimEnd()
            if (!line) continue
            this.logTail.push(line)
        }
        if (this.logTail.length > LOG_TAIL) this.logTail.splice(0, this.logTail.length - LOG_TAIL)
    }

    // A classification job finished (fresh=true) or was found already done on
    // startup (fresh=false). Startup only re-scores when the BAMs moved on.
    notify(fresh) {
        if (!this.enabled()) return
        if (fresh === false) {
            if (this._ensureTimer) return
            // many historical jobs report at once on startup: check once
            this._ensureTimer = setTimeout(() => { this._ensureTimer = null; this.ensure() }, SETTLE_MS)
            if (typeof this._ensureTimer.unref === 'function') this._ensureTimer.unref()
            return
        }
        this.request()
    }

    // Score if there is no result yet, or the BAMs changed since it was made.
    async ensure() {
        if (!this.enabled()) return
        const bams = await this._listBams()
        if (!bams.length) return
        const key = this._bamKey(bams)
        if (this.result && this.result.bamKey === key) {
            if (this.state !== 'running' && this.state !== 'queued') this.state = 'done'
            return
        }
        this.request()
    }

    // Debounced, single-flight scheduling.
    request({ force = false, now = false } = {}) {
        if (!this.enabled()) return
        if (force) this.forceNext = true
        if (this.running || this.queued) { this.again = true; this._push(); return }
        const interval = this.settings.interval * 1000
        const wait = (force || now) ? 0 : Math.max(SETTLE_MS, this.lastFinished + interval - Date.now())
        if (this.timer) {
            // keep the earlier deadline unless this one is "now"
            if (!(force || now)) return
            clearTimeout(this.timer)
        }
        this.state = 'waiting'
        this.nextAt = Date.now() + wait
        this.timer = setTimeout(() => { this.timer = null; this.nextAt = null; this._enqueue() }, wait)
        if (typeof this.timer.unref === 'function') this.timer.unref()
        this._push()
    }

    _enqueue() {
        if (!this.enabled()) { this.state = this.result ? 'done' : 'idle'; return }
        this.queued = true
        this.state = 'queued'
        this._push()
        const gen = this.generation
        tassQueue.add(() => this._pass(gen)).catch((err) => {
            logger.error(`[${this.label}] TASS pass crashed: ${err && err.stack ? err.stack : err}`)
        }).finally(() => {
            this.queued = false
            // (also after a cancel: a request made since then set `again`)
            if (this.again) {
                this.again = false
                this.request()
            }
        })
    }

    cancel({ quiet = false } = {}) {
        if (this.timer) { clearTimeout(this.timer); this.timer = null; this.nextAt = null }
        // (the startup ensure-check is left alone: Sample.initialize() runs a
        // stop-all via cleanup() right after the scorer is created)
        this.again = false
        this.generation += 1        // a queued pass will see it is stale and do nothing
        if (this.child) { try { killProcessTree(this.child) } catch (e) { /* gone */ } }
        if (this.state === 'waiting' || this.state === 'queued' || this.state === 'running') {
            this.state = this.result ? 'done' : 'idle'
            this.step = quiet ? null : 'cancelled'
        }
        this.running = false
        if (!quiet) this._push()
    }

    // Output folder wiped / sample re-pointed: forget everything.
    reset() {
        this.cancel({ quiet: true })
        this.included = null
        this.result = null
        this.error = null
        this.warnings = []
        this.state = 'idle'
        this.step = null
        this.lastFinished = 0
    }

    // Toggle / settings edited in the samplesheet dialog.
    onSettingsChanged(prev) {
        if (!this.enabled()) { this.cancel({ quiet: true }); this._push(); return }
        const changed = JSON.stringify(normaliseTassConfig(prev && prev.tassConfig)) !== JSON.stringify(this.settings) ||
            !(prev && (prev.tass === true || prev.tass === 'true'))
        if (changed) this.request({ force: true })
    }

    async _listBams() {
        const out = []
        let names = []
        try { names = await fs.promises.readdir(this.sample.outputdir) } catch (e) { return out }
        for (const n of names) {
            if (!n.endsWith('.bam')) continue
            const p = path.join(this.sample.outputdir, n)
            // only finished BAMs: indexed after samtools sort completed
            const idx = exists(`${p}.bai`) ? `${p}.bai` : (exists(`${p}.csi`) ? `${p}.csi` : null)
            if (!idx) continue
            const fp = fingerprint(p)
            if (!fp) continue
            try { if (fs.statSync(idx).mtimeMs + 1000 < fs.statSync(p).mtimeMs) continue } catch (e) { continue }
            out.push({ path: p, fp })
        }
        out.sort((a, b) => a.path.localeCompare(b.path))
        return out
    }
    _bamKey(bams) {
        const map = taxidMapKey(this.sample.minimapDatabase || this.sample.database)
        return bams.map((b) => `${path.basename(b.path)}=${b.fp}`).join('|') + (map ? `|map=${map}` : '')
    }

    _spawn(cmd, args, { cwd, capture = false } = {}) {
        return new Promise((resolve, reject) => {
            this._log(`$ ${cmd} ${args.map((a) => (/[\s'"]/.test(a) ? q(a) : a)).join(' ')}`)
            let stdout = ''
            let child
            try {
                child = spawn(cmd, args, {
                    cwd, detached: true,
                    env: { ...process.env, MPLBACKEND: 'Agg', PYTHONUNBUFFERED: '1' }
                })
            } catch (err) { return reject(err) }
            this.child = child
            child.stdout.on('data', (d) => { if (capture) stdout += d; else this._log(d) })
            child.stderr.on('data', (d) => this._log(d))
            child.on('error', (err) => { this.child = null; reject(err) })
            child.on('close', (code, signal) => {
                this.child = null
                if (code === 0) resolve(stdout)
                else {
                    const tail = this.logTail.slice(-4).join(' | ').slice(-600)
                    const what = path.basename(cmd) + (args[0] && String(args[0]).endsWith('.py') ? ` ${path.basename(args[0])}` : (args[0] ? ` ${args[0]}` : ''))
                    const e = new Error(`${what} ${signal ? `killed (${signal})` : `exited ${code}`}${tail ? `: ${tail}` : ''}`)
                    e.signal = signal
                    reject(e)
                }
            })
        })
    }

    async _merge(bams, threads, full) {
        const merged = path.join(this.dir, 'merged.bam')
        const tmp = path.join(this.dir, `merged.tmp.${process.pid}.bam`)
        const list = path.join(this.dir, 'merge.list')
        let inputs
        if (full || !this.included || !exists(merged)) {
            inputs = bams.map((b) => b.path)
            full = true
        } else {
            inputs = [merged, ...bams.filter((b) => !this.included.has(b.path)).map((b) => b.path)]
        }
        if (inputs.length === 1 && inputs[0] === merged) return { merged, full: false, added: 0 }
        await fs.promises.writeFile(list, inputs.join('\n') + '\n')
        this.step = `merging ${full ? bams.length : inputs.length - 1} BAM file(s)`
        this._push()
        await this._spawn('samtools', ['merge', '-f', '-c', '-p', '-@', String(threads), '-o', tmp, '-b', list])
        await this._spawn('samtools', ['index', '-@', String(threads), tmp])
        await fs.promises.rename(tmp, merged)
        await fs.promises.rename(`${tmp}.bai`, `${merged}.bai`)
        return { merged, full, added: full ? bams.length : inputs.length - 1 }
    }

    async _pass(gen) {
        if (gen !== this.generation || !this.enabled()) return
        const force = this.forceNext
        this.forceNext = false
        this.running = true
        this.state = 'running'
        this.error = null
        this.step = 'checking inputs'
        this.logTail = []
        const started = Date.now()
        this._push()
        const cfg = this.settings
        const threads = Math.max(1, Number(this.sample.config && this.sample.config.threads) || 1)
        try {
            const tt = resolveTaxtriage()
            if (!tt.dir) {
                this.state = 'unavailable'
                this.error = 'TaxTriage was not found. Download it, or point to a local checkout / submodule, under Backend dependencies → TASS scoring.'
                return
            }
            const pathogens = tassPathogenSheet(tt)
            if (!pathogens) {
                this.state = 'unavailable'
                this.error = `No pathogen sheet: ${tt.dir}/assets/pathogen_sheet.csv is missing. Set one under Backend dependencies → TASS scoring.`
                return
            }
            const py = await checkTassPython()
            if (!py.ok) {
                this.state = 'unavailable'
                this.error = py.error
                    ? `Python for TASS (${py.bin}) can't run: ${py.error}`
                    : `Python for TASS (${py.bin}) is missing ${py.missing.join(', ')}. Install them under Backend dependencies → "TASS scoring: Python packages".`
                return
            }
            const ref = this.sample.minimapDatabase || this.sample.database
            if (!ref) throw new Error('This sample has no minimap2 reference set.')

            const bams = await this._listBams()
            if (!bams.length) {
                this.state = this.result ? 'done' : 'idle'
                this.step = 'no finished alignments yet'
                return
            }
            const bamKey = this._bamKey(bams)
            if (!force && this.result && this.result.bamKey === bamKey) {
                this.state = 'done'
                this.step = null
                return
            }
            await fs.promises.mkdir(this.dir, { recursive: true })

            // 1. merge (incremental when every BAM merged so far is unchanged)
            const cur = new Map(bams.map((b) => [b.path, b.fp]))
            let full = !this.included
            if (this.included) {
                for (const [p, fp] of this.included) {
                    if (cur.get(p) !== fp) { full = true; break }
                }
            }
            const m = await this._merge(bams, threads, full)
            if (gen !== this.generation) return
            this.included = cur

            // 2. prepare match file + subset FASTA
            this.step = 'preparing references'
            this._push()
            const python = tassPython()
            const prepArgs = [PREPARE, '--bam', m.merged, '--ref', ref, '--outdir', this.dir, '--cache-dir', CACHE_DIR]
            if (exists(path.join(MYTAX_TAXDUMP, 'nodes.dmp'))) prepArgs.push('--taxdump', MYTAX_TAXDUMP)
            const prepOut = await this._spawn(python, prepArgs, { capture: true })
            if (gen !== this.generation) return
            const prep = JSON.parse(String(prepOut).trim().split('\n').pop())
            this.warnings = prep.warnings || []

            const version = await checkoutVersion(tt.dir).catch(() => null)
            const extra = {
                sample: this.sample.sample,
                bamKey,
                bams: bams.length,
                mergedIncrementally: !m.full,
                taxtriage: { source: tt.source, dir: tt.dir, commit: version && (version.describe || version.commit) },
                fastaUsed: !!prep.fasta,
                taxdumpUsed: !!prep.taxdump,
                warnings: this.warnings,
                settings: cfg,
                sampleType: cfg.sampleType,
                platform: platformFor(this.sample.platform)
            }
            if (!prep.mapped_reads) {
                this.result = { ...summariseTass({ metadata: { total_reads: prep.total_reads, aligned_reads: 0 }, organisms: [] }, extra), updatedAt: Date.now(), ms: Date.now() - started }
                await fs.promises.writeFile(this.resultPath(), JSON.stringify(this.result))
                this.state = 'done'
                this.step = 'no aligned reads yet'
                return
            }

            // 3. match_paths.py
            this.step = `scoring ${prep.hit_refs} reference(s) with TaxTriage`
            this._push()
            const work = path.join(this.dir, 'work')
            await fs.promises.mkdir(work, { recursive: true })
            const out = path.join(work, `${this.sample.sample}.paths.json`)
            const args = [
                tt.info.matchPaths,
                '-i', m.merged,
                '-o', out,
                '-s', this.sample.sample,
                '-t', cfg.sampleType,
                '--platform', platformFor(this.sample.platform),
                '--readcount', String(prep.total_reads),
                '--output_dir', path.join(work, 'search_results'),
                '-X', String(threads),
                '-p', pathogens,
                '-m', path.join(this.dir, 'match.tsv'),
                '-r', String(cfg.minReads),
                '--minmapq', String(cfg.minmapq),
                '--rank', cfg.rank,
                // the rest mirrors TaxTriage's ALIGNMENT_PER_SAMPLE defaults
                '--scaled', '8000', '--alpha', '1.0', '--min_threshold', '0.002',
                '--min_similarity_comparable', '0.8', '--fast'
            ]
            if (prep.fasta) args.push('-f', prep.fasta, '--compare_references')
            else args.push('--minhash_weight', '0')   // nothing to sketch: drop the MinHash term
            if (prep.taxdump) args.push('--taxdump', prep.taxdump)
            if (tt.info.thresholds) args.push('--thresholds_json', tt.info.thresholds)
            if (cfg.noReadRemoval) args.push('--no_read_removal')
            if (this.sample._inputBytes > 0) args.push('--input_bytes', String(Math.round(this.sample._inputBytes)))
            if (this.sample._files && this.sample._files.length) args.push('--input_files', `${this.sample._files.length} files`)
            await this._spawn(python, args, { cwd: work })
            if (gen !== this.generation) return

            // 4. publish
            this.step = 'summarising'
            const json = JSON.parse(await fs.promises.readFile(out, 'utf8'))
            await fs.promises.rename(out, this.jsonPath())
            const summary = summariseTass(json, extra)
            summary.updatedAt = Date.now()
            summary.ms = Date.now() - started
            const tmp = `${this.resultPath()}.tmp`
            await fs.promises.writeFile(tmp, JSON.stringify(summary))
            await fs.promises.rename(tmp, this.resultPath())
            this.result = summary
            this.state = 'done'
            this.step = null
            this.passes += 1
            logger.info(`[${this.label}] TASS: ${summary.organisms.length} organism group(s)` +
                `${summary.passing != null ? `, ${summary.passing} at/above ${summary.threshold}` : ''}` +
                ` from ${prep.mapped_reads.toLocaleString()} aligned of ${prep.total_reads.toLocaleString()} reads` +
                ` (${bams.length} BAM${bams.length === 1 ? '' : 's'}, ${m.full ? 'full' : 'incremental'} merge) in ${Math.round(summary.ms / 1000)}s`)
        } catch (err) {
            if (gen !== this.generation) return     // cancelled / reset: not an error
            this.state = 'error'
            this.error = String(err && err.message ? err.message : err).slice(-1200)
            // the merge state is unknown after a failure: rebuild next time
            this.included = null
            logger.error(`[${this.label}] TASS failed: ${this.error}`)
        } finally {
            if (gen === this.generation) {
                this.running = false
                this.lastFinished = Date.now()
                this._push()
            }
        }
    }

    // ---- wire ------------------------------------------------------------------
    statusForWire() {
        if (!this.enabled() && !this.result) return null
        const r = this.result
        const out = {
            enabled: this.enabled(),
            state: this.state,
            settings: this.settings
        }
        if (this.step) out.step = this.step
        if (this.error) out.error = this.error.slice(-500)
        if (this.warnings && this.warnings.length) out.warnings = this.warnings.slice(0, 5)
        if (this.nextAt) out.nextAt = this.nextAt
        if (this.state === 'queued') out.queueSize = tassQueue.size + tassQueue.pending
        if (r) {
            out.updatedAt = r.updatedAt
            out.organisms = r.organisms.length
            out.passing = r.passing
            out.threshold = r.threshold
            out.alignedReads = r.alignedReads
            out.totalReads = r.totalReads
            out.bams = r.bams
            out.top = r.organisms.slice(0, 5).map((o) => ({ name: o.name, tass: o.tass, reads: o.reads, passes: o.passes, category: o.category, highCons: o.highCons }))
        }
        return out
    }
    getResult() { return this.result }
    getLog() { return this.logTail.slice() }
}
