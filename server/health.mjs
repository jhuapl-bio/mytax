// health.mjs
// -----------------------------------------------------------------------------
// Backend dependency health + in-UI installer.
//
// The classifier shells out to external binaries (kraken2, combine_kreports.py
// from KrakenTools) and optional ONT tools (dorado, guppy_barcoder). If any of
// those are missing the run silently fails mid-pipeline. This module:
//   * detects whether each tool is present (+ version + resolved path),
//   * reports OS / arch + conda|mamba availability so the UI can guide the user,
//   * installs the conda-installable tools into the server's ACTIVE environment
//     on request, streaming live logs back over the socket.
//
// Security note: the client only ever sends a dependency `key`. The actual
// package list + channels are looked up from the fixed DEPENDENCIES registry
// below, never taken from the client, so a socket message can't inject an
// arbitrary `conda install <anything>`.
// -----------------------------------------------------------------------------

import { exec, spawn } from 'child_process';
import os from 'os';
import path from 'path';
import { logger } from './logger.js';
import { broadcastToAllActiveConnections } from './messenger.mjs';
import { resolveTool } from './tools.mjs';
import { environment } from './envconfig.mjs';
import { checkTassPython, clearTassPythonCache, tassPython } from './taxtriage.mjs';
import { retryUnavailableTass } from './tass.mjs';

// Run a shell command and resolve a normalized result. Never rejects.
function run(cmd, timeout = 9000) {
    return new Promise((resolve) => {
        exec(cmd, { timeout, windowsHide: true }, (err, stdout, stderr) => {
            resolve({
                ok: !err,
                code: err ? (err.code == null ? 1 : err.code) : 0,
                stdout: (stdout || '').toString().trim(),
                stderr: (stderr || '').toString().trim(),
            });
        });
    });
}

// First non-empty line of combined output (version strings land on either fd).
function firstLine(res) {
    const txt = (res.stdout || res.stderr || '').split('\n').map(s => s.trim()).filter(Boolean);
    return txt.length ? txt[0] : null;
}

// -----------------------------------------------------------------------------
// Dependency registry.
//   required    -> drives the aggregate "backend ready" light (red if missing).
//   bin         -> binary located via `command -v` to decide presence.
//   version     -> command run (if present) to surface a version string.
//   conda       -> non-null => offer a one-click install button in the UI.
//   manual/docs -> always shown so users can install by hand if they prefer.
// -----------------------------------------------------------------------------
export const DEPENDENCIES = [
    {
        key: 'kraken2',
        label: 'Kraken2',
        required: true,
        bin: 'kraken2',
        version: 'kraken2 --version',
        conda: ['kraken2'],
        manual: 'conda install -y -c bioconda -c conda-forge kraken2',
        docs: 'https://github.com/DerrickWood/kraken2/wiki/Manual',
        description: 'Core taxonomic classifier. Required to classify any sample.',
    },
    {
        key: 'krakentools',
        label: 'KrakenTools',
        required: true,
        bin: 'combine_kreports.py',
        version: null, // combine_kreports.py has no stable --version flag
        conda: ['krakentools'],
        manual: 'conda install -y -c bioconda krakentools',
        docs: 'https://github.com/jenniferlu717/KrakenTools',
        description: 'Provides combine_kreports.py, used to merge per-file reports into each sample’s full.report.',
    },
    {
        key: 'fastp',
        label: 'fastp',
        required: false,
        bin: 'fastp',
        version: 'fastp --version',
        conda: ['fastp'],
        manual: 'conda install -y -c bioconda fastp',
        docs: 'https://github.com/OpenGene/fastp',
        description: 'Optional low-quality read filtering applied before classification when a sample enables the fastp toggle.',
    },
    {
        key: 'minimap2',
        label: 'minimap2',
        required: false,
        bin: 'minimap2',
        version: 'minimap2 --version',
        conda: ['minimap2'],
        manual: 'conda install -y -c bioconda minimap2',
        docs: 'https://github.com/lh3/minimap2',
        description: 'Optional alternative classifier: aligns reads to a FASTA/MMI reference (converted to a Kraken2-style report).',
    },
    {
        key: 'samtools',
        label: 'samtools',
        required: false,
        bin: 'samtools',
        version: 'samtools --version',
        conda: ['samtools'],
        manual: 'conda install -y -c bioconda samtools',
        docs: 'https://www.htslib.org/',
        description: 'Sorts and indexes the minimap2 BAM output and is read back to tally per-reference hits.',
    },
    {
        key: 'bracken',
        label: 'Bracken',
        required: false,
        bin: 'bracken',
        version: 'bracken -v',
        conda: ['bracken'],
        manual: 'conda install -y -c bioconda bracken',
        docs: 'https://github.com/jenniferlu717/Bracken',
        description: 'Optional alternative classifier: re-estimates abundances from a Kraken2 run (needs a Bracken-built database).',
    },
    {
        key: 'perseus',
        label: 'Perseus',
        required: false,
        // MYTAX_PERSEUS_BIN lets Perseus live in its own env (it pulls in
        // PyTorch); the classifier honours the same variable.
        bin: process.env.MYTAX_PERSEUS_BIN || 'perseus',
        version: `${process.env.MYTAX_PERSEUS_BIN || 'perseus'} --version`,
        conda: ['perseus'],
        // venv installs use pip; PyPI stops at 1.1.2, so take the 1.2.0 release
        // (same version bioconda ships) straight from GitHub.
        pip: ['perseus-metagenomics @ https://github.com/matnguyen/Perseus/archive/refs/tags/v1.2.0.tar.gz'],
        manual: 'Included by scripts/install.sh (conda or venv). Otherwise: conda install -c conda-forge -c bioconda perseus, or pip install "perseus-metagenomics @ https://github.com/matnguyen/Perseus/archive/refs/tags/v1.2.0.tar.gz"',
        docs: 'https://github.com/matnguyen/Perseus',
        description: 'Optional alternative classifier: refines Kraken2 per-read calls with a confidence model, backing off or dropping unreliable fine-rank assignments. Best suited to long reads (ONT/PacBio) and NCBI-taxonomy Kraken2 databases. Downloads an NCBI taxonomy copy on first use.',
    },
    {
        key: 'tass-python',
        label: 'TASS scoring: Python packages',
        required: false,
        bin: null, // checked by importing the modules (see checkDependency)
        version: null,
        // pandas / numpy / biopython are already part of the base install
        conda: ['pysam', 'sourmash', 'scipy', 'seaborn', 'matplotlib-base', 'openpyxl', 'tqdm'],
        pip: ['pysam', 'sourmash', 'scipy', 'seaborn', 'matplotlib', 'openpyxl', 'tqdm'],
        manual: 'pip install pysam sourmash scipy seaborn matplotlib openpyxl tqdm biopython pandas numpy   (or: conda install -c conda-forge -c bioconda pysam sourmash scipy seaborn matplotlib-base openpyxl tqdm biopython pandas numpy)',
        docs: 'https://github.com/jhuapl-bio/taxtriage/blob/main/docs/tass-scoring.md',
        description: 'Optional: what TaxTriage\'s match_paths.py imports to compute TASS confidence scores for minimap2 samples. The TaxTriage scripts themselves are set up under "TASS scoring (TaxTriage)" above.',
    },
    {
        key: 'conda',
        label: 'Conda / Mamba',
        required: false,
        bin: 'conda',
        version: 'conda --version',
        conda: null, // conda is the installer itself, not installable from here
        manual: 'Install Miniconda: https://docs.conda.io/en/latest/miniconda.html',
        docs: 'https://docs.conda.io/projects/conda/en/stable/user-guide/install/index.html',
        description: 'Package manager used to install the tools above directly from this UI.',
    },
    {
        key: 'dorado',
        label: 'Dorado',
        required: false,
        bin: 'dorado',
        version: 'dorado --version',
        conda: null, // distributed as a standalone binary, not via bioconda
        manual: 'Use "Download dorado" under Basecalling & demultiplexing, or a release binary: https://github.com/nanoporetech/dorado/releases',
        docs: 'https://github.com/nanoporetech/dorado',
        description: 'Optional ONT basecaller + demultiplexer. Needed only for samples set to basecall or demultiplex.',
    },
    {
        key: 'guppy',
        label: 'Guppy barcoder',
        required: false,
        bin: 'guppy_barcoder',
        version: 'guppy_barcoder --version',
        conda: null, // distributed via Oxford Nanopore, not bioconda
        manual: 'Install via Oxford Nanopore (MinKNOW / community.nanoporetech.com).',
        docs: 'https://community.nanoporetech.com',
        description: 'Optional legacy ONT demultiplexer (discontinued upstream). dorado is preferred.',
    },
];

// Probe a single dependency: presence, resolved path, optional version.
export async function checkDependency(dep) {
    // dorado / guppy may come from a custom path or an in-app download, not
    // just $PATH (see tools.mjs), so resolve those the same way the pipeline does.
    let present = false;
    let binPath = null;
    let source = 'path';
    if (dep.key === 'tass-python') {
        // Python modules, not a binary: import them with the interpreter that
        // runs match_paths.py.
        const py = await checkTassPython();
        const installable = !!(dep.conda || dep.pip);
        const custom = tassPython() !== environment.python && environment.method !== 'system';
        return {
            key: dep.key, label: dep.label, required: dep.required,
            present: py.ok,
            version: py.ok
                ? `python ${py.version} · pysam ${py.modules.pysam} · sourmash ${py.modules.sourmash}`
                : (py.error ? null : `missing: ${py.missing.join(', ')}`),
            path: py.executable || py.bin,
            source: 'python',
            // a separately configured interpreter isn't the env the installer targets
            installable: installable && !custom,
            manual: py.error ? `${py.error}. ${dep.manual}` : `missing: ${py.missing.join(', ')}. ${dep.manual}`,
            docs: dep.docs,
            description: dep.description,
        };
    }
    if (dep.key === 'dorado' || dep.key === 'guppy') {
        const r = await resolveTool(dep.key);
        present = !!r.path;
        binPath = r.path;
        source = r.source;
    } else {
        const found = await run(`command -v ${dep.bin}`);
        present = !!(found.ok && found.stdout);
        if (present) binPath = found.stdout.split('\n')[0].trim();
    }
    let version = null;
    if (present && dep.version) {
        const cmd = binPath && (dep.key === 'dorado' || dep.key === 'guppy')
            ? `'${binPath.replace(/'/g, `'\\''`)}' --version 2>&1`
            : dep.version;
        const v = await run(cmd);
        version = firstLine(v);
    }
    return {
        key: dep.key,
        label: dep.label,
        required: dep.required,
        present,
        version,
        path: binPath,
        source,
        installable: !!(dep.conda || dep.pip),
        manual: dep.manual,
        docs: dep.docs,
        description: dep.description,
    };
}

// Full snapshot: OS, conda/mamba, every dependency, and an aggregate flag.
export async function getHealth() {
    const dependencies = [];
    for (const dep of DEPENDENCIES) {
        // sequential keeps load light and ordering deterministic for the UI
        // eslint-disable-next-line no-await-in-loop
        dependencies.push(await checkDependency(dep));
    }

    const mamba = await run('command -v mamba');
    const condaDep = dependencies.find(d => d.key === 'conda') || {};

    const requiredMissing = dependencies.filter(d => d.required && !d.present).map(d => d.key);

    return {
        os: {
            platform: process.platform,            // 'darwin' | 'linux' | 'win32'
            arch: os.arch(),                       // 'x64' | 'arm64' ...
            release: os.release(),
            type: os.type(),
        },
        conda: {
            present: !!condaDep.present,
            path: condaDep.path || null,
            version: condaDep.version || null,
            mamba: !!(mamba.ok && mamba.stdout),
            mambaPath: (mamba.ok && mamba.stdout) ? mamba.stdout.split('\n')[0].trim() : null,
            env: process.env.CONDA_DEFAULT_ENV || process.env.CONDA_PREFIX || null,
        },
        // How Mytax2 was installed and where its tools come from (envconfig.mjs).
        environment: {
            method: environment.method,   // 'conda' | 'venv' | 'system'
            prefix: environment.prefix,
            source: environment.source,
        },
        dependencies,
        ok: requiredMissing.length === 0,
        requiredMissing,
        installing: _installing,
        ts: Date.now(),
    };
}

// -----------------------------------------------------------------------------
// Installer. One install at a time (guarded by _installing) so concurrent
// clients can't kick off competing conda transactions in the same env.
// -----------------------------------------------------------------------------
let _installing = null; // dependency key currently installing, or null

export function isInstalling() {
    return _installing;
}

function emitLog(key, text) {
    broadcastToAllActiveConnections('installLog', { key, line: text });
}

// Work out how to install `dep` into the environment Mytax2 is running from:
//   conda  -> mamba/conda install into that env's prefix (not whatever env
//             happens to be active)
//   venv   -> pip for Python packages (dep.pip), otherwise micromamba into
//             <venv>/tools, where scripts/install.sh put the other CLI tools
//   system -> the old behaviour: conda/mamba into the active env
const CHANNELS = ['-c', 'conda-forge', '-c', 'bioconda'];
async function installPlan(dep) {
    const env = { ...process.env };
    if (environment.method === 'venv') {
        if (dep.pip) {
            return { mgr: environment.python, args: ['-m', 'pip', 'install', '--upgrade', ...dep.pip], env };
        }
        const mm = environment.micromamba || ((await run('command -v micromamba')).stdout.split('\n')[0].trim() || null);
        if (!mm || !environment.toolsPrefix) {
            return { error: `This venv has no tools directory. Re-run: bash scripts/install.sh --venv --prefix ${environment.prefix}` };
        }
        env.MAMBA_ROOT_PREFIX = path.join(environment.prefix, '.mamba');
        return { mgr: mm, args: ['install', '-y', '-p', environment.toolsPrefix, ...CHANNELS, ...(dep.conda || [])], env };
    }
    if (!dep.conda) {
        return { error: `${dep.label} can't be installed automatically. ${dep.manual}` };
    }
    // Prefer mamba (much faster solver) if it's available, else conda.
    const hasMamba = (await run('command -v mamba')).ok;
    const mgr = hasMamba ? 'mamba' : 'conda';
    if (!(await run(`command -v ${mgr}`)).ok) {
        return { error: 'Neither conda nor mamba was found on PATH. Install Miniforge, or re-run scripts/install.sh.' };
    }
    const target = environment.method === 'conda' ? ['-p', environment.prefix] : [];
    env.CONDA_CHANNEL_PRIORITY = 'strict';
    return { mgr, args: ['install', '-y', ...target, ...CHANNELS, ...dep.conda], env };
}

export async function installDependency(key) {
    const dep = DEPENDENCIES.find(d => d.key === key);
    if (!dep) {
        broadcastToAllActiveConnections('installStatus', { key, ok: false, running: false, error: `Unknown tool '${key}'.` });
        return;
    }
    if (!dep.conda && !dep.pip) {
        broadcastToAllActiveConnections('installStatus', {
            key, ok: false, running: false,
            error: `${dep.label} can't be installed automatically. ${dep.manual}`,
        });
        return;
    }
    if (_installing) {
        broadcastToAllActiveConnections('installStatus', {
            key, ok: false, running: false,
            error: `An install (${_installing}) is already running. Please wait for it to finish.`,
        });
        return;
    }

    const plan = await installPlan(dep);
    if (plan.error) {
        broadcastToAllActiveConnections('installStatus', { key, ok: false, running: false, error: plan.error });
        return;
    }
    const { mgr, args, env } = plan;

    _installing = key;
    const cmdline = `${mgr} ${args.join(' ')}`;

    broadcastToAllActiveConnections('installStatus', { key, running: true, ok: null, error: null });
    emitLog(key, `$ ${cmdline}\n`);
    logger.info(`[health] installing ${dep.label}: ${cmdline}`);

    let child;
    try {
        child = spawn(mgr, args, { env });
    } catch (err) {
        _installing = null;
        emitLog(key, `\n[error] ${err.message}\n`);
        broadcastToAllActiveConnections('installStatus', { key, ok: false, running: false, error: err.message });
        return;
    }

    child.stdout.on('data', d => emitLog(key, d.toString()));
    child.stderr.on('data', d => emitLog(key, d.toString()));

    child.on('error', async (err) => {
        _installing = null;
        emitLog(key, `\n[error] ${err.message}\n`);
        logger.error(`[health] install error for ${key}: ${err}`);
        broadcastToAllActiveConnections('installStatus', { key, ok: false, running: false, error: err.message });
        try { broadcastToAllActiveConnections('health', await getHealth()); } catch (e) { logger.error(e); }
    });

    child.on('exit', async (code) => {
        _installing = null;
        if (key === 'tass-python') { clearTassPythonCache(); if (code === 0) setTimeout(() => retryUnavailableTass(), 0); }
        emitLog(key, `\n[${path.basename(mgr)}] exited with code ${code}\n`);
        let depNow = null;
        let health = null;
        try {
            health = await getHealth();
            depNow = health.dependencies.find(d => d.key === key);
        } catch (e) {
            logger.error(e);
        }
        const ok = code === 0 && depNow && depNow.present;
        let error = null;
        if (!ok) {
            if (code !== 0) error = `Install exited with code ${code}. See the log above for details.`;
            else if (depNow && !depNow.present) error = 'Install finished but the tool is still not detected on PATH. You may need to restart the server so the new binary is picked up.';
            else error = 'Install did not complete successfully.';
        }
        broadcastToAllActiveConnections('installStatus', { key, ok: !!ok, running: false, code, error });
        if (health) broadcastToAllActiveConnections('health', health);
        logger.info(`[health] install of ${key} finished: ok=${!!ok} code=${code}`);
    });
}
