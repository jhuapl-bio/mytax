// ---------------------------------------------------------------------------
// taxtriage.mjs — where the TaxTriage scripts used for TASS scoring come from.
//
// TASS (the TaxTriage confidence score) is computed by TaxTriage's own
// bin/match_paths.py, which imports its neighbours in bin/ (optimize_weights,
// conflict_regions, ...) and reads assets/pathogen_sheet.csv and
// assets/sampletype_best_thresholds.json. Mytax2 never copies those files: it
// runs them from a TaxTriage checkout, found in this order:
//
//   1. custom   a local checkout the user pointed at in the UI
//               (saved in ~/.config/mytax2/taxtriage.json), or $MYTAX_TAXTRIAGE_DIR
//   2. submodule <repo>/external/taxtriage  (git submodule; see
//               scripts/setup-taxtriage.sh), or a plain clone at <repo>/taxtriage
//   3. managed  a copy pulled from GitHub with the "Download" button
//               -> ~/.config/mytax2/tools/taxtriage
//
// Pulling uses git when it is installed (a shallow, sparse checkout of bin/ and
// assets/ only, so the ~100 MB of examples and docs are never fetched) and
// falls back to GitHub's tarball endpoint otherwise. Updating a managed copy
// re-fetches the chosen ref in place. Custom and submodule checkouts are never
// modified by Mytax2: they belong to the user / the parent repository.
//
// The Python side (pysam, sourmash, scipy, ...) must be importable by the
// interpreter that runs match_paths.py: settings.python, $MYTAX_TASS_PYTHON,
// or the Mytax2 environment's python (envconfig.mjs).
// ---------------------------------------------------------------------------
import fs from 'fs'
import os from 'os'
import path from 'path'
import https from 'https'
import { spawn, execFile } from 'child_process'
import { fileURLToPath } from 'url'
import tar from 'tar'
import { logger } from './logger.js'
import { environment } from './envconfig.mjs'
import { broadcastToAllActiveConnections, broadcastThrottled, flushThrottled } from './messenger.mjs'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CONFIG_DIR = path.join(os.homedir(), '.config', 'mytax2')
const CONFIG_FILE = path.join(CONFIG_DIR, 'taxtriage.json')
export const MANAGED_DIR = path.join(CONFIG_DIR, 'tools', 'taxtriage')
export const SUBMODULE_DIRS = [path.join(REPO, 'external', 'taxtriage'), path.join(REPO, 'taxtriage')]
export const DEFAULT_REPO = 'https://github.com/jhuapl-bio/taxtriage'
export const DEFAULT_REF = 'main'
const SOURCE_FILE = '.mytax-source.json'

// Python modules match_paths.py (and the bin/ modules it imports) need.
// `import` name -> label shown in the UI.
export const TASS_PY_MODULES = {
    pysam: 'pysam', pandas: 'pandas', numpy: 'numpy', scipy: 'scipy',
    sourmash: 'sourmash', matplotlib: 'matplotlib', seaborn: 'seaborn',
    Bio: 'biopython', openpyxl: 'openpyxl', tqdm: 'tqdm'
}

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/
const REPO_RE = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._/-]+$/

// ---- settings ----------------------------------------------------------------
let _config = null
function loadConfig() {
    if (_config) return _config
    _config = { path: null, ref: DEFAULT_REF, repo: DEFAULT_REPO, python: null, pathogens: null }
    try {
        if (fs.existsSync(CONFIG_FILE)) _config = { ..._config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }
    } catch (err) {
        logger.error(`Could not read ${CONFIG_FILE}: ${err}`)
    }
    return _config
}
function saveConfig() {
    try {
        fs.mkdirSync(CONFIG_DIR, { recursive: true })
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(loadConfig(), null, 2))
    } catch (err) {
        logger.error(`Could not write ${CONFIG_FILE}: ${err}`)
    }
}
export function getTaxtriageSettings() { return { ...loadConfig() } }

// ---- small helpers -----------------------------------------------------------
const isFile = (p) => { try { return fs.statSync(p).isFile() } catch (e) { return false } }
const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch (e) { return false } }

function run(cmd, args, { cwd, timeout = 30000, env } = {}) {
    return new Promise((resolve) => {
        execFile(cmd, args, { cwd, timeout, env: env || process.env, maxBuffer: 4 << 20, windowsHide: true }, (err, stdout, stderr) => {
            resolve({ ok: !err, code: err ? (err.code == null ? 1 : err.code) : 0, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() })
        })
    })
}

// A directory is a usable TaxTriage checkout when match_paths.py and the bin/
// modules it imports are there. The pathogen sheet is checked separately (it
// can be overridden in the settings).
export function inspectDir(dir) {
    if (!dir) return { valid: false, reason: 'not set' }
    const d = path.resolve(dir)
    if (!isDir(d)) return { valid: false, reason: 'folder not found' }
    const bin = path.join(d, 'bin')
    if (!isFile(path.join(bin, 'match_paths.py'))) {
        // an initialised-but-empty submodule is a common case worth naming
        let empty = false
        try { empty = fs.readdirSync(d).filter((n) => n !== '.git').length === 0 } catch (e) { /* ignore */ }
        return { valid: false, reason: empty ? 'empty (submodule not initialised? run: git submodule update --init)' : 'no bin/match_paths.py' }
    }
    for (const mod of ['optimize_weights.py', 'conflict_regions.py', 'utils.py', 'map_taxid.py']) {
        if (!isFile(path.join(bin, mod))) return { valid: false, reason: `bin/${mod} missing (incomplete checkout)` }
    }
    return {
        valid: true,
        matchPaths: path.join(bin, 'match_paths.py'),
        pathogens: isFile(path.join(d, 'assets', 'pathogen_sheet.csv')) ? path.join(d, 'assets', 'pathogen_sheet.csv') : null,
        thresholds: isFile(path.join(d, 'assets', 'sampletype_best_thresholds.json')) ? path.join(d, 'assets', 'sampletype_best_thresholds.json') : null
    }
}

// Accept the checkout root, its bin/ folder, or bin/match_paths.py itself.
function normaliseCheckoutPath(p) {
    if (!p) return null
    let d = path.resolve(String(p).trim().replace(/^file:\/\//, ''))
    if (isFile(d) && path.basename(d) === 'match_paths.py') d = path.dirname(d)
    if (path.basename(d) === 'bin' && isFile(path.join(d, 'match_paths.py'))) d = path.dirname(d)
    return d
}

// -> { dir, source, info, candidates, customInvalid }
export function resolveTaxtriage() {
    const cfg = loadConfig()
    const candidates = []
    if (cfg.path) candidates.push({ source: 'custom', dir: cfg.path })
    if (process.env.MYTAX_TAXTRIAGE_DIR) candidates.push({ source: 'env', dir: process.env.MYTAX_TAXTRIAGE_DIR })
    for (const d of SUBMODULE_DIRS) {
        // only list a submodule location that exists (or is declared in .gitmodules)
        if (isDir(d) || submoduleDeclared(d)) candidates.push({ source: 'submodule', dir: d })
    }
    candidates.push({ source: 'managed', dir: MANAGED_DIR })
    let chosen = null
    let customInvalid = null
    for (const c of candidates) {
        const info = inspectDir(c.dir)
        c.valid = info.valid
        c.reason = info.valid ? null : info.reason
        if (!chosen && info.valid) chosen = { ...c, info }
        if (c.source === 'custom' && !info.valid) customInvalid = `${c.dir}: ${info.reason}`
    }
    return {
        dir: chosen ? path.resolve(chosen.dir) : null,
        source: chosen ? chosen.source : null,
        info: chosen ? chosen.info : null,
        candidates: candidates.map(({ source, dir, valid, reason }) => ({ source, dir, valid, reason })),
        customInvalid
    }
}

function submoduleDeclared(dir) {
    try {
        const rel = path.relative(REPO, dir)
        const gm = fs.readFileSync(path.join(REPO, '.gitmodules'), 'utf8')
        return gm.split('\n').some((l) => /^\s*path\s*=/.test(l) && l.split('=')[1].trim() === rel)
    } catch (e) { return false }
}

// The interpreter used for match_paths.py and the prepare helper.
export function tassPython() {
    const cfg = loadConfig()
    if (cfg.python) return cfg.python
    if (process.env.MYTAX_TASS_PYTHON) return process.env.MYTAX_TASS_PYTHON
    if (environment && environment.python && environment.method !== 'system' && isFile(environment.python)) return environment.python
    return 'python3'
}

// Pathogen sheet: setting, else the checkout's assets/pathogen_sheet.csv.
export function tassPathogenSheet(resolved = resolveTaxtriage()) {
    const cfg = loadConfig()
    if (cfg.pathogens && isFile(cfg.pathogens)) return cfg.pathogens
    return resolved && resolved.info ? resolved.info.pathogens : null
}

// ---- version / provenance ------------------------------------------------------
const _gitCache = { at: 0, value: null }
async function hasGit() {
    if (_gitCache.value !== null && Date.now() - _gitCache.at < 60000) return _gitCache.value
    const r = await run('git', ['--version'], { timeout: 5000 })
    _gitCache.value = r.ok ? r.stdout.replace(/^git version\s*/, '') : false
    _gitCache.at = Date.now()
    return _gitCache.value
}

export async function checkoutVersion(dir) {
    if (!dir) return null
    const out = { commit: null, describe: null, branch: null, date: null, method: null, ref: null }
    try {
        const src = JSON.parse(fs.readFileSync(path.join(dir, SOURCE_FILE), 'utf8'))
        Object.assign(out, { method: src.method || null, ref: src.ref || null, commit: src.commit || null, date: src.downloadedAt || null })
    } catch (e) { /* not a managed tarball/clone */ }
    if (fs.existsSync(path.join(dir, '.git')) && await hasGit()) {
        const [c, d, b, t] = await Promise.all([
            run('git', ['-C', dir, 'rev-parse', '--short=10', 'HEAD'], { timeout: 8000 }),
            run('git', ['-C', dir, 'describe', '--tags', '--always'], { timeout: 8000 }),
            run('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 8000 }),
            run('git', ['-C', dir, 'log', '-1', '--format=%cI'], { timeout: 8000 })
        ])
        if (c.ok) out.commit = c.stdout
        if (d.ok) out.describe = d.stdout
        if (b.ok && b.stdout !== 'HEAD') out.branch = b.stdout
        if (t.ok) out.date = t.stdout
    }
    return out
}

// ---- python check ---------------------------------------------------------------
const _pyCache = new Map()   // python -> { at, value }
export function clearTassPythonCache() { _pyCache.clear() }
export async function checkTassPython(python = tassPython(), { force = false } = {}) {
    const hit = _pyCache.get(python)
    // importing sourmash/scipy/seaborn takes a couple of seconds: cache, and
    // drop the cache on install / settings change / an explicit re-check
    if (!force && hit && Date.now() - hit.at < 5 * 60000) return hit.value
    const mods = JSON.stringify(Object.keys(TASS_PY_MODULES))
    const code = [
        'import importlib, json, sys',
        `mods = ${mods}`,
        'out = {"python": sys.version.split()[0], "executable": sys.executable, "modules": {}}',
        'for m in mods:',
        '    try:',
        '        mod = importlib.import_module(m)',
        '        out["modules"][m] = str(getattr(mod, "__version__", "installed"))',
        '    except Exception as e:',
        '        out["modules"][m] = None',
        'print(json.dumps(out))'
    ].join('\n')
    const r = await run(python, ['-c', code], { timeout: 90000 })
    let value
    if (!r.ok) {
        value = { ok: false, bin: python, error: (r.stderr || `could not run ${python}`).split('\n').slice(-2).join(' '), missing: Object.values(TASS_PY_MODULES), modules: {} }
    } else {
        try {
            const j = JSON.parse(r.stdout.split('\n').pop())
            const missing = Object.keys(TASS_PY_MODULES).filter((m) => !j.modules[m]).map((m) => TASS_PY_MODULES[m])
            value = { ok: missing.length === 0, bin: python, version: j.python, executable: j.executable, modules: j.modules, missing }
        } catch (e) {
            value = { ok: false, bin: python, error: `unexpected output from ${python}`, missing: Object.values(TASS_PY_MODULES), modules: {} }
        }
    }
    _pyCache.set(python, { at: Date.now(), value })
    return value
}

// ---- status ----------------------------------------------------------------------
const _dl = { state: null }
function publicDl() {
    const d = _dl.state
    if (!d) return null
    const out = {}
    for (const k of Object.keys(d)) if (!k.startsWith('_')) out[k] = d[k]
    return out
}

export async function getTaxtriageStatus({ forcePython = false } = {}) {
    const cfg = loadConfig()
    const r = resolveTaxtriage()
    const [version, python, git] = await Promise.all([
        checkoutVersion(r.dir),
        checkTassPython(tassPython(), { force: forcePython }),
        hasGit()
    ])
    const pathogens = tassPathogenSheet(r)
    return {
        present: !!r.dir,
        dir: r.dir,
        source: r.source,
        version,
        candidates: r.candidates,
        customPath: cfg.path || null,
        customInvalid: r.customInvalid,
        ref: cfg.ref || DEFAULT_REF,
        repo: cfg.repo || DEFAULT_REPO,
        defaultRef: DEFAULT_REF,
        defaultRepo: DEFAULT_REPO,
        managedDir: MANAGED_DIR,
        submoduleDir: SUBMODULE_DIRS[0],
        pathogens,
        customPathogens: cfg.pathogens || null,
        thresholds: r.info ? r.info.thresholds : null,
        python,
        pythonSetting: cfg.python || null,
        git: git || null,
        ready: !!r.dir && !!pathogens && python.ok,
        download: publicDl(),
        ts: Date.now()
    }
}

export async function broadcastTaxtriageStatus(opts) {
    try { broadcastToAllActiveConnections('taxtriageStatus', await getTaxtriageStatus(opts)) } catch (e) { logger.error(`taxtriageStatus: ${e}`) }
}

// ---- settings from the UI ---------------------------------------------------------
// { path, ref, repo, python, pathogens }; '' / null clears a field. Returns { ok, error }.
export async function setTaxtriageSettings(msg = {}) {
    const cfg = loadConfig()
    if (msg.path !== undefined) {
        const p = normaliseCheckoutPath(msg.path)
        if (!p) cfg.path = null
        else {
            const info = inspectDir(p)
            if (!info.valid) return { ok: false, error: `${p} is not a usable TaxTriage checkout (${info.reason}).` }
            cfg.path = p
        }
    }
    if (msg.ref !== undefined) {
        const ref = String(msg.ref || '').trim()
        if (ref && !REF_RE.test(ref)) return { ok: false, error: `"${ref}" is not a valid branch, tag or commit.` }
        cfg.ref = ref || DEFAULT_REF
    }
    if (msg.repo !== undefined) {
        const repo = String(msg.repo || '').trim().replace(/\.git$/, '')
        if (repo && !REPO_RE.test(repo)) return { ok: false, error: `"${repo}" is not an https git URL.` }
        cfg.repo = repo || DEFAULT_REPO
    }
    if (msg.python !== undefined) {
        const py = String(msg.python || '').trim()
        cfg.python = py || null
    }
    if (msg.pathogens !== undefined) {
        const pf = String(msg.pathogens || '').trim().replace(/^file:\/\//, '')
        if (pf && !isFile(pf)) return { ok: false, error: `${pf} not found.` }
        cfg.pathogens = pf || null
    }
    saveConfig()
    await broadcastTaxtriageStatus({ forcePython: msg.python !== undefined })
    return { ok: true }
}

// ---- download / update (managed copy) -----------------------------------------------
function emitSoon() {
    getTaxtriageStatus().then((s) => broadcastThrottled('taxtriageStatus', s, 'taxtriageStatus', 400)).catch((e) => logger.error(e))
}
function logLine(state, text) {
    const lines = String(text).split(/\r?\n|\r/).map((s) => s.trimEnd()).filter(Boolean)
    if (!lines.length) return
    state.log = (state.log || []).concat(lines).slice(-60)
    emitSoon()
}

function spawnStep(state, cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        if (state._cancelled) return reject(Object.assign(new Error('cancelled'), { cancelled: true }))
        logLine(state, `$ ${cmd} ${args.join(' ')}`)
        let child
        try {
            child = spawn(cmd, args, { ...opts, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
        } catch (err) { return reject(err) }
        Object.defineProperty(state, '_child', { value: child, enumerable: false, writable: true, configurable: true })
        child.stdout.on('data', (d) => logLine(state, d))
        child.stderr.on('data', (d) => logLine(state, d))
        child.on('error', reject)
        child.on('close', (code, signal) => {
            state._child = null
            if (state._cancelled) return reject(Object.assign(new Error('cancelled'), { cancelled: true }))
            if (code === 0) resolve()
            else reject(new Error(`${path.basename(cmd)} ${args[0] === '-C' ? args[2] : args[0]} exited with ${code ?? signal}`))
        })
    })
}

// What match_paths.py needs from a checkout: bin/ plus the small assets
// (pathogen sheet, thresholds). The rest (~150 MB of examples, protein DBs,
// docs) is never fetched.
const SPARSE = ['/bin/', '/assets/*.csv', '/assets/*.json', '/LICENSE', '/README.md']

// git: sparse, shallow, partial clone of any ref (branch, tag or commit).
// Falls back to a plain shallow fetch when the git or server is too old for
// partial clone / sparse checkout.
async function gitFetchInto(state, dir, repo, ref) {
    fs.mkdirSync(dir, { recursive: true })
    await spawnStep(state, 'git', ['-C', dir, 'init', '-q'])
    await spawnStep(state, 'git', ['-C', dir, 'remote', 'add', 'origin', `${repo}.git`])
    let sparse = true
    try {
        await spawnStep(state, 'git', ['-C', dir, 'sparse-checkout', 'set', '--no-cone', ...SPARSE])
        await spawnStep(state, 'git', ['-C', dir, 'fetch', '--depth', '1', '--filter=blob:none', '--progress', 'origin', ref])
    } catch (err) {
        if (err.cancelled) throw err
        sparse = false
        logLine(state, 'sparse/partial fetch not available; fetching the full tree instead')
        try { await spawnStep(state, 'git', ['-C', dir, 'sparse-checkout', 'disable']) } catch (e) { /* older git */ }
        await spawnStep(state, 'git', ['-C', dir, 'fetch', '--depth', '1', '--progress', 'origin', ref])
    }
    await spawnStep(state, 'git', ['-c', 'advice.detachedHead=false', '-C', dir, 'checkout', '-q', '--force', '--detach', 'FETCH_HEAD'])
    return sparse
}

function getFollow(url, onResponse, onError, redirects = 5) {
    const req = https.get(url, { headers: { 'User-Agent': 'mytax2' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume()
            if (redirects <= 0) return onError(new Error('Too many redirects'))
            return getFollow(new URL(res.headers.location, url).toString(), onResponse, onError, redirects - 1)
        }
        if (res.statusCode !== 200) {
            res.resume()
            return onError(new Error(`HTTP ${res.statusCode} from ${url}`))
        }
        onResponse(res, req)
    })
    req.on('error', onError)
    return req
}

// No git: GitHub's codeload tarball of the ref, keeping bin/ and assets/ only.
function tarballInto(state, dir, repo, ref) {
    const m = repo.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)$/)
    if (!m) return Promise.reject(new Error('git is not installed, and tarball downloads only work for github.com repositories. Install git or set a local path.'))
    const url = `https://codeload.github.com/${m[1]}/${m[2]}/tar.gz/${encodeURIComponent(ref).replace(/%2F/g, '/')}`
    fs.mkdirSync(dir, { recursive: true })
    logLine(state, `GET ${url}`)
    return new Promise((resolve, reject) => {
        const keep = (p) => /^[^/]+\/bin(\/|$)/.test(p) || /^[^/]+\/assets(\/[^/]+\.(csv|json))?\/?$/.test(p) || /^[^/]+\/(LICENSE|README\.md)$/.test(p)
        const req = getFollow(url, (res) => {
            state.total = parseInt(res.headers['content-length'], 10) || 0
            Object.defineProperty(state, '_res', { value: res, enumerable: false, writable: true, configurable: true })
            res.on('data', (chunk) => {
                state.downloaded = (state.downloaded || 0) + chunk.length
                state.progress = state.total ? Math.round((100 * state.downloaded) / state.total) : null
                emitSoon()
            })
            const x = tar.x({ cwd: dir, strip: 1, filter: keep })
            res.pipe(x)
            x.on('finish', resolve)
            x.on('error', reject)
            res.on('error', reject)
        }, reject)
        Object.defineProperty(state, '_req', { value: req, enumerable: false, writable: true, configurable: true })
    })
}

export async function pullTaxtriage({ ref } = {}) {
    if (_dl.state && _dl.state.running) return
    const cfg = loadConfig()
    const useRef = String(ref || cfg.ref || DEFAULT_REF).trim()
    if (!REF_RE.test(useRef)) {
        _dl.state = { running: false, error: `Invalid ref "${useRef}"`, lastResult: 'failed' }
        return broadcastTaxtriageStatus()
    }
    if (ref && ref !== cfg.ref) { cfg.ref = useRef; saveConfig() }
    const repo = cfg.repo || DEFAULT_REPO
    const updating = inspectDir(MANAGED_DIR).valid
    const state = { running: true, phase: updating ? 'updating' : 'downloading', ref: useRef, repo, startedAt: Date.now(), log: [], error: null, lastResult: null, downloaded: 0, total: 0, progress: null }
    _dl.state = state
    await broadcastTaxtriageStatus()
    const git = await hasGit()
    const parent = path.dirname(MANAGED_DIR)
    const tmp = path.join(parent, `.taxtriage-tmp-${Date.now()}`)
    fs.mkdirSync(parent, { recursive: true })
    logger.info(`[taxtriage] ${updating ? 'updating' : 'downloading'} ${repo}@${useRef} into ${MANAGED_DIR} (${git ? 'git' : 'tarball'})`)
    try {
        let method
        if (git) {
            const sparse = await gitFetchInto(state, tmp, repo, useRef)
            method = sparse ? 'git (sparse: bin + assets *.csv/*.json)' : 'git'
        } else {
            await tarballInto(state, tmp, repo, useRef)
            method = 'tarball'
        }
        state.phase = 'checking'
        const info = inspectDir(tmp)
        if (!info.valid) throw new Error(`Fetched ${useRef}, but it is not a usable TaxTriage checkout (${info.reason}).`)
        let commit = null
        if (git) {
            const c = await run('git', ['-C', tmp, 'rev-parse', '--short=10', 'HEAD'])
            if (c.ok) commit = c.stdout
        }
        fs.writeFileSync(path.join(tmp, SOURCE_FILE), JSON.stringify({ repo, ref: useRef, method, commit, downloadedAt: new Date().toISOString() }, null, 2))
        // swap into place (keep the old copy until the new one is in)
        const old = `${MANAGED_DIR}.old-${Date.now()}`
        if (fs.existsSync(MANAGED_DIR)) fs.renameSync(MANAGED_DIR, old)
        fs.renameSync(tmp, MANAGED_DIR)
        if (fs.existsSync(old)) fs.rmSync(old, { recursive: true, force: true })
        state.lastResult = updating ? 'updated' : 'downloaded'
        logLine(state, `TaxTriage ${useRef}${commit ? ` (${commit})` : ''} is ready in ${MANAGED_DIR}`)
        logger.info(`[taxtriage] ${state.lastResult} ${repo}@${useRef}${commit ? ` (${commit})` : ''}`)
    } catch (err) {
        state.lastResult = err.cancelled ? 'cancelled' : 'failed'
        state.error = err.cancelled ? null : (err.message || String(err))
        if (!err.cancelled) logger.error(`[taxtriage] pull failed: ${state.error}`)
        try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (e) { /* ignore */ }
    } finally {
        state.running = false
        state.phase = null
        state.finishedAt = Date.now()
        flushThrottled('taxtriageStatus')
        await broadcastTaxtriageStatus()
    }
}

export function cancelTaxtriagePull() {
    const s = _dl.state
    if (!s || !s.running) return
    s._cancelled = true
    try { if (s._child) s._child.kill('SIGTERM') } catch (e) { /* ignore */ }
    try { if (s._res) s._res.destroy(Object.assign(new Error('cancelled'), { cancelled: true })) } catch (e) { /* ignore */ }
    try { if (s._req) s._req.destroy(Object.assign(new Error('cancelled'), { cancelled: true })) } catch (e) { /* ignore */ }
}
