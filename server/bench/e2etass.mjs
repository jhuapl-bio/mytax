/* ---------------------------------------------------------------------------
 * bench/e2etass.mjs — end-to-end: minimap2 classification + TASS scoring.
 *
 * Builds a small synthetic reference (real NCBI taxids, a mini taxdump, two
 * closely related Staphylococcus genomes), simulates ONT-like reads split
 * over several FASTQs, and drives a real Sample with classifier=minimap2 and
 * TASS on. Files arrive in two waves to emulate a sequencer still writing.
 * Verifies:
 *   * every FASTQ is classified once on the classify queue, and TASS runs on
 *     its own queue (never as a classify job);
 *   * TASS is debounced: one follow-up pass for the second wave, merged
 *     incrementally, and the final result covers every BAM;
 *   * the expected organisms are scored, the decoy reference is not;
 *   * a rerun of one file (BAM rewritten) triggers a FULL re-merge;
 *   * cancel mid-pass is not reported as an error; toggling TASS off stops it;
 *   * without a TaxTriage checkout the scorer reports "unavailable".
 *
 * Needs minimap2, samtools, combine_kreports.py and a Python with the TASS
 * packages on PATH, plus a TaxTriage checkout: MYTAX_TAXTRIAGE_DIR=/path.
 * Run:  MYTAX_TAXTRIAGE_DIR=~/taxtriage node server/bench/e2etass.mjs
 * ------------------------------------------------------------------------- */
import os from 'os'
import path from 'path'
import fs from 'fs'
import { spawnSync } from 'child_process'
import PQueue from 'p-queue'

for (const bin of ['minimap2', 'samtools', 'combine_kreports.py']) {
  if (spawnSync('bash', ['-c', `command -v ${bin}`]).status !== 0) { console.log(`skipped: ${bin} not on PATH`); process.exit(0) }
}
const TT = process.env.MYTAX_TAXTRIAGE_DIR
if (!TT || !fs.existsSync(path.join(TT, 'bin', 'match_paths.py'))) { console.log('skipped: set MYTAX_TAXTRIAGE_DIR to a TaxTriage checkout'); process.exit(0) }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mtx-tass-'))
// isolate ~/.config/mytax2 and ~/.cache/mytax2 (read by taxtriage.mjs / tass.mjs at import)
process.env.HOME = path.join(root, 'home'); fs.mkdirSync(process.env.HOME)
process.env.reports = path.join(root, 'reports')

// ---- synthetic data --------------------------------------------------------
// mulberry32: a plain LCG is far too periodic here -- "random" genomes end
// up sharing long stretches and every read multi-maps.
let seed = 12345
const rnd = () => {
  seed = (seed + 0x6D2B79F5) | 0
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}
const B = 'ACGT'
const randSeq = (n) => { let s = ''; for (let i = 0; i < n; i++) s += B[(rnd() * 4) | 0]; return s }
const mutate = (s, rate) => { const a = s.split(''); for (let i = 0; i < a.length; i++) if (rnd() < rate) a[i] = B[(B.indexOf(a[i]) + 1 + ((rnd() * 3) | 0)) % 4]; return a.join('') }
const rc = (s) => s.split('').reverse().map((c) => ({ A: 'T', C: 'G', G: 'C', T: 'A' })[c]).join('')

const aureus = randSeq(120000)
const genomes = {
  'NC_007795.1': [1280, aureus],
  'NZ_CP035288.1': [1282, mutate(aureus, 0.05)],     // close relative: shares windows
  'NC_000913.3': [562, randSeq(130000)],
  'NC_038235.1': [11250, randSeq(15200)],
  'NC_000964.3': [1423, randSeq(90000)]              // decoy: never sequenced
}
const nodes = [[1, 1, 'no rank', 'root'], [131567, 1, 'cellular root', 'cellular organisms'], [2, 131567, 'domain', 'Bacteria'],
  [10239, 1, 'acellular root', 'Viruses'], [1239, 2, 'phylum', 'Bacillota'], [91061, 1239, 'class', 'Bacilli'],
  [1385, 91061, 'order', 'Bacillales'], [90964, 1385, 'family', 'Staphylococcaceae'], [1279, 90964, 'genus', 'Staphylococcus'],
  [1280, 1279, 'species', 'Staphylococcus aureus'], [1282, 1279, 'species', 'Staphylococcus epidermidis'],
  [186817, 1385, 'family', 'Bacillaceae'], [1386, 186817, 'genus', 'Bacillus'], [1423, 1386, 'species', 'Bacillus subtilis'],
  [1224, 2, 'phylum', 'Pseudomonadota'], [1236, 1224, 'class', 'Gammaproteobacteria'], [91347, 1236, 'order', 'Enterobacterales'],
  [543, 91347, 'family', 'Enterobacteriaceae'], [561, 543, 'genus', 'Escherichia'], [562, 561, 'species', 'Escherichia coli'],
  [2497569, 10239, 'phylum', 'Negarnaviricota'], [11244, 2497569, 'family', 'Pneumoviridae'],
  [1868215, 11244, 'genus', 'Orthopneumovirus'], [11250, 1868215, 'species', 'Human orthopneumovirus']]

const refdir = path.join(root, 'ref'); fs.mkdirSync(path.join(refdir, 'taxonomy'), { recursive: true })
const ref = path.join(refdir, 'refs.fasta')
fs.writeFileSync(ref, Object.entries(genomes).map(([acc, [, s]]) => `>${acc}\n${s.match(/.{1,80}/g).join('\n')}\n`).join(''))
fs.writeFileSync(path.join(refdir, 'refs.seqid2taxid.map'), Object.entries(genomes).map(([acc, [t]]) => `${acc}\t${t}\n`).join(''))
fs.writeFileSync(path.join(refdir, 'taxonomy', 'nodes.dmp'), nodes.map(([t, p, r]) => `${t}\t|\t${p}\t|\t${r}\t|\t\t|\n`).join(''))
fs.writeFileSync(path.join(refdir, 'taxonomy', 'names.dmp'), nodes.map(([t, , , n]) => `${t}\t|\t${n}\t|\t\t|\tscientific name\t|\n`).join(''))

const abund = { 'NC_007795.1': 260, 'NZ_CP035288.1': 40, 'NC_000913.3': 150, 'NC_038235.1': 25 }
const reads = []
for (const [acc, n] of Object.entries(abund)) {
  const g = genomes[acc][1]
  for (let i = 0; i < n; i++) {
    const L = Math.min(g.length, 800 + ((rnd() * 2500) | 0)); const st = (rnd() * (g.length - L)) | 0
    const r = mutate(g.slice(st, st + L), 0.03)
    reads.push([acc, rnd() < 0.5 ? rc(r) : r])
  }
}
for (let i = 0; i < 120; i++) reads.push(['noise', randSeq(600 + ((rnd() * 1500) | 0))])
for (let i = reads.length - 1; i > 0; i--) { const j = (rnd() * (i + 1)) | 0;[reads[i], reads[j]] = [reads[j], reads[i]] }
const NFILES = 6
const per = Math.ceil(reads.length / NFILES)
const chunks = Array.from({ length: NFILES }, (_, f) => reads.slice(f * per, (f + 1) * per))
const fq = (chunk, f) => chunk.map(([src, s], i) => `@r${f}_${i}_${src}\n${s}\n+\n${'5'.repeat(s.length)}\n`).join('')

const indir = path.join(root, 'barcode01'); fs.mkdirSync(indir)
const past = new Date(Date.now() - 60000)
for (let f = 0; f < 4; f++) { const p = path.join(indir, `part_${f}.fastq`); fs.writeFileSync(p, fq(chunks[f], f)); fs.utimesSync(p, past, past) }

// ---- drive a real Sample ------------------------------------------------------
const { storage } = await import('../storage.mjs')
const { Sample } = await import('../sample.mjs')
const { protocol } = await import('../protocol.mjs')
const { scheduler } = await import('../scheduler.mjs')
const { tassQueue } = await import('../tass.mjs')
storage.queue = new PQueue({ concurrency: 1 })

let failures = 0
const check = (name, cond, detail) => {
  if (cond) console.log(`  ok    ${name}`)
  else { failures++; console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const socket = { emit(ev, p) { if (ev === 'mtx:frame') setImmediate(() => protocol.ack('e2e', p.seq)) } }
protocol.attach('e2e', socket).selectRun('tass-run')
protocol.start()

// spy: what kind of work ran on which queue
let classifyJobs = 0
storage.queue.on('active', () => { classifyJobs++ })
let tassPassesQueued = 0
tassQueue.on('add', () => { tassPassesQueued++ })

const sample = new Sample({
  run: 'tass-run', sample: 'barcode01', outrun: path.join(process.env.reports, 'tass-run'),
  path_1: indir, watch: true, platform: 'nanopore', classifier: 'minimap2', minimapDatabase: ref,
  tass: true, tassConfig: { sampleType: 'blood', interval: 4, minReads: 3 },
  config: { threads: 2 }
}, storage.queue)
const t = sample.tassScorer
const jobsDone = () => sample.queueList.filter((q) => q.job && q.job.status && q.job.status.success === true).length
const bamsOnDisk = () => fs.readdirSync(sample.outputdir).filter((n) => n.endsWith('.report.bam')).length
const waitFor = async (pred, ms, what) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (pred()) return true; await sleep(200) }
  console.log(`  (timed out waiting for ${what}; tass state=${t.state} step=${t.step} error=${t.error})`)
  return false
}
const settled = () => !t.running && !t.queued && !t.timer && t.state !== 'waiting'

console.log('wave 1: 4 files')
const t0 = Date.now()
await sample.initialize()
await waitFor(() => jobsDone() >= 4 && scheduler.totalPending() === 0 && scheduler.active === 0, 120000, 'wave-1 classification')
await waitFor(() => settled() && t.result && t.result.bams === 4, 120000, 'first TASS result')
const r1 = t.result
check('first TASS result covers the 4 BAMs', r1 && r1.bams === 4, r1 && `bams=${r1.bams}`)
check('first pass merged from scratch', r1 && r1.mergedIncrementally === false)
const names1 = (r1 && r1.organisms || []).map((o) => o.name)
check('Staphylococcus / Escherichia / Orthopneumovirus scored', ['Staphylococcus', 'Escherichia', 'Orthopneumovirus'].every((n) => names1.includes(n)), names1.join(', '))
check('decoy (Bacillus) not reported', !names1.includes('Bacillus'))
check('TASS scores in 0..100', (r1 && r1.organisms || []).every((o) => o.tass >= 0 && o.tass <= 100))
check('sample status carries tass', sample.getStatus().tass && sample.getStatus().tass.state === 'done' && sample.getStatus().tass.top.length > 0)
check('paths.json kept', fs.existsSync(t.jsonPath()))
const staph = (r1 && r1.organisms || []).find((o) => o.name === 'Staphylococcus')
console.log(`    staph members: ${staph ? staph.members.map((m) => `${m.name}=${m.tass} (${m.reads} reads)`).join('; ') : '-'}`)
console.log(`    threshold ${r1 && r1.threshold}, passing ${r1 && r1.passing}/${r1 && r1.organisms.length}, ${r1 && Math.round(r1.ms / 100) / 10}s`)

console.log('wave 2: 2 more files arrive while watching')
const passesBefore = tassPassesQueued
for (let f = 4; f < NFILES; f++) fs.writeFileSync(path.join(indir, `part_${f}.fastq`), fq(chunks[f], f))
await waitFor(() => jobsDone() >= NFILES, 120000, 'wave-2 classification')
await waitFor(() => settled() && t.result && t.result.bams === NFILES, 120000, 'wave-2 TASS result')
const r2 = t.result
check('result covers all BAMs', r2 && r2.bams === NFILES && r2.bams === bamsOnDisk(), r2 && `bams=${r2.bams} disk=${bamsOnDisk()}`)
check('second wave merged incrementally', r2 && r2.mergedIncrementally === true)
check('two files -> at most 2 extra passes (debounced)', tassPassesQueued - passesBefore <= 2, `${tassPassesQueued - passesBefore}`)
check('aligned reads grew', r2 && r1 && r2.alignedReads > r1.alignedReads, `${r1 && r1.alignedReads} -> ${r2 && r2.alignedReads}`)
check(`classify queue ran exactly ${NFILES} jobs (TASS never on it)`, classifyJobs === NFILES, `${classifyJobs}`)

console.log('rerun file 0 (its BAM is rewritten)')
sample.rerun(0)
await sleep(500)
await waitFor(() => jobsDone() >= NFILES && scheduler.active === 0 && scheduler.totalPending() === 0, 120000, 'rerun')
await waitFor(() => settled() && t.result && t.result.updatedAt > r2.updatedAt, 120000, 'post-rerun TASS')
check('rerun -> full re-merge', t.result && t.result.mergedIncrementally === false)
check('same organisms after rerun', JSON.stringify(t.result.organisms.map((o) => o.name).sort()) === JSON.stringify(r2.organisms.map((o) => o.name).sort()))

console.log('unchanged BAMs -> no new pass')
const before = t.result.updatedAt
t.request({ now: true })
await waitFor(() => settled(), 30000, 'no-op pass')
check('result untouched when BAMs unchanged', t.result.updatedAt === before)

console.log('cancel mid-pass')
t.request({ force: true })
await waitFor(() => t.running && /scoring|preparing|merging/.test(t.step || ''), 30000, 'pass start')
t.cancel()
await sleep(1500)
check('cancel is not an error', t.state !== 'error', `${t.state}: ${t.error}`)
check('previous result kept after cancel', !!t.result && t.result.updatedAt >= before)

console.log('toggle TASS off')
await sample.update({ tass: false, tassConfig: sample.tassConfig })
check('disabled scorer reports enabled=false', sample.getStatus().tass && sample.getStatus().tass.enabled === false)
t.request({ force: true })
check('requests ignored while off', !t.timer && !t.queued)

console.log('no TaxTriage available')
await sample.update({ tass: true, tassConfig: { ...sample.tassConfig, interval: 0 } })
const saved = process.env.MYTAX_TAXTRIAGE_DIR
process.env.MYTAX_TAXTRIAGE_DIR = path.join(root, 'nowhere')
t.request({ force: true })
await waitFor(() => settled() && t.state === 'unavailable', 30000, 'unavailable state')
check('missing TaxTriage -> unavailable (not a crash)', t.state === 'unavailable' && /TaxTriage was not found/.test(t.error || ''), t.error)
process.env.MYTAX_TAXTRIAGE_DIR = saved

console.log(`\n${failures ? `${failures} FAILED` : 'all passed'} in ${Math.round((Date.now() - t0) / 1000)}s (work dir ${root})`)
try { sample.cleanup() } catch (e) { /* ignore */ }
process.exit(failures ? 1 : 0)
