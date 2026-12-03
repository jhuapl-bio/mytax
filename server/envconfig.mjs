// ---------------------------------------------------------------------------
// envconfig.mjs — point the server at the right toolchain for however Mytax2
// was installed (conda env or venv), even when the shell that started it was
// never activated (systemd, an IDE, `npm run server` in a fresh terminal).
//
// Every external tool (kraken2, combine_kreports.py, bracken, minimap2,
// samtools, fastp, perseus, python3 for server/scripts) is spawned through
// $PATH, so all this module has to do is put the environment's bin
// directories at the front of process.env.PATH before anything is spawned.
// index.mjs imports it FIRST for that reason.
//
// Resolution order:
//   1. .mytax-env.json in the repo root (written by scripts/install.sh), or
//      the file named by $MYTAX_ENV_FILE
//   2. an activated environment: $VIRTUAL_ENV, or $CONDA_PREFIX (not "base")
//   3. default locations: <repo>/venvs/<name>, ~/venvs/<name>, then
//      <conda root>/envs/<name> for the usual conda/miniforge/mamba roots
//      (<name> = $MYTAX_ENV_NAME || mytax2)
//   4. nothing found: leave PATH alone ("system" — tools must be on PATH)
//
// Layouts:
//   conda: <prefix>/bin
//   venv:  <prefix>/bin (python, pip, perseus) + <prefix>/tools/bin (the
//          command-line tools install.sh put there with micromamba)
// ---------------------------------------------------------------------------
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const ENV_FILE = process.env.MYTAX_ENV_FILE || path.join(REPO, '.mytax-env.json')
const ENV_NAME = process.env.MYTAX_ENV_NAME || 'mytax2'

const exists = (p) => { try { fs.accessSync(p); return true } catch (e) { return false } }
const isVenv = (p) => !!p && exists(path.join(p, 'pyvenv.cfg'))
const isConda = (p) => !!p && exists(path.join(p, 'conda-meta'))

function describeVenv(prefix, source) {
    const tools = path.join(prefix, 'tools')
    const hasTools = isConda(tools)
    const mm = path.join(prefix, 'bin', 'micromamba')
    return {
        method: 'venv',
        prefix,
        source,
        bins: [path.join(prefix, 'bin')].concat(hasTools ? [path.join(tools, 'bin')] : []),
        python: path.join(prefix, 'bin', 'python'),
        toolsPrefix: hasTools ? tools : null,
        micromamba: exists(mm) ? mm : null,
    }
}

function describeConda(prefix, source, name) {
    return {
        method: 'conda',
        prefix,
        source,
        name: name || path.basename(prefix),
        bins: [path.join(prefix, 'bin')],
        python: path.join(prefix, 'bin', 'python'),
    }
}

function condaRoots() {
    const home = os.homedir()
    const roots = []
    // the conda that's on PATH / was used to activate, if any
    if (process.env.CONDA_EXE) roots.push(path.resolve(path.dirname(process.env.CONDA_EXE), '..'))
    if (process.env.MAMBA_ROOT_PREFIX) roots.push(process.env.MAMBA_ROOT_PREFIX)
    for (const d of ['miniforge3', 'mambaforge', 'miniconda3', 'anaconda3', 'micromamba', '.conda']) {
        roots.push(path.join(home, d))
    }
    roots.push('/opt/homebrew/Caskroom/miniforge/base', '/usr/local/Caskroom/miniforge/base',
        '/opt/conda', '/opt/miniconda3', '/opt/miniforge3')
    return [...new Set(roots)]
}

export function resolveEnvironment() {
    // 1. install file
    try {
        const f = JSON.parse(fs.readFileSync(ENV_FILE, 'utf8'))
        if (f && f.prefix) {
            if (f.method === 'venv' && isVenv(f.prefix)) return describeVenv(f.prefix, ENV_FILE)
            if (f.method === 'conda' && isConda(f.prefix)) return describeConda(f.prefix, ENV_FILE, f.name)
            // stale file (env deleted/moved): fall through to detection
        }
    } catch (e) { /* no install file */ }

    // 2. activated environment
    if (isVenv(process.env.VIRTUAL_ENV)) return describeVenv(process.env.VIRTUAL_ENV, 'activated venv')
    if (isConda(process.env.CONDA_PREFIX) && process.env.CONDA_DEFAULT_ENV !== 'base') {
        return describeConda(process.env.CONDA_PREFIX, 'activated conda env', process.env.CONDA_DEFAULT_ENV)
    }

    // 3. default locations
    for (const venv of [path.join(REPO, 'venvs', ENV_NAME), path.join(os.homedir(), 'venvs', ENV_NAME)]) {
        if (isVenv(venv)) return describeVenv(venv, 'default venv location')
    }
    for (const root of condaRoots()) {
        const p = path.join(root, 'envs', ENV_NAME)
        if (isConda(p)) return describeConda(p, 'default conda location', ENV_NAME)
    }

    // 4. nothing: use PATH as-is
    return { method: 'system', prefix: null, source: 'PATH', bins: [], python: 'python3' }
}

export function applyEnvironment(env = resolveEnvironment()) {
    if (env.bins && env.bins.length) {
        const current = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
        process.env.PATH = [...env.bins, ...current.filter((p) => !env.bins.includes(p))].join(path.delimiter)
    }
    if (env.method === 'venv') process.env.VIRTUAL_ENV = env.prefix
    if (env.method === 'conda') process.env.CONDA_PREFIX = env.prefix
    process.env.MYTAX_ENV_METHOD = env.method
    return env
}

// Applied on import so it happens before any other module spawns a process.
export const environment = applyEnvironment()

// Plain console: logger.js may not be configured yet at this point.
console.log(environment.method === 'system'
    ? '[mytax] environment: none found (no .mytax-env.json, activated env, venvs/mytax2 or conda env "mytax2"); using PATH as-is'
    : `[mytax] environment: ${environment.method} at ${environment.prefix} (from ${environment.source})`)
