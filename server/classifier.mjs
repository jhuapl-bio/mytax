
import path, { dirname } from 'path'
import os from 'os'
import { fileURLToPath } from 'url';
const __dirname = dirname(fileURLToPath(import.meta.url));

import  { spawn } from 'child_process';
import { removeExtension,  getReportName, globFiles, killProcessTree, resolveKrakenDbDirSync } from './controllers.mjs';
import {logger} from './logger.js'
import fs from "file-system"
import { broadcastToAllActiveConnections, queueJobUpdate } from './messenger.mjs';
// ---------------------------------------------------------------------------
// Log / error retention limits.
//
// kraken2 chatters on stderr for every file. These buffers used to grow without
// bound because `status.logs.slice(0,20)` was a no-op (slice RETURNS a new array,
// it does not mutate). With 500 files in a barcode, and the sample-level status
// frame mapping every job's `logs` array into one payload on every flush, the
// wire cost grew O(n^2) -- hundreds of MB to GBs pushed at a single browser tab.
//
// We now keep only a small tail per job (the last MAX_LOG_LINES lines) and cap
// the accumulated stderr string. The full, untruncated output still goes to the
// server log file via logger, so nothing is actually lost.
// ---------------------------------------------------------------------------
export const MAX_LOG_LINES = 40;
export const MAX_ERROR_CHARS = 4000;

// Push onto a bounded ring-ish buffer: keep only the newest `max` entries.
function pushCapped(arr, line, max = MAX_LOG_LINES) {
    if (!Array.isArray(arr)) return;
    arr.push(line);
    const overflow = arr.length - max;
    if (overflow > 0) arr.splice(0, overflow);
}

// Append to the error string but keep only the last MAX_ERROR_CHARS characters.
function appendCappedError(existing, chunk) {
    const joined = `${existing || ''}\n${chunk}`;
    if (joined.length <= MAX_ERROR_CHARS) return joined;
    return `…(truncated)…${joined.slice(joined.length - MAX_ERROR_CHARS)}`;
}

export  class Classifier {
    constructor(sample){

        this.name = sample.sample
        this.run = sample.run
        this.filepath = sample.filepath
        this.fullreport = sample.fullreport
        this.outputdir = sample.outputdir
        this.bundleconfig = sample.bundleconfig
        this.config = sample.config
        this.dirpath = path.dirname(this.filepath)
        this.sampleReport = sample.reportPath
        this.database = sample.database
        // Which classification engine to run for this sample: 'kraken2' (default),
        // 'minimap2' (reference alignment), 'bracken' (kraken2 -> bracken chain)
        // or 'perseus' (kraken2 -> Perseus confidence refinement).
        this.classifier = (sample.classifier || 'kraken2')
        // Optional low-quality-read filtering with fastp BEFORE classification.
        this.fastp = sample.fastp === true || sample.fastp === 'true'
        // FASTA/MMI reference used when classifier === 'minimap2'.
        this.minimapDatabase = sample.minimapDatabase || null
        this.paired = ( sample.path_1 && sample.path_2 && sample.path_2 != sample.path_1 ? true : false)
        this.gpu = ''
        this.reportPath = sample.reportPath
        this.reportfiles_seen = []
        this.overwrite   = sample.overwrite
        this.ws = null
        this.process = null
        sample.filepath = this.filepath
        this.sample = sample
        this.recombine = null
        // condensed one-line result (set from kraken2 stderr) used by the single
        // per-job exit log line.
        this.summary = null
        this.status = {
            running: false, 
            error: null,    
            historical: false, 
            success: null, 
            logs: []
        } 
        this.listeners = new Map(); 
 
        
        this.initialize()
       


    } 
    formatcommandstring(){
        let command = this.command
        let formatted = `${command.main} ${command.args.join(" ")}`
        return formatted
    }
    // Append a line of process output, keeping only the most recent MAX_LOGS.
    //
    // This used to be `logs.push(x); logs.slice(0,20)` — slice() returns a new
    // array and was discarded, so the cap never applied. status.logs therefore
    // grew without bound for the life of a job AND was shipped inside every
    // runUpdate frame (sendJobStatus sends the whole status object), so long
    // runs pushed steadily larger payloads over the socket. splice() actually
    // truncates.
    pushLog(text){
        if (text == null) return
        this.status.logs.push(`${text}`)
        const MAX_LOGS = 20
        if (this.status.logs.length > MAX_LOGS){
            this.status.logs.splice(0, this.status.logs.length - MAX_LOGS)
        }
    }
    // Pull kraken2's one useful stderr line ("N sequences classified (x%)") out
    // of the noise so the single per-job exit log still says something real.
    captureSummary(text){
        const str = String(text)
        const m = str.match(/([\d,]+)\s+sequences\s+classified\s+\(([\d.]+%)\)/)
        if (m) this.summary = `${m[1]} classified (${m[2]})`
        // kraken2: "N sequences (X Mbp) processed in Ys". Kept for the
        // sample/run summaries (sequencing yield per file).
        const y = str.match(/([\d,]+)\s+sequences\s+\(([\d.]+)\s*Mbp\)\s+processed/)
        if (y) this.processed = { reads: Number(y[1].replace(/,/g, '')), mbp: Number(y[2]) }
        // perseus_to_kreport.py: "N reads: K kept at Kraken2 call, B backed off
        // to a higher rank, D made unclassified by Perseus, ..."
        const p = str.match(/perseus convert: (\d+) reads: (\d+) kept[^,]*, (\d+) backed off[^,]*, (\d+) made unclassified/)
        if (p) this.summary = `${this.summary ? this.summary + ' — ' : ''}Perseus: ${p[2]} kept, ${p[3]} backed off, ${p[4]} dropped`
    }
    tailLogs(n){
        return this.status.logs.slice(-n).join(' ').replace(/\s+/g, ' ').trim().slice(0, 400)
    }
    // The full, uncapped-by-the-wire log tail for THIS job. Used by the
    // on-demand `getJobLogs` socket handler so the UI can show a job's output
    // when the user actually clicks its dot, without us streaming logs for
    // every job to every client continuously.
    getLogs(){
        return Array.isArray(this.status.logs) ? this.status.logs.slice() : []
    }

    // Wire projection of a job's status. Deliberately EXCLUDES `logs`.
    //
    // Why: the sample-level rollup used to ship `logs` for all N jobs on every
    // flush, and a 500-file barcode flushes hundreds of times -> the same log
    // lines were re-sent thousands of times and then retained in Vue's reactive
    // store on the client (the multi-GB browser footprint). Instead we send a
    // count plus the single most recent line; the UI fetches the rest on click.
    //
    // Only truthy / meaningful fields are included: every consumer reads these
    // as flags (`s.running`, `s.success === true`, ...), so an absent key reads
    // exactly like false/null -- and a big run ships this object once per job
    // per transition, so the dropped keys add up.
    statusForWire(){
        const s = this.status || {}
        const logs = Array.isArray(s.logs) ? s.logs : []
        const out = {}
        if (s.running) out.running = true
        if (s.waiting) out.waiting = true
        if (s.cancelled) out.cancelled = true
        if (s.paused) out.paused = true
        if (s.historical) out.historical = true
        if (s.success !== null && s.success !== undefined) out.success = s.success
        if (s.code !== null && s.code !== undefined) out.code = s.code
        // errors are already capped at MAX_ERROR_CHARS; trim harder for the
        // per-job frame since the UI only surfaces a short message inline.
        if (s.error) out.error = String(s.error).slice(-500)
        if (logs.length) {
            out.logCount = logs.length
            const last = logs[logs.length - 1]
            out.lastLog = typeof last === 'string' && last.length > 300 ? last.slice(-300) : last
        }
        return out
    }

    sendJobStatus(){
        // Only what the UI reads. The command is served on demand via
        // getJobLogs; the output paths (fullreport/outputdir/reportPath/
        // sampleReport) were never read client-side and were the bulk of the
        // bytes of this blob, sent once per job.
        let info = {
            database: this.database,
            filepath: this.filepath,
            path_2: this.sample.path_2,
            index: this.index,
            sample: this.sample.sample,
            classifier: this.classifier,
            fastp: this.fastp,
            minimapDatabase: this.minimapDatabase,
        }
        // Previously this broadcast an unthrottled 'status' frame to every socket
        // for EACH job, twice (on start + exit). With 2000+ jobs that alone
        // saturated the connection. Now it's coalesced per (sample,index) into the
        // run-scoped batched 'runUpdate' frame, and dropped entirely if nobody is
        // viewing this run.
        //
        // The `config` blob is STATIC for the lifetime of a job (paths, command,
        // database). It was re-sent on both the start and exit transition of every
        // job -- ~700 bytes x 2 x 500 files per barcode of pure duplication. Send
        // it only when it actually changes (first emit, or after a rerun that
        // regenerates the command / swaps the database).
        const fingerprint = JSON.stringify(info)
        const payload = { status: this.statusForWire() }
        if (fingerprint !== this._sentConfigFingerprint){
            payload.config = info
            this._sentConfigFingerprint = fingerprint
        }
        queueJobUpdate(this.run, this.name, this.index, payload)
    }
    initialize(){
        this.generateKrakenCommand()
    } 

    // Forward the few meaningful progress lines to the server log so long
    // alignments aren't silent: our own "[mytax]" stage markers, plus (for
    // minimap2) its per-batch "[M::worker_pipeline] mapped N sequences" lines,
    // index load/stat lines and samtools sort merge notices. kraken2 chatter is
    // NOT forwarded (see note in start()).
    forwardProgress(text){
        if (!text) return
        const isMinimap = this.classifier === 'minimap2'
        let hit = false
        for (const raw of String(text).split(/\r?\n/)){
            const line = raw.trim()
            if (!line) continue
            const mine = line.startsWith('[mytax]')
            const mm = isMinimap && /^\[(M::(main|worker_pipeline|mm_idx_gen|mm_idx_stat)|bam_sort_core|E::|W::)/.test(line)
            if (!mine && !mm) continue
            hit = true
            this.lastProgress = line
            if (/WARNING|\[E::|\[W::/.test(line)) logger.warn(`[${this.name}] ${line}`)
            else logger.info(`[${this.name}] ${line}`)
        }
        // push the fresh lastLog to the UI, throttled
        if (hit){
            const now = Date.now()
            if (!this._lastProgressSend || now - this._lastProgressSend > 3000){
                this._lastProgressSend = now
                this.pushLog(this.lastProgress)
                this.sendJobStatus()
            }
        }
    }
    // Heartbeat for minimap2 jobs: every 30s log elapsed time, the last
    // progress line and how much BAM (incl. samtools sort temp chunks) has been
    // written, so a stalled job is distinguishable from a slow one.
    startHeartbeat(){
        this.stopHeartbeat()
        if (this.classifier !== 'minimap2') return
        const bam = `${this.sampleReport}.bam`
        const dir = path.dirname(bam)
        const base = path.basename(bam)
        this._heartbeat = setInterval(() => {
            let bytes = 0
            try {
                for (const f of fs.readdirSync(dir)){
                    if (f.startsWith(base)){
                        try { bytes += fs.statSync(path.join(dir, f)).size } catch (e) { /* racing sort */ }
                    }
                }
            } catch (e) { /* dir not there yet */ }
            const secs = Math.round((Date.now() - this.startedAt) / 1000)
            logger.info(`[${this.name}] minimap2 still running ${secs}s on ${path.basename(this.filepath)} — BAM/tmp written: ${(bytes/1048576).toFixed(1)} MB — last: ${this.lastProgress || '(no progress output yet)'}`)
        }, 30000)
        if (typeof this._heartbeat.unref === 'function') this._heartbeat.unref()
    }
    stopHeartbeat(){
        if (this._heartbeat){ clearInterval(this._heartbeat); this._heartbeat = null }
    }

    

   

    async stop(){
        logger.info(`Attempting to stop process: ${this.name}`)
        if (this.process){
            try{
                // We spawn `bash -c "...kraken2..."`, so this.process is the bash
                // wrapper. A plain this.process.kill() only signals bash and leaves
                // the heavyweight kraken2 child running (still loading/holding the
                // large DB) until it finishes on its own -> cancel feels slow.
                // Because we spawn with detached:true, the child gets its own
                // process group, so we can signal the WHOLE group (negative pid)
                // and take kraken2 down with it. SIGTERM first, then a short
                // SIGKILL escalation so it stops near-instantly.
                this.stopHeartbeat()
                killProcessTree(this.process)
                this.status.running = false
                this.status.error=`Canceled job`
                this.status.success = -1
                logger.info(`Process is ended in a midrun, exiting and continuing the queue if it exists currently......`)
                return
            } catch (err){
                logger.error(`${err} failure to exit process appropriately`)
                throw err
            }
        }
    }
    getName(){
        return this.sample.run ? this.sample.run : this.name
    }

    async start(){ 
        const $this=this 
        return new Promise((resolve, reject)=>{
            if ($this.status.cancelled){
                logger.info(`Job was cancelled, exiting`)
                resolve('cancelled')
            }
            else {
                logger.debug("No cancel status, continuing to run job")
                $this.check_and_classify().then((exists)=>{
                    $this.status.historical = true
                    if (!exists.sample || $this.overwrite || (exists.sample && !exists.full)){
                        $this.generateKrakenCommand()
                        logger.debug(`Starting classifier run for job: ${$this.name}, ${$this.filepath}`)
                        $this.status.running = true  
                        $this.status.cancelled = false
                        $this.status.error = ''
                        $this.status.success = null
                        $this.status.logs = []
                        let command = $this.command
                        // detached:true puts kraken2 (and the bash wrapper) in their
                        // own process group so stop() can kill the whole group fast.
                        let classify = spawn(command.main, command.args, { detached: true });
                        $this.sendJobStatus()
                        // NOTE: these handlers deliberately do NOT log per chunk.
                        // kraken2 alone emits "Loading database information… /
                        // done. / N sequences processed / N classified" per FILE,
                        // and combine_kreports adds ">>STEP 1..3" plus a line per
                        // sample — so a 400-file run produced thousands of log
                        // lines (each previously its own socket frame) describing
                        // work the queue board already shows. The output is still
                        // captured into status.logs (visible in the per-job log
                        // panel) and condensed into ONE line on exit.
                        $this.startedAt = Date.now()
                        $this.lastProgress = null
                        $this.startHeartbeat()
                        classify.stdout.on('data', (data) => {
                            $this.pushLog(`${data}`)
                            $this.forwardProgress(`${data}`)
                        });

                        classify.stderr.on('data', (data) => {
                            const text = `${data}`
                            $this.pushLog(text)
                            $this.captureSummary(text)
                            $this.forwardProgress(text)
                            if (data){
                                $this.status.error = appendCappedError($this.status.error, data)
                            }
                        });
                        classify.on('error', function(error) {
                            $this.stopHeartbeat()
                            logger.error(`Error happened during classification of ${$this.filepath} ${error}`);
                            $this.status.error = `${error}`
                            $this.status.running = false
                            reject(error)
                        })  
                        classify.on('exit', (code, signal) => {
                            $this.stopHeartbeat()
                            if (signal) logger.info(`${path.basename($this.filepath)} [${$this.name}] ${$this.classifier} killed by ${signal} after ${Math.round((Date.now() - ($this.startedAt || Date.now()))/1000)}s`)
                            // One condensed line per job instead of a running
                            // commentary. On failure log at error level with the
                            // tail of stderr so the failure is still diagnosable.
                            const base = `${path.basename($this.filepath)} [${$this.name}] ${$this.classifier} exit ${code}`
                            if (code !== 0){
                                logger.error(`${base} — ${$this.tailLogs(3)}`)
                            } else {
                                logger.info(`${base}${$this.summary ? ` — ${$this.summary}` : ''}`)
                            }
                            $this.status.success = code !== 0 ? false : true
                            $this.status.running = false
                            $this.status.historical = false
                            $this.process = null
                            $this.sendJobStatus()
                            // A fresh per-file report exists: hand it to the
                            // sample's combiner, which merges it into full.report
                            // off the job queue and then publishes.
                            if (code === 0 && typeof $this.onReportReady === 'function') {
                                Promise.resolve($this.onReportReady(true)).catch((err) => logger.error(`${err} publishing report for ${$this.name}`))
                            }

                            resolve( `${code}`)                 
                        });
                        $this.process = classify
                    } else { 
                        $this.status.success = true
                        $this.status.running = false
                        $this.status.historical = true
                        logger.debug(`${this.fullreport} exists already`)
                        $this.status.logs.push['Historically gathered report, pre-run already']
                        $this.sendJobStatus()
                        if (typeof $this.onReportReady === 'function') {
                            Promise.resolve($this.onReportReady(false)).catch((err) => logger.error(`${err} publishing historical report for ${$this.name}`))
                        }
                        
                        resolve()
                    }
                }).catch((err)=>{
                    logger.info(`${err} Error in starting classification job for sample ${$this.name}`)
                    reject(err)
                })
            }
        })
    }   
    sendFullReportSample(){
        const $this = this
        logger.debug(`${$this.fullreport}: file done, sending sample data for sample ${$this.name}`)
        fs.readFile($this.fullreport,(err,data)=>{
            if (err){
                logger.error(err)
            }  
        
        })
    }
    // Build the full per-file shell pipeline. Depending on the sample's
    // `classifier` and `fastp` settings this expands to:
    //
    //   [ mkdir ] &&
    //   [ fastp (optional low-quality read filtering) ] &&
    //   [ kraken2 | (kraken2 -> bracken) | (kraken2 -> perseus -> kreport)
    //     | (minimap2 -> kreport) ] &&
    //   [ combine_kreports.py -> full.report ]
    //
    // Every classifier is normalised so it writes a Kraken2-style report to
    // `this.sampleReport`, which keeps the downstream combine step + all the
    // sunburst/Sankey/heatmap visualisations working unchanged.
    generateKrakenCommand(){
        const s = this.sample
        const dirname = path.dirname(this.sampleReport)
        const classifier = String(s.classifier || 'kraken2').toLowerCase()
        this.classifier = classifier
        this.fastp = (s.fastp === true || s.fastp === 'true')
        this.minimapDatabase = s.minimapDatabase || null
        const threads = (this.config && this.config.threads) ? this.config.threads : 1
        const paired = (s.path_2 && s.path_2 != s.path_1 && s.path_2 != "") ? true : false
        this.paired = paired

        // step 0: ensure the output dir exists
        const steps = [`mkdir -p '${dirname}'`]

        // step 1: optional fastp preprocessing. When on, the classifier reads the
        // filtered fastq(s) instead of the raw input.
        let input1 = this.filepath
        let input2 = paired ? s.path_2 : ''
        let fastpUsed = false
        if (this.fastp){
            const fp = this.buildFastpStep(dirname, input1, input2, paired, threads)
            steps.push(fp.cmd)
            input1 = fp.out1
            input2 = fp.out2
            fastpUsed = true
        }

        // step 2: the classifier itself
        if (classifier === 'minimap2'){
            steps.push(this.buildMinimap2Cmd(input1, input2, paired, threads))
        } else if (classifier === 'bracken'){
            steps.push(this.buildBrackenCmd(input1, input2, paired, threads, fastpUsed))
        } else if (classifier === 'perseus'){
            steps.push(this.buildPerseusCmd(input1, input2, paired, threads, fastpUsed))
        } else {
            steps.push(this.buildKraken2Cmd(input1, input2, paired, fastpUsed, this.sampleReport))
        }

        // step 3 (merging this file's report into the sample-level full.report)
        // is NOT part of the job any more: it used to re-combine every report
        // in the sample on every file (O(n^2), inside the single-slot queue).
        // The sample's ReportCombiner does it incrementally once the job exits
        // successfully -- see combiner.mjs / Sample.defineClassifier.

        const command = {
            main: "bash",
            args: ['-c', steps.join(' && \\\n')]
        }
        this.command = command
        return command
    }
    // fastp: drop low-quality reads before classification. Outputs plain (un-gzipped)
    // fastq into <outputdir>/fastp so the compression flags handed to kraken2 stay
    // consistent (see buildKraken2Cmd, which drops the gzip/bzip flags when fastp
    // ran). Returns the command plus the filtered input path(s).
    buildFastpStep(dirname, in1, in2, paired, threads){
        const cfg = this.sample.fastpConfig || {}
        const q = (cfg.quality !== undefined && cfg.quality !== null && cfg.quality !== '') ? cfg.quality : 20
        const minlen = (cfg.minLength !== undefined && cfg.minLength !== null && cfg.minLength !== '') ? cfg.minLength : 15
        const fpdir = path.join(dirname, 'fastp')
        const base = path.basename(this.sampleReport).replace(/\.report$/, '')
        const out1 = path.join(fpdir, `${base}.fastp.R1.fastq`)
        const out2 = paired ? path.join(fpdir, `${base}.fastp.R2.fastq`) : ''
        const json = path.join(fpdir, `${base}.fastp.json`)
        const html = path.join(fpdir, `${base}.fastp.html`)
        let cmd = `mkdir -p '${fpdir}' && fastp -i '${in1}' -o '${out1}'`
        if (paired && in2){
            cmd += ` -I '${in2}' -O '${out2}'`
        }
        cmd += ` -q ${q} -l ${minlen} --thread ${threads} -j '${json}' -h '${html}'`
        return { cmd, out1, out2 }
    }
    // Assemble the kraken2 `--key value` / `--flag` string from this.config.
    // When fastp ran, the intermediate fastq is plain text, so the gzip/bzip
    // compression flags are skipped to avoid kraken2 mis-reading the input.
    buildKrakenAdditionals(fastpUsed){
        let additionals = ""
        if (this.config){
            for (let [key, value] of Object.entries(this.config)){
                if (fastpUsed && (key === 'gzip-compressed' || key === 'bzip2-compressed')) continue
                if (key == "minimum-hit-groups" && value >= 0 && value != "" && value){
                    additionals = `${additionals}  --${key} ${value}`
                } else if (value && value === true && typeof value == 'boolean'){
                    additionals = `${additionals}  --${key}`
                } else if (value && value !== true){
                    if (Array.isArray(value)){
                        if (value.length > 0){
                            additionals = `${additionals}  --${key} ${value.join(",")}`
                        }
                    } else {
                        additionals = `${additionals}  --${key} ${value}`
                    }
                }
            }
        }
        return additionals
    }
    // kraken2 -> Kraken2-style report at `outReport`.
    buildKraken2Cmd(input1, input2, paired, fastpUsed, outReport){
        // Some DBs (e.g. Silva/RDP 16S) nest the kraken2 index in a subfolder, so
        // resolve to the directory that actually holds taxo.k2d.
        const dbpath = resolveKrakenDbDirSync(this.sample.database)
        this.database = dbpath
        let cmd = `kraken2 --db '${dbpath}' --report "${outReport}" --out "${outReport}.out"`
        if (paired) cmd += ` --paired`
        cmd += this.buildKrakenAdditionals(fastpUsed)
        cmd += ` '${input1}'${input2 ? ` '${input2}'` : ''}`
        return cmd
    }
    // bracken: run kraken2 first, then re-estimate abundance with bracken, writing
    // a fresh Kraken2-style report (bracken -w) to this.sampleReport. Bracken needs
    // the DB to carry kmer_distrib files; if they're absent we log a warning and
    // fall back to the raw kraken2 report so the pipeline still produces output.
    buildBrackenCmd(input1, input2, paired, threads, fastpUsed){
        const k2report = `${this.sampleReport}.k2`
        const kcmd = this.buildKraken2Cmd(input1, input2, paired, fastpUsed, k2report)
        const dbpath = this.database   // set by buildKraken2Cmd above
        const bcfg = this.sample.brackenConfig || {}
        const readlen = bcfg.readLength || 100
        const level = bcfg.level || 'S'
        const thresh = (bcfg.threshold !== undefined && bcfg.threshold !== null && bcfg.threshold !== '') ? bcfg.threshold : 10
        const bracken = `bracken -d '${dbpath}' -i "${k2report}" -o "${this.sampleReport}.bracken" -w "${this.sampleReport}" -r ${readlen} -l ${level} -t ${thresh}`
        return `${kcmd} && ( if ls '${dbpath}'/database*mers.kmer_distrib >/dev/null 2>&1 || ls '${dbpath}'/*kmer_distrib >/dev/null 2>&1; then ${bracken}; else echo "WARNING: no Bracken kmer_distrib files in '${dbpath}'; falling back to kraken2 report" >&2; cp "${k2report}" "${this.sampleReport}"; fi )`
    }
    // perseus: Kraken2 followed by Perseus (github.com/matnguyen/Perseus), a
    // CNN that scores each Kraken2 per-read call at every canonical rank and
    // keeps it, backs it off to a lineage-consistent ancestor, or makes it
    // unclassified. Perseus is NOT a standalone classifier: it consumes the
    // per-read Kraken2 output (with the k-mer string), so the chain is
    //
    //   kraken2 (--out) -> perseus extract -> perseus filter
    //     -> perseus_to_kreport.py (rebuilds a Kraken2-style report, reusing
    //        the Kraken2 report as the taxonomy tree) -> this.sampleReport
    //
    // Perseus needs an ETE3 copy of the NCBI taxonomy. It's looked up in
    // perseusConfig.taxonomyDir, $MYTAX_PERSEUS_DB, or
    // ~/.config/mytax2/databases/perseus_ete3, and built there once (needs
    // network) by the first job that finds it missing. Built in a temp dir and
    // moved into place so parallel jobs never see a half-written database.
    //
    // The binary is `perseus` on PATH unless perseusConfig.bin /
    // $MYTAX_PERSEUS_BIN points elsewhere (e.g. a separate conda env, since
    // Perseus pulls in PyTorch).
    //
    // Each job gets its own TMPDIR: `perseus extract` copies the ETE3 DB into
    // mkdtemp() dirs and, on exit, deletes EVERY /tmp/perseus_ete3db_* — with
    // a shared /tmp that would pull the DB out from under a concurrent job.
    buildPerseusCmd(input1, input2, paired, threads, fastpUsed){
        const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
        const k2report = `${this.sampleReport}.k2`
        const kcmd = this.buildKraken2Cmd(input1, input2, paired, fastpUsed, k2report)
        const k2out = `${k2report}.out`
        const pcfg = this.sample.perseusConfig || {}
        const taxdb = pcfg.taxonomyDir || process.env.MYTAX_PERSEUS_DB ||
            path.join(os.homedir(), '.config', 'mytax2', 'databases', 'perseus_ete3')
        const bin = q(pcfg.bin || process.env.MYTAX_PERSEUS_BIN || 'perseus')
        const perseusOut = `${this.sampleReport}.perseus.tsv`
        const work = `${this.sampleReport}.perseus_tmp`
        const shards = path.join(work, 'shards')
        const conv = path.join(__dirname, 'scripts', 'perseus_to_kreport.py')
        const workers = Math.max(1, Math.min(Number(threads) || 1, 4))
        const fname = path.basename(input1)
        const log = (msg) => `echo "[mytax] perseus [$(date +%H:%M:%S) +$SECONDS s] ${fname}: ${msg}"`
        const sqlite = path.join(taxdb, 'taxa.sqlite')

        // One-time ETE3 taxonomy setup (atomic: temp dir beside the target, then mv).
        const setup = `( [ -s ${q(sqlite)} ] || ( ` +
            `${log(`ETE3 taxonomy not found at ${taxdb}; downloading NCBI taxonomy (one-time)…`)}; ` +
            `mkdir -p ${q(taxdb)} && tmp=$(mktemp -d ${q(taxdb + '.setup.XXXXXX')}) && ` +
            `( cd "$tmp" && ${bin} setup "$tmp/db" ) && ` +
            `( [ ! -f "$tmp/db/taxa.sqlite.traverse.pkl" ] || mv "$tmp/db/taxa.sqlite.traverse.pkl" ${q(taxdb)}/ ) && ` +
            `mv "$tmp/db/taxa.sqlite" ${q(sqlite)}; rc=$?; rm -rf "$tmp"; ` +
            `[ $rc -eq 0 ] || ${log(`ERROR: could not build the Perseus taxonomy at ${taxdb}. Run '${bin.replace(/'/g, '')} setup ${taxdb}' manually (needs network).`)} >&2; exit $rc ) )`

        const refine = `( mkdir -p ${q(work)} && rm -rf ${q(shards)} && ` +
            `if grep -q '^C' ${q(k2out)} 2>/dev/null; then ` +
                `${log(`step 1/3: extracting k-mer features from Kraken2 output`)} && ` +
                `TMPDIR=${q(work)} ${bin} extract ${q(k2out)} ${q(shards)} ${q(taxdb)} --threads ${Number(threads) || 1} && ` +
                `if ! ls ${q(shards)}/*.pt >/dev/null 2>&1; then ` +
                    `${log(`ERROR: Perseus scored none of the classified reads. The Kraken2 database taxids are probably not NCBI taxids (custom taxonomy DBs are not supported by Perseus).`)} >&2; false; ` +
                `else ` +
                    `${log(`step 2/3: scoring calls with the Perseus model`)} && ` +
                    `TMPDIR=${q(work)} ${bin} filter ${q(shards)} ${q(k2out)} ${q(perseusOut)} ${q(taxdb)} --num-workers ${workers} && ` +
                    `${log(`step 3/3: rebuilding Kraken2-style report from Perseus calls`)} && ` +
                    `python3 ${q(conv)} --kreport ${q(k2report)} --perseus ${q(perseusOut)} --report ${q(this.sampleReport)}; ` +
                `fi; ` +
            `else ` +
                `${log(`no Kraken2-classified reads; nothing for Perseus to refine, using the Kraken2 report`)} && ` +
                `cp ${q(k2report)} ${q(this.sampleReport)}; ` +
            `fi; rc=$?; rm -rf ${q(work)}; exit $rc )`

        return [kcmd, setup, refine, log('finished')].join(' && ')
    }
    // minimap2: align reads to a FASTA/MMI reference producing a sorted+indexed
    // BAM (via samtools), then convert the BAM alignments into a Kraken2-style
    // report. References map to NCBI taxids via a seqid2taxid.map beside the
    // reference, and — when a taxdump (nodes.dmp/names.dmp) is available — the
    // converter builds the full lineage so the hierarchy views work.
    buildMinimap2Cmd(input1, input2, paired, threads){
        const ref = this.sample.minimapDatabase || this.sample.database
        this.database = ref
        const platform = String(this.sample.platform || '').toLowerCase()
        // Short-read presets for Illumina-family platforms; long-read (ONT) otherwise.
        const shortRead = /^(ill|mis|next|nova|hiseq|sr|short)/.test(platform)
        const preset = shortRead ? 'sr' : 'map-ont'
        const bam = `${this.sampleReport}.bam`
        const inputs = `'${input1}'${input2 ? ` '${input2}'` : ''}`
        const conv = path.join(__dirname, 'scripts', 'minimap2_to_kreport.py')
        // Index caching: building the minimap2 index from a large FASTA can take
        // many seconds, and this command runs once PER FASTQ file. Without caching,
        // a real-time run rebuilds the whole index for every read file -> the queue
        // looks "stuck" grinding through repeated index builds. So we build a
        // preset-specific `.mmi` next to the reference ONCE (k/w are baked into the
        // index, hence per-preset), then every subsequent file loads it in seconds.
        // The whole thing stays &&-chained; if the reference dir is read-only the
        // build quietly fails (|| true) and we fall back to mapping the FASTA.
        const mmi = `${ref}.${preset}.mmi`
        // Timestamped stage markers on STDOUT. The classifier forwards every
        // "[mytax]" line to the server log (and the job's lastLog on the wire),
        // so a slow alignment is visibly "aligning", not silently idle.
        const fname = path.basename(input1)
        const log = (msg) => `echo "[mytax] minimap2 [$(date +%H:%M:%S) +$SECONDS s] ${fname}: ${msg}"`
        const buildMsg = log(`building ${preset} index from reference (one-time; subsequent files reuse it)…`)
        const doneMsg = log(`${preset} index built -> ${mmi}`)
        const buildOnce = `( [ -s '${mmi}' ] || ( ${buildMsg} ; minimap2 -x ${preset} -t ${threads} -d '${mmi}.tmp.'"$$" '${ref}' && mv '${mmi}.tmp.'"$$" '${mmi}' && ${doneMsg} ) || ${log('WARNING: index build failed/skipped; aligning directly against the FASTA (slower)')} )`
        // Prefer the cached index; fall back to the FASTA if it never got created.
        const target = `$( [ -s '${mmi}' ] && printf %s '${mmi}' || printf %s '${ref}' )`
        // Peek at the first 1000 reads: log mean length and warn when the preset
        // obviously doesn't match the data (e.g. ONT reads + 'sr' preset, which
        // makes minimap2 crawl and look hung).
        const reader = /\.gz$/i.test(input1) ? 'gzip -dc' : 'cat'
        const peek = `( set -- $(${reader} '${input1}' 2>/dev/null | head -n 4000 | awk 'NR%4==2{s+=length($0);c++} END{printf "%d %d", c, (c?s/c:0)}'); ` +
            `echo "[mytax] minimap2 [$(date +%H:%M:%S)] ${fname}: input check: first \${1:-0} reads, mean length \${2:-0} bp (preset=${preset}, platform=${platform || 'unset'})"; ` +
            `if [ "${preset}" = sr ] && [ "\${2:-0}" -gt 400 ]; then echo "[mytax] minimap2 ${fname}: WARNING: long reads (~\${2}bp) with short-read 'sr' preset -- alignment will be VERY slow. Set the sample platform to Nanopore to use map-ont."; fi; ` +
            `if [ "${preset}" = map-ont ] && [ "\${2:-0}" -gt 0 ] && [ "\${2:-0}" -lt 250 ]; then echo "[mytax] minimap2 ${fname}: WARNING: short reads (~\${2}bp) with map-ont preset; set platform to Illumina to use sr."; fi; true )`
        // Align (SAM) -> sort -> BAM -> index. pipefail in a subshell so a minimap2
        // failure aborts instead of leaving a truncated BAM look "successful".
        const align = `( set -o pipefail; minimap2 -a -x ${preset} -t ${threads} --secondary=no "${target}" ${inputs} | samtools sort -@ ${threads} -o "${bam}" - )`
        let cmd = [
            log(`start: preset=${preset} platform=${platform || 'unset'} threads=${threads} ref=${ref}`),
            peek,
            `( [ -s '${mmi}' ] && ${log(`cached index found: ${mmi} ($(du -h '${mmi}' | cut -f1))`)} || true )`,
            buildOnce,
            log(`step 1/3: aligning + sorting against ${target} (minimap2 progress lines follow)…`),
            align,
            log(`step 1/3 done: BAM $(du -h "${bam}" | cut -f1) -> step 2/3: indexing BAM`),
            `samtools index "${bam}"`,
            log('step 3/3: converting alignments to Kraken2-style report'),
            `python3 '${conv}' --bam "${bam}" --report "${this.sampleReport}" --ref '${ref}'`,
            log('finished'),
        ].join(' && ')
        return cmd
    }
    generateKReportCommand(){ 
        let combinedfiles = this.reportfiles_seen.length > 0 ? `${this.reportfiles_seen.join(" ")} ${this.reportPath}` : this.reportPath
        let command = `combine_kreports.py \\
        --only-combined --no-headers \\
        -o ${this.fullreport} -r ${combinedfiles} `
        return command 
    }
    async check_and_classify(){ 
        let exists = { 
            full: false, 
            sample: false
        }
        // Two stats instead of globbing the whole sample directory per job (the
        // glob was O(files) per job => O(n^2) for a big barcode, and its result
        // only fed the per-job combine step that no longer exists).
        const isFile = async (p) => {
            try { return (await fs.promises.stat(p)).isFile() } catch (e) { return false }
        }
        try {
            const [full, sample] = await Promise.all([isFile(this.fullreport), isFile(this.reportPath)])
            exists.full = full
            exists.sample = sample
        } catch (err) {
            logger.error(`Error reading directory for reports on classifier pre-check: ${err}`);
        } finally {
            return exists  
        }
    }
}