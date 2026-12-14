import glob from "glob-all"
import {logger} from './logger.js'
import PQueue from 'p-queue';
import os from 'os'
import { broadcastToAllActiveConnections, broadcastThrottled, flushThrottled, queueLogLine, startLogFlusher, emitToRunViewers, queueMetrics, queueRunMeta } from './messenger.mjs';
import { protocol } from './protocol.mjs';
import { taxonStore } from './taxonstore.mjs';
import { storage } from "./storage.mjs";
import { scheduler } from "./scheduler.mjs";
import path from 'path'
import { fileURLToPath } from 'url'
import {Barcoder} from "./barcoder.mjs"
import { Downloader } from "./downloader.mjs"
import { Run  } from "./run.mjs";
import {  globFiles, getKrakenConfigDefault , openPath,  rmFile, rmDir, resolveKrakenDbDirSync } from './controllers.mjs';
import fs from "fs"
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { parse } from "csv-parse"
import  { spawn } from 'child_process';
export  class Orchestrator { 
    constructor(){         
        this.sessions = {}
        this.queueList = []
        this.userSettings = new Map()
        this.homepath = os.homedir(); 
        this.savePath = path.join(this.homepath, ".config", "mytax2")
        this.userSavePath = path.join(this.homepath, ".config", "mytax2", "users")
        this.configuration = path.join(this.savePath, "config.json")
        this.historyPath = path.join(this.savePath, "runs")
        this.databasespath = path.join(this.homepath, ".config", "mytax2", "databases")
        // Each entry declares the engine it feeds (`type`) and a short
        // `description`; the frontend groups the database selectors by `type`
        // and shows the description under each option. `type: 'kraken2'` is the
        // implicit default for legacy entries that omit it.
        this.databases = [
            {
                url: 'https://genome-idx.s3.amazonaws.com/kraken/k2_viral_20231009.tar.gz',
                decompress: true,
                type: 'kraken2',
                label: 'Viral (RefSeq, 2023-10-09)',
                description: 'RefSeq viral genomes only. Small and fast — good for viral screening, but anything non-viral comes back unclassified.',
                final: 'k2_viral_20231009',
                key: 'k2_viral_20231009',
                fullpath: path.join(this.databasespath, "k2_viral_20231009")
            },
            {
                url: 'https://genome-idx.s3.amazonaws.com/kraken/k2_viral_20250714.tar.gz',
                decompress: true,
                type: 'kraken2',
                label: 'Viral (RefSeq, 2025-07-14)',
                description: 'Same scope as the 2023 viral set with a newer RefSeq build. Prefer this one unless you need to reproduce older results.',
                final: 'k2_viral_20250714',
                key: 'k2_viral_20250714',
                fullpath: path.join(this.databasespath, "k2_viral_20250714")
            },
            {
                url: "https://media.githubusercontent.com/media/jhuapl-bio/mytax/master/databases/flukraken2.tar.gz",
                decompress: true,
                type: 'kraken2',
                label: 'Influenza (flukraken2)',
                description: 'Purpose-built influenza database with segment and subtype-level labels. Use for flu typing, not general metagenomics.',
                final: 'flukraken2',
                nested: true,
                key: 'flukraken2',
                fullpath: path.join(this.databasespath, "flukraken2")
            },
            {
                url: "https://media.githubusercontent.com/media/jhuapl-bio/mytax/master/databases/marine_mammal_mitochondrion-refseq-20210629.tar.gz",
                decompress: true,
                type: 'kraken2',
                label: 'Marine mammal mitogenomes (2021-06-29)',
                description: 'Marine mammal mitochondrial genomes from RefSeq. Intended for eDNA / mitochondrial barcoding work.',
                final: 'marine_mammal_mitochondrion-refseq-20210629',
                nested: true,
                key: 'MarineMitogenome20210629',
                fullpath: path.join(this.databasespath, "marine_mammal_mitochondrion-refseq-20210629")
            },
            {
                url: "https://media.githubusercontent.com/media/jhuapl-bio/mytax/master/databases/20260916_refseq_mitochondrion.tar.gz",
                decompress: true,
                type: 'kraken2',
                label: 'Standard mitogenomes (2026-09-16)',
                description: 'Standard mitochondrial genomes from RefSeq. Intended for eDNA / mitochondrial barcoding work.',
                final: '20260916_refseq_mitochondrion',
                // nested:false -> extract INTO databases/<final>/ so detection works
                // whatever the tarball's internal top folder is called (or if the
                // .k2d files sit at its root); resolveKrakenDbDirSync finds the
                // index up to 2 levels down.
                nested: false,
                key: 'StandardMitogenome20260916',
                fullpath: path.join(this.databasespath, "20260916_refseq_mitochondrion")
            },
            {
                url: "https://genome-idx.s3.amazonaws.com/kraken/k2_pluspfp_08_GB_20260626.tar.gz",
                decompress: true,
                type: 'kraken2',
                label: 'PlusPFP 8 GB (2026-06-26)',
                description: 'Broad-spectrum: bacteria, archaea, viruses, plasmids, protozoa, fungi and human, capped at 8 GB. The general-purpose default.',
                final: 'k2_pluspfp_08_GB_20260626',
                nested: false,
                key: 'pluspfp8 20260626',
                fullpath: path.join(this.databasespath, "k2_pluspfp_08_GB_20260626")
            },
            {
                url: "https://genome-idx.s3.amazonaws.com/kraken/k2_pluspfp_08gb_20250714.tar.gz",
                decompress: true,
                type: 'kraken2',
                label: 'PlusPFP 8 GB (2025-07-14)',
                description: 'Same broad-spectrum scope as the 2026 PlusPFP build, one release older.',
                final: 'k2_pluspfp_08gb_20250714',
                nested: false,
                key: 'pluspf8_20250714',
                fullpath: path.join(this.databasespath, "k2_pluspfp_08gb_20250714")
            },
            {
                url: "https://genome-idx.s3.amazonaws.com/kraken/16S_Greengenes13.5_20200326.tgz",
                decompress: true,
                type: 'kraken2',
                label: '16S — Greengenes 13.5',
                description: '16S rRNA amplicon reference. Only classifies 16S reads — shotgun data will come back mostly unclassified.',
                final: '16S_Greengenes_k2db',
                nested: true,
                key: 'Greengenes13.5',
                fullpath: path.join(this.databasespath, "16S_Greengenes_k2db")
            },
            {
                // genome-idx 16S tarballs extract to a `<name>_k2db` folder (same
                // convention as Greengenes above). `final` must be that real folder
                // name; `aliases` keeps detecting any legacy / renamed copies.
                url: "https://genome-idx.s3.amazonaws.com/kraken/16S_Silva132_20200326.tgz",
                decompress: true,
                type: 'kraken2',
                label: '16S — SILVA r132',
                description: '16S rRNA amplicon reference (SILVA release 132). 16S reads only.',
                final: '16S_SILVA132_k2db',
                nested: true,
                key: 'SILVA132',
                aliases: ['16S_Silva132_20200326'],
                fullpath: path.join(this.databasespath, "16S_SILVA132_k2db")
            },
            {
                url: "https://genome-idx.s3.amazonaws.com/kraken/16S_Silva138_20200326.tgz",
                decompress: true,
                type: 'kraken2',
                label: '16S — SILVA r138',
                description: '16S rRNA amplicon reference (SILVA release 138, newer curation than r132). 16S reads only.',
                final: '16S_SILVA138_k2db',
                nested: true,
                key: 'SILVA138',
                aliases: ['16S_Silva138_20200326'],
                fullpath: path.join(this.databasespath, "16S_SILVA138_k2db")
            },
            {
                url: "https://genome-idx.s3.amazonaws.com/kraken/16S_RDP11.5_20200326.tgz",
                decompress: true,
                type: 'kraken2',
                label: '16S — RDP 11.5',
                description: '16S rRNA amplicon reference (Ribosomal Database Project 11.5). 16S reads only.',
                final: '16S_RDP_k2db',
                nested: true,
                key: 'RDP11.5',
                aliases: ['16S_RDP11.5_20200326'],
                fullpath: path.join(this.databasespath, "16S_RDP_k2db")
            },

            // ---- minimap2 reference databases (FASTA / MMI) -----------------
            // Unlike kraken2 (which needs a built index directory), minimap2
            // aligns against a nucleotide reference: a single FASTA/MMI file,
            // optionally gzipped (minimap2 reads .gz directly). These are pulled
            // to the SAME databases directory as the kraken2 sets and are NOT
            // extracted (decompress:false). Users can also point a sample at any
            // local FASTA via a custom path in the samplesheet dialog. Drop a
            // `<ref>.seqid2taxid.map` beside the file to get real NCBI taxids in
            // the generated report (otherwise deterministic synthetic ids are used).
            {
                url: "https://ftp.ncbi.nlm.nih.gov/refseq/release/viral/viral.1.1.genomic.fna.gz",
                decompress: false,
                type: 'minimap2',
                label: 'RefSeq viral genomes (FASTA)',
                description: 'Nucleotide FASTA of RefSeq viral genomes for alignment-based classification. Pair with the NCBI taxdump for full lineages.',
                final: 'viral.1.1.genomic.fna.gz',
                key: 'minimap2_refseq_viral',
                fullpath: path.join(this.databasespath, "viral.1.1.genomic.fna.gz")
            },

            // ---- NCBI taxonomy dump (nodes.dmp / names.dmp) -----------------
            // Not a classifier database: it lets the minimap2 report converter
            // build full taxonomic lineages (so the hierarchy / heatmap / sunburst
            // views work) from a reference's seqid2taxid.map. Auto-pulled to
            // databases/taxdump/ the same way as the kraken2 sets, and hidden from
            // the per-sample classifier selectors (filtered out client-side).
            {
                url: "https://ftp.ncbi.nlm.nih.gov/pub/taxonomy/taxdump.tar.gz",
                decompress: true,
                type: 'taxdump',
                label: 'NCBI taxonomy dump',
                description: 'Not a classifier database. Supplies nodes.dmp / names.dmp so minimap2 reports can be given full taxonomic lineages.',
                final: 'taxdump',
                key: 'ncbi_taxdump',
                fullpath: path.join(this.databasespath, "taxdump")
            },

            // Add other databases here
        ];
        this.defaultLocation = ""
        this.watcher = {} 
        this.watcherBC = {} 
        this.queueRecords = {}
        const $this = this
        
        this.downloader = new Downloader(
            path.join(this.homepath, ".config", "mytax2", "databases")
        );
        this.downloader.databases = this.databases

        this.changeReportDir() 
        this.runs = []
        // Per-run outcome (done / some failed / all failed / database problem),
        // folded into the all-runs queue summary so the run dropdown shows a
        // terminal state even for runs that finished before this server started.
        scheduler.outcomeProvider = () => this.runOutcomes()
        this.defaultwatchpath = "/var/lib/minknow/data" 
        this.defaultdatabase = path.join(this.homepath, ".config", "mytax2", "databases", "k2_viral")
        // this.portServer = 7688
        try{
            this.read_config()
        } catch (err){
            logger.error(err)
        }
        this.queueLengthInterval = true
        
        this.samples = []
        this.watchdir = null
        this.reportfile = null
        this.match = "*(.fastq.gz|.fq.gz)"
        this.taxonomy = null;
        this.database = null
        this.type = "single"
        this.logger = logger
        // Buffer log lines instead of emitting a socket frame per line. See
        // queueLogLine/startLogFlusher in messenger.mjs -- consecutive duplicates
        // collapse and the whole window ships as one frame.
        logger.on("data", (stream)=>{
            try{
                queueLogLine(stream)
            } catch (err){
                console.error("no websocket connection %o", err)
            }
        })
        startLogFlusher()
        
        this.logdata = []
        this.overwrite = {}
        this.seenfiles = {
            bcs: [],
            fastqs: [],
        }
        this.queuedFastqs = []
        this.streamout = null
        this.seenstream = null   
        this.compressed = false
        this.ext = ".fastq"
        this.seenfile = null 
        this.enableQueue()
        this.checkdatabases()
        try{
            this.loadruns({})
        } catch (err){
            logger.error(err)
        }
        this.streamoutseen = null 
    } 
    
    async loadUserSettings(userId) { 
        const filePath = path.join(this.userSavePath, `${userId}.json`);
        let exists = await fs.existsSync(filePath)
        if (exists) {
            const settings = await fs.readFileSync(filePath, 'utf8')
            this.userSettings.set(userId, JSON.parse(settings));
        } else {
            this.userSettings.set(userId, this.getDefaultSettings());
        }
        return this.userSettings.get(userId);
    }
    async openPath(directoryPath) {
        try{
            if (directoryPath){
                await openPath(directoryPath)
            } else {
                await openPath(this.savePath)
            }
        } catch (err){
            logger.error(err)
            broadcastToAllActiveConnections("alert", { message: `Could not open ${directoryPath ? directoryPath : this.savePath}` })
        }
    }
    // Reveal a reference database's folder in the host OS file browser. Resolved
    // server-side from the db key so aliases / nested kraken2 index dirs are
    // handled, and so the client can never point this at an arbitrary path.
    async openDatabasePath(dbkey){
        let db = this.databases.find((d)=>{ return d.key == dbkey })
        if (!db){
            logger.error(`Database ${dbkey} not found, cannot open path`)
            broadcastToAllActiveConnections("alert", { message: `Unknown database "${dbkey}"` })
            return
        }
        // For single-file references (minimap2) open the containing folder.
        let target = db.type === 'minimap2'
            ? path.dirname(db.fullpath || path.join(this.databasespath, db.final))
            : (db.fullpath || this.resolveTopDir(db))
        if (!fs.existsSync(target)){
            // Not downloaded yet — fall back to the databases root so the user
            // still lands somewhere useful.
            target = this.databasespath
        }
        await this.openPath(target)
    }
    // Delete a downloaded reference database from disk. Destructive and
    // unconditional; the frontend is responsible for confirming with the user.
    async deleteDatabase(dbkey){
        let index = this.databases.findIndex((d)=>{ return d.key == dbkey })
        if (index === -1){
            logger.error(`Database ${dbkey} not found, cannot delete`)
            broadcastToAllActiveConnections("alert", { message: `Unknown database "${dbkey}"` })
            return
        }
        let db = this.databases[index]
        if (db.downloading){
            broadcastToAllActiveConnections("alert", { message: `Database "${dbkey}" is downloading — cancel the download first.` })
            return
        }
        try{
            if (db.type === 'minimap2'){
                // Single reference file.
                await rmFile(db.fullpath || path.join(this.databasespath, db.final))
            } else {
                // Remove the whole top-level folder (not the resolved nested index
                // dir) so no orphaned taxonomy/library files are left behind.
                await rmDir(this.resolveTopDir(db))
            }
            logger.info(`Deleted database ${dbkey}`)
            // Drop the stale on-disk pointer; checkdatabase only refreshes it when
            // the folder still exists.
            this.databases[index].fullpath = null
            this.databases[index].exists = false
            this.databases[index].size = 0
            this.databases[index].progress = null
            this.databases[index].error = null
            await this.checkdatabase(dbkey)
            broadcastToAllActiveConnections('databaseStatus', { status: this.databases[index] })
            broadcastToAllActiveConnections('databases', this.databases)
        } catch (err){
            logger.error(`Could not delete database ${dbkey}: ${err}`)
            this.databases[index].error = `${err && err.message ? err.message : err}`
            broadcastToAllActiveConnections('databaseStatus', { status: this.databases[index] })
            broadcastToAllActiveConnections("alert", { message: `Could not delete database "${dbkey}": ${this.databases[index].error}` })
        }
    }
    getDefaultSettings() {
        return { 
            database: this.defaultdatabase,
            gpu: false,
            watchpath: this.defaultwatchpath,
            // ... other default settings
        };
    }
    async updateUserSettings(userId, settings) {
        // Update settings for the user
        let currentSettings = this.userSettings.get(userId) || {};
        this.userSettings.set(userId, { ...currentSettings, ...settings });
        // Save to file
        await this.saveUserSettingsToFile(userId);
    }
    // resolveTopDir: pick the on-disk database folder for an entry by trying its
    // canonical `final` name first, then any `aliases` (legacy / renamed copies).
    // Returns the first that exists, else the canonical path (may not exist yet).
    resolveTopDir(db){
        let candidates = [db.final, ...((db.aliases) || [])]
        for (const name of candidates){
            let p = path.join(this.databasespath, name)
            try { if (fs.existsSync(p)) return p } catch (e){ /* skip */ }
        }
        return path.join(this.databasespath, db.final)
    }
    // sizeOfDb: bytes of the kraken2 index (hash.k2d), falling back to summing any
    // *.k2d files found anywhere under the top dir.
    async sizeOfDb(topPath, dbDir, dbkey){
        let bytes = 0
        try {
            bytes = fs.statSync(path.join(dbDir, 'hash.k2d')).size
        } catch (e){
            try {
                let k2dFiles = await globFiles(`${topPath}/**/*.k2d`)
                for (let f of k2dFiles){
                    try { bytes += fs.statSync(f).size } catch (err) { /* skip */ }
                }
            } catch (err){ logger.error(`Could not size database ${dbkey}: ${err}`) }
        }
        return bytes
    }
    // minimap2 references are single files (not kraken2 index directories), so
    // presence == the file exists on disk and size == the file's own size.
    checkFileDatabase(value){
        let filePath = value.fullpath || path.join(this.databasespath, value.final)
        try{
            if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()){
                value.exists = true
                value.fullpath = filePath
                value.size = this.formatSize(fs.statSync(filePath).size)
            } else {
                value.exists = false
                value.size = 0
            }
        } catch (err){
            value.exists = false
            value.size = 0
        }
        return value
    }
    // The NCBI taxdump is a directory of *.dmp files; presence == nodes.dmp exists.
    checkTaxdumpDatabase(value){
        const dir = value.fullpath || path.join(this.databasespath, value.final)
        try{
            if (fs.existsSync(path.join(dir, 'nodes.dmp'))){
                value.exists = true
                value.fullpath = dir
                let bytes = 0
                for (const f of ['nodes.dmp', 'names.dmp']){
                    try { bytes += fs.statSync(path.join(dir, f)).size } catch (e){ /* skip */ }
                }
                value.size = this.formatSize(bytes)
            } else {
                value.exists = false
                value.size = 0
            }
        } catch (err){
            value.exists = false
            value.size = 0
        }
        return value
    }
    async checkdatabases(){
        try{
            for (let [ key, value ] of Object.entries(this.databases)){
                if (value.type === 'minimap2'){
                    this.checkFileDatabase(value)
                    broadcastToAllActiveConnections('databaseStatus', { status: value })
                    continue
                }
                if (value.type === 'taxdump'){
                    this.checkTaxdumpDatabase(value)
                    broadcastToAllActiveConnections('databaseStatus', { status: value })
                    continue
                }
                let topPath = this.resolveTopDir(value)
                if (fs.existsSync(topPath)){
                    // Resolve to the actual kraken2 index dir (handles nested 16S sets).
                    let dbDir = resolveKrakenDbDirSync(topPath)
                    let bytes = await this.sizeOfDb(topPath, dbDir, value.key)
                    value.exists = true
                    value.fullpath = dbDir
                    value.size = this.formatSize(bytes)
                } else {
                    value.exists = false
                    value.size = 0
                }
                broadcastToAllActiveConnections('databaseStatus', { status: value })
            }
        } catch (err){
            logger.error(err)
        }
    }
    formatSize(size){
        if (size > 1000000000){
            return `${(size / 1000000000).toFixed(2)} GB`
        } else if (size > 1000000){
            return `${(size / 1000000).toFixed(2)} MB`
        } else if (size > 1000){
            return `${(size / 1000).toFixed(2)} KB`
        }
        return `${size} B`
    }
    async checkdatabase(dbkey){
        try{
            let databaseIdx = this.databases.findIndex((d)=>{ return d.key == dbkey })
            if (databaseIdx === -1){
                return
            }
            let database = this.databases[databaseIdx]
            if (database.type === 'minimap2'){
                this.checkFileDatabase(database)
                return
            }
            if (database.type === 'taxdump'){
                this.checkTaxdumpDatabase(database)
                return
            }
            // Pick the on-disk top dir (canonical name or a legacy alias).
            let topPath = this.resolveTopDir(database)
            let exists = fs.existsSync(topPath)
            if (!exists){
                // Directory isn't there -> mark as not present so the UI shows the
                // "needs download" state instead of a stale size/spinner.
                this.databases[databaseIdx].exists = false
                this.databases[databaseIdx].size = 0
                return
            }
            // Resolve to the directory that actually holds the kraken2 index
            // (handles Silva/RDP nesting). This becomes the fullpath the frontend
            // hands to kraken2 (item-value="fullpath").
            let dbDir = resolveKrakenDbDirSync(topPath)
            let bytes = await this.sizeOfDb(topPath, dbDir, dbkey)
            let size = this.formatSize(bytes)
            if (database.size != size){
                logger.info(`Database ${dbkey} has changed, updating size`)
            }
            this.databases[databaseIdx].exists = true
            this.databases[databaseIdx].fullpath = dbDir
            this.databases[databaseIdx].size = size
            return
        } catch (err){
            logger.error(err)
        }
    }

    async saveUserSettingsToFile(userId) {
        const userSettings = this.userSettings.get(userId);
        // check that the dir for this.userSavePath exists if not then mkdirp
        let exists = await fs.existsSync(this.userSavePath)
        if (!exists){
            await fs.mkdirSync(this.userSavePath, { recursive: true });
        }
        if (userSettings) {
            const filePath = path.join(this.userSavePath, `${userId}.json`);
            await fs.writeFileSync(filePath, JSON.stringify(userSettings, null, 4));
        }
    } 

    async sendMessageToUser(userId, message) {
        if (storage.activeConnections.has(userId)) {
            let userSocket = storage.activeConnections.get(userId);
            userSocket.emit('message', message);
        } else {
            console.log(`User ${userId} is not connected.`);
        }
    }
    async cancelDownload(database){
        try{
            let index = this.databases.findIndex((d)=>{
                return d.key == database
            })
            if (index != -1){
                const db = this.databases[index]
                if (typeof db._cancel === 'function'){
                    // Aborts the transfer and rejects the pending download; the
                    // downloadfile() catch block publishes the final state.
                    logger.info(`Cancelling download of ${database}`)
                    db._cancel()
                } else {
                    try{
                        if (db.stream) db.stream.destroy()
                    } catch (err){
                        console.error(err)
                    } finally {
                        db.downloading = false
                        db.phase = null
                        await this.checkdatabase(db.key)
                        broadcastToAllActiveConnections('databaseStatus', { status: db })
                    }
                }
                
            }
        } catch (err){
            console.error(err)
        }
    }

    // databaseIsPresent: true if the DB dir exists on disk with a kraken index in it.
    databaseIsPresent(db){
        try{
            if (!db || !db.fullpath) return false
            if (!fs.existsSync(db.fullpath)) return false
            // minimap2 references are single files: existence is enough.
            if (db.type === 'minimap2') return fs.statSync(db.fullpath).isFile()
            // taxdump is a directory containing nodes.dmp.
            if (db.type === 'taxdump') return fs.existsSync(path.join(db.fullpath, 'nodes.dmp'))
            // Treat a non-zero `size` OR a present hash.k2d as "already downloaded".
            if (db.size && db.size !== 0) return true
            return fs.existsSync(path.join(db.fullpath, 'hash.k2d'))
        } catch (err){
            return false
        }
    }

    async downloadfile(target, confirm = false){
        const $this = this
        // get the index of the database in this.databases, if exits set download to true
        let index = this.databases.findIndex((d)=>{
            return d.key == target
        })
        if (index === -1){
            logger.error(`Database ${target} not found, cannot download`)
            return
        }
        // ---- Re-download guard ---------------------------------------------
        // If the DB is already present and the user hasn't explicitly confirmed,
        // warn in stdout and ask the frontend to confirm instead of clobbering it.
        if (!confirm && this.databaseIsPresent(this.databases[index])){
            logger.info(`WARNING: database '${target}' is already present at ${this.databases[index].fullpath}. Re-download skipped pending confirmation.`)
            broadcastToAllActiveConnections('databaseStatus', {
                status: this.databases[index],
                warning: `Database "${target}" is already downloaded. Re-download and overwrite it?`,
                needsConfirm: true
            })
            return
        }
        try{
            this.databases[index].downloading = true
            this.databases[index].error = null
            this.databases[index].progress = 0
            // Extra progress fields for the UI: phase ('downloading' then
            // 'extracting' for archives), bytes so far / total, and the start
            // time so the browser can show speed and time remaining.
            this.databases[index].phase = 'downloading'
            this.databases[index].downloaded = 0
            this.databases[index].total = 0
            this.databases[index].startedAt = Date.now()
            this.databases[index].lastResult = null

            broadcastToAllActiveConnections('databaseStatus', { status: this.databases[index] })
            await this.downloader.download(target, (p)=>{
                // Stream download progress out to the frontend (throttled so a
                // multi-GB download doesn't flood the socket).
                if (p.phase) $this.databases[index].phase = p.phase
                $this.databases[index].progress = p.percent
                $this.databases[index].downloaded = p.downloaded
                $this.databases[index].total = p.total
                if (p.phase === 'extracting') {
                    // phase changes are worth showing immediately
                    flushThrottled(`dbprogress-${target}`)
                    broadcastToAllActiveConnections('databaseStatus', { status: $this.databases[index] })
                } else {
                    broadcastThrottled('databaseStatus', { status: $this.databases[index] }, `dbprogress-${target}`, 300)
                }
            })
            // Ensure the final progress frame is delivered, then mark complete.
            flushThrottled(`dbprogress-${target}`)
            $this.databases[index].downloading = false
            $this.databases[index].phase = null
            $this.databases[index].lastResult = 'downloaded'
            $this.databases[index].progress = 100
            logger.info("done dwnld")
            await this.checkdatabase(this.databases[index].key)
            broadcastToAllActiveConnections('databaseStatus', { status: $this.databases[index] })
        } catch (err){
            flushThrottled(`dbprogress-${target}`)
            let message = err && err.message ? err.message : `${err}`
            if (err && err.cancelled) logger.info(`Download of ${target} cancelled by user`)
            else logger.error(message)
            $this.databases[index].downloading = false
            $this.databases[index].phase = null
            $this.databases[index].progress = null
            // A user cancel is not an error; show it as a neutral result.
            if (err && err.cancelled) {
                $this.databases[index].error = null
                $this.databases[index].lastResult = 'cancelled'
            } else {
                $this.databases[index].error = message
                $this.databases[index].lastResult = 'failed'
            }
            await this.checkdatabase(this.databases[index].key)
            broadcastToAllActiveConnections('databaseStatus', { status: this.databases[index] })
        }
    }
    getEntriesStatus(run, sample){
        // get the status of all entries and assign to a list. 
        let entries = []
        if (run && sample){
            let index = this.runs.findIndex((r)=>{
                return r.run == run
            })
            if (index != -1){
                let r = this.runs[index]
                let s = r.samples[sample]
                entries.push(s.getStatus(true))
            }
        } else {
            for (let [key, value] of Object.entries(this.runs)){
                entries.push(value.checkStatus())
            }
        }
            
        return entries
    }
    changeReportDir(report){
        process.env.reports = report ? report : path.join(this.savePath, "reports")
        
        this.reportdir = process.env.reports
        // broadcastToAllActiveConnections( "reportSavePath",  
        //     { data: process.env.reports }
        // )
    }
    async read_config(){
        let exists = await fs.existsSync(this.configuration)
        if (!exists){
            await this.setConfiguration()
        } else {
            let config = await fs.readFileSync(this.configuration)
            config = JSON.parse(config)
            this.savePath = config.savePath
            this.oxfordWatchPath = config.oxfordWatchPath
            return 
        }
    }
    
    async setConfiguration(){
        try{
            let exists = await fs.existsSync(this.savePath)
            if (!exists){
                await fs.mkdirSync(this.savePath, { recursive: true });

                const config = {
                    savePath: this.savePath,
                    oxfordWatchPath: this.oxfordWatchPath
                }

                await fs.writeFileSync(
                    this.configuration,
                    JSON.stringify(config, null, 4)
                )
            }
        } catch (err){
            logger.error(err)
        }
    }
    
    cleanup(){
        const $this = this
        try{
            for (let key  of Object.keys(this.samples)){
                logger.info(`${key}, cleaning up sample`)
                $this.samples[key].cleanup()
            }
        } catch (err){
            logger.error(`${err} error in config set ${type}`)
        }
        try{ 
            clearInterval(this.queueSizeInterval)
        } catch (err){
            logger.error(`${err} removing interval`) 
        } 
    } 
    // make a getter for run names as runNames
    get runNames(){
        return this.runs.map((r)=>{
            return r.run
        })
    }
    async getRunInformation(run){
        // get index where run.name == run
        let index = this.runs.findIndex((r)=>{
            return r.run == run
        })
        if (index == -1){
            return null
        }
        let r = this.runs[index]
        // ---------------------------------------------------------------
        // Run bootstrap.
        //
        // This used to be ONE enormous packet containing every sample's raw
        // full.report text. On a 24-barcode run that is tens of megabytes of
        // TSV in a single socket.io message, followed by 24 blocking TSV
        // parses on the browser's main thread. It is why opening a finished
        // run froze the tab for many seconds.
        //
        // Now the bootstrap carries only the light, structural half — the
        // samplesheet, each sample's queue list and rollup status. The taxon
        // tables are ingested into the server-side store here and then
        // streamed to each client as delta frames against its own cursor, at
        // whatever fidelity that client's viewport actually needs.
        // ---------------------------------------------------------------
        let samples = []
        try {
            if (r.samples && Object.keys(r.samples).length > 0){
                for (let [key, sample] of Object.entries(r.samples)){
                    // Seed the columnar store from whatever report text this
                    // sample already has in memory. No text leaves the server.
                    try {
                        if (sample.data) taxonStore.ingest(r.run, key, sample.data)
                    } catch (err){
                        logger.error(`${err} ingesting report for ${key}`)
                    }
                    samples.push({
                        samplename: key,
                        queue: sample.formatQueueInfo(),
                        samplesheet: sample.samplesheet,
                        status: sample.getStatus()
                    })
                }
            }
            const payload = {
                run: r.run,
                samples: samples,
                samplesheet: r.samplesheet,
                config: r.config,
                pairWatches: typeof r.pairWatchSummary === 'function' ? r.pairWatchSummary() : [],
                preprocess: typeof r.preprocessSummary === 'function' ? r.preprocessSummary() : []
            }
            // Only the connections actually viewing this run need the bootstrap.
            emitToRunViewers(r.run, 'runBootstrap', payload)
            // Mark every sample dirty so the first frames carry their taxa at the
            // fidelity each viewer asked for.
            for (const s of samples){
                protocol.markTaxa(r.run, s.samplename)
            }
        } catch (err){
            logger.error(`${err} error in sending run information`)
        }
    }
    async setSampleSingle(s, overwrite){
        try{
            if (this.samples[s.sample]){
                this.samples[s.sample].cancel()
                delete this.samples[s.sample]
            }
        } catch (err){
            logger.error(`${err}, error in setting sample`)
        }
        try{
            let sample = new Sample(s, storage.queue, this.w, this.reportWs)
            sample.gpu = this.gpu 
            sample.overwrite = overwrite
            sample.config = this.config
            sample.pause = false
            sample.bundleconfig = this.bundleconfig
            this.samples[sample.sample] = sample
            sample.setupSample()
        } catch (err){
            logger.error(`${err}`)
        }
    }
    
    async loadruns(config){
        // from within this.historyPath, load all of the json files with a try catch
        let runlocation = config.history
        if (!runlocation){
            runlocation = this.historyPath
        }
        try{            
            logger.info(`Loading runs from ${runlocation}`)
            let exists = await fs.existsSync(runlocation)
            logger.info(`Loaded (successfully) from ${runlocation}`)
            if (exists){
                // glob all files in "*json in runlocation"
                let files = await globFiles(`${runlocation}/*.json`, { cwd: runlocation, nodir: true })
                files.forEach(async (file)=>{
                    let run = fs.readFileSync(file)
                    try{
                        run = JSON.parse(run)
                        // add the runs to the array this.runs, get index if it exists and overwrite otherwise append to front
                        let index = this.runs.findIndex((r)=>{
                            return r.run == run.run
                        })   
                        if (index == -1){ 
                            if (run.run){
                                logger.info(`Have not seen run ${run.run}`)
                                
                                let r = new Run(run, storage.queue, this.w)
                                
                                r.filepath = file
                                // for keys in run.config overwrite r.config
                                if (run.config){
                                    Object.keys(run.config).forEach((key)=>{
                                        r.config[key] = run.config[key]
                                    })
                                }
                                this.runs.unshift(r)
                                // await r.defineSamples()
                            }
                        }  else { 
                            logger.info("Already seen run: %s", run.run)    
                        } 
                    } catch (err){
                        logger.error(err)
                    }
                }) 
            } 
            // send the runs information to the front end  
            logger.info("Sending runs_____________________________") 
            // this.runs.forEach((r)=>{
            //     console.log(r.run, Object.keys(r.samples), r.samplesheet)
            // }) 
            // broadcastToAllActiveConnections( "runs",  runnames )
        } catch (err){  
            logger.error("Error in loading the runs!")
            console.error(err)
            logger.error(err)
        }
    }
    
    async deleteEntry(run, sample){
        try{
            // set a configuration with run name, smaplesheet, and the bundle config information in it as a json
            let index = this.runs.findIndex((r)=>{
                return r.run == run
            })
            if (index != -1){
                let r = this.runs[index]
                await r.deleteSample(sample)
                // Drop the sample's columnar table so its taxa stop being
                // encoded into frames, and invalidate every viewer's delta
                // cursor for it (they must forget the rows they hold).
                try { taxonStore.drop(run, sample) } catch (e) { logger.error(`${e} dropping taxon table`) }
                protocol.resetRun(run)
            }
        }
        catch (err){
            logger.error("Error in deleting the run to a folder/file")
            logger.error(err)
        }
    }
    async deleteEntries(run, samples){
        try{
            let index = this.runs.findIndex((r)=>{
                return r.run == run
            })
            if (index != -1){
                let r = this.runs[index]
                await r.deleteSamples(samples)
                try {
                    for (const s of samples) taxonStore.drop(run, s)
                } catch (e) { logger.error(`${e} dropping taxon tables`) }
                protocol.resetRun(run)
            }
        }
        catch (err){
            logger.error("Error in batch-deleting samples from the run")
            logger.error(err)
        }
    }
    async deleteRun(run){
        try{
            let index = this.runs.findIndex((r)=>{
                return r.run == run
            })
            if (index != -1){
                let r = this.runs[index]
                // Cancel every in-flight/queued job and remove each sample's report
                // directory from disk. Previously deleteRun only deleted the saved
                // run JSON, leaving every sample's output folder (and any still-
                // running/queued kraken2 jobs) orphaned on the filesystem.
                try{
                    await r.deleteSamples(Object.keys(r.samples))
                } catch (err){
                    logger.error(`${err} error deleting samples for run ${run}`)
                }
                // Free the whole run: sample tables AND the shared taxon
                // dictionary. This is the only place the dictionary is ever
                // released, which is fine -- it is bounded by the size of the
                // classification database, not by the number of files.
                try { taxonStore.drop(run) } catch (e) { logger.error(`${e} dropping run taxon store`) }
                // Close any live paired-read directory watchers so they don't keep
                // firing (and re-adding samples) after the run is gone.
                try{
                    if (typeof r.stopPreprocess === 'function') await r.stopPreprocess(null, { forget: true })
                } catch (err){
                    logger.error(`${err} error stopping preprocessing for run ${run}`)
                }
                try{
                    if (typeof r.stopPairWatch === 'function') await r.stopPairWatch()
                } catch (err){
                    logger.error(`${err} error closing pair watchers for run ${run}`)
                }
                // Purge the run's scheduler lanes so it (and any leftover empty
                // lanes) drop off the queue board / all-runs summary immediately.
                try{
                    scheduler.clear(run)
                } catch (err){
                    logger.error(`${err} error clearing scheduler for run ${run}`)
                }
                // Belt-and-suspenders: remove the run's whole output directory too,
                // in case any files exist there outside of a tracked sample folder.
                try{
                    if (r.outrun) await rmDir(r.outrun)
                } catch (err){
                    logger.error(`${err} error deleting run output directory ${r.outrun}`)
                }
                this.runs.splice(index, 1)
                let outfile = r.filepath
                await rmFile(outfile)
                // if there are more runs, send the runs information to the front end
                if (this.runs.length > 0){   
                    let runnames = this.runs.map((r)=>{
                        return r.run
                    })
                    broadcastToAllActiveConnections( "runs",  runnames )
                } else {
                    broadcastToAllActiveConnections( "runs",  [] )
                }
            }
        } catch (err){
            logger.error("Error in deleting the run to a folder/file")
            logger.error(err)
        }
    }
    async addRun(configuration){
        try{
            // set a configuration with run name, smaplesheet, and the bundle config information in it as a json
            let config = {
                samplesheet: configuration.samplesheet,
                run: configuration.run,
                report: configuration.report,
                config: getKrakenConfigDefault(),             
                created:   new Date().toLocaleString('en', { timeZone: 'UTC' })
            }  
            let filepath = path.join(this.historyPath, `${configuration.run}.json`)
            let r = new Run(config, storage.queue, this.w)
            r.filepath = filepath
            let index = this.runs.findIndex((r)=>{
                return r.run == configuration.run
            })
            if (index == -1){
                logger.info("Adding run to list of runs...")
                this.runs.unshift(r)
            }  else {
                logger.info("Already seen run: %s", run)
            }
            r.saveRunInformation()
            
               
        } catch (err){ 
            logger.error("Error in setting run ")
            logger.error(err)
        }
    }
    async setRun(configuration){ 
        try{
            // set a configuration with run name, smaplesheet, and the bundle config information in it as a json
            let config = {
                samplesheet: configuration.samplesheet,
                run: configuration.run,
                bundleconfig: this.bundleconfig,
                created:   new Date().toLocaleString('en', { timeZone: 'UTC' })
            }
            this.logger.info(`Setting run ${config.run}`)
            this.runName = this.configuration.runName
            this.samplesheet = this.configuration.samplesheet
            this.configuration.bundleconfig  ? this.bundleconfig = this.configuration.bundleconfig : ''
        } catch (err){ 
            logger.error("Error in setting run ")
            logger.error(err)
        }
    }
    async setSamples(samples, overwrite){
        logger.info(`Env: ${process.env} ${path.cwd}-----${samples}`)
        const $this = this
        delete this.samples
        this.samples = {}
        if (samples.samplesheet){
            samples.samplesheet.forEach((s)=>{
                $this.setSampleSingle(s, samples.overwrite)
            })
        }
    }
    setConfig(config, runnameselected){
        const $this = this
        try{  
            // iterate through all runs, and set the configuration for each run
            for (let[key, run] of Object.entries(this.runs)){
                run.setConfig(config)
                if (runnameselected == run.run){
                    // update the run config attr in the runfile json
                    run.updateRun()
                }
            }
        } catch (err){
            logger.error(`${err}, error in setting gpu for commands`)
        }
        
    }
    setGpu(gpu){
        logger.info(`${gpu}, setting the gpu for barcoding purposes`)
        this.gpu = gpu ?  ' -x cuda:0' : ''
        process.env.GPU = this.gpu 
        if (this.samples){
            const $this = this
            try{    
                for (let[key, sample] of Object.entries(this.samples)){
                    sample.gpu = ( gpu ? '-x cuda:0' : '')
                    sample.queueList.forEach((job)=>{
                        if (job.job){
                            job.job.gpu = ( gpu ? '-x cuda:0' : '')
                            job.job.generateCommandString()
                        }
                    })
                }
            } catch (err){
                logger.error(`${err}, error in setting gpu for commands`)
            }
        }
    }
    async createSample(sample, overwrite){
        const $this = this

        if (overwrite){ 
            let outpath = path.join(path.dirname(sample.path_1), sample.sample)  
            let fullreport = path.join(outpath, 'full.report')
            let exists_returned = await fs.existsSync(fullreport)
            if (exists_returned){
                try{
                    await rmFile(fullreport)
                } catch(err){
                    logger.error(err)
                }
            }
        }
        if (sample.path_1 && sample.format == 'file'){
            // overwrite = true //CHANGE THIS LATER!
            let runClassify = await this.check_and_classify(sample.path_1, sample.path_2,  sample.sample, overwrite) 
            if (runClassify){
                $this.checkAndAddFileToQueue(sample, sample.path_2 ? `${sample.path_1} ${sample.path_2}` : `${sample.path_1}`, runClassify)
            } else {
                // logger.info(`skipping report making for ${sample.path_1} ${sample.path_2 ? sample.path_2 : '' }`)
            }
        } else if (sample.path_1 && sample.format == 'directory'){
            sample.files = []
            this.watchDirectory(sample, overwrite)
        }  
        
        return 
    }
    
    resetSeenfiles(){
        this.seenfiles = {
            bcs: [],
            fastq: []
        }
    }
    
    
    
    async  barcode(filepath, sample){
        const $this = this
        
        return new Promise((resolve, reject)=>{
            try{
                let barcoder = new Barcoder(sample, filepath)
                resolve(barcoder)
            } catch (err){ 
                logger.error(err)
                reject()
            }
        })
        
    } 
    async addSamples(output_path, pattern, run, fullrun){
        try{
            const $this = this
            logger.info(`${output_path}/ output path of files from barcoding ${pattern}`)
            let directories = await this.globFiles(`${output_path}/*`, { furtherfilter: [ ( pattern ? pattern : 'barcode[0-9]+' ) ], nodir: false })
            if (directories){
                let database = fullrun.database
                directories.forEach((directory)=>{
                    
                    let entry = {
                        sample: path.basename(directory),
                        platform: 'oxford',
                        database: database,
                        format: 'directory',
                        path_1: directory,
                        path_2: null, 
                        run: run ? run : 'N/A',
                        compressed: true,
                        kits:null
                    }
                    if ($this.seenfiles.fastqs.indexOf(directory) == -1){
                        $this.setupSample(entry, false)
                        $this.seenfiles.fastqs.push(directory)
                        broadcastToAllActiveConnections( "add", { data :  entry })
                    }
                    
                })
            }
        } catch (err){
            logger.error(`${err} error in reading barcode outputs`)
        }
    }
    cancel(index, sample, run){
        const $this = this   
        try{      
            // find the run if it exists, then iterate through everything, if index > -1 then just select a job otherwise cancel ALL sample jobs for that run
            let index_run = this.runs.findIndex((r)=>{
                return r.run == run
            })
            if (index_run != -1){
                let r = this.runs[index_run]
                if (index >= 0){
                    r.cancel(index, sample)
                } else {
                    r.cancelAll(sample)
                }
            } 
            
        } catch (Err){
            logger.error(`${Err} error in canceling job(s)`)
            throw Err
        }
    }
    createInterval(){
        const $this = this
        if (storage.queueSizeInterval){
            try{
                clearInterval(storage.queueSizeInterval)
            }catch (err){
                logger.error(`${err} could not destroy queue length interval, skipping`)
            }
        }
        this.queueSizeInterval = setInterval(()=>{
            if (storage.queueLengthInterval){
                // broadcastToAllActiveConnections( "queueLength",   { data: storage.queue.size + 1})
            } else {
            }
        },1000)
    }
    enableQueue(){
        const $this = this
        const queue = new PQueue({concurrency: 1});
 
        storage.queue = queue

        storage.queue.on("active", (f) => {
            try{
                // logger.info(`Active queue started, adding to queue ${queue.size}`)
                // storage.queueLengthInterval = true  
                // broadcastToAllActiveConnections( "queueLength", {data:  queue.size }); 
            } catch (err){
                logger.error(`${err} error in sending active status of add in queue`)
            } 
        });
        storage.queue.on("add", (f) => {
            try{
                // logger.info(`Added to queue ${queue.size} --- ${queue.pending}`)
                storage.queueLengthInterval = true
                // The round-robin scheduler now owns the authoritative count
                // (PQueue only ever holds the 1 released job at a time), so report
                // the scheduler's buffered total instead of the PQueue size.
                scheduler.emitLength();
            } catch (err){
                logger.error(`${err} error in sending add status of add in queue`)
            }
        });
        $this.createInterval() 
       
        storage.queue.on("empty", () => {
            logger.info("Ended queue");
            // broadcastToAllActiveConnections( "queueLength", {data:  queue.size });
            try {
                // Use the imported function to emit to all active connections
                // broadcastToAllActiveConnections( "anyRunning", { status: false });
            } catch (err) {
                logger.error(`${err} error in sending empty status of running in queue`);
            }
        });
        storage.queue.on("idle", () => {
            logger.info("Idle queue, all jobs completed")
            // storage.queueLengthInterval = false
            // Queue drained: flush any pending throttled count, then send the
            // authoritative final state so the UI doesn't sit on a stale number.
            // Queue drained: push the authoritative final counters straight into
            // every viewer's next frame so the badge can't sit on a stale number.
            scheduler.emitLength();
            protocol.flush();
            try{ 
            } catch (err){
                logger.error(`${err} error in sending idle status of running in queue`)
            }
        });
        
        storage.queue.on('completed', function ( result) {
            // logger.info(`task completed ${result}`)
            scheduler.emitLength();
        })
        storage.queue.on('error', function (err) {
            logger.error(`Queue task error ${err}`)
            scheduler.emitLength();
        })
       
     

    }
    resume(val){
        try{
            for (let[key, sample] of Object.entries(this.samples)){
                sample.paused = false
                this.samples[key].resetWatchers() 
            }
            storage.queue.start()
               
            broadcastToAllActiveConnections("paused",  {message: false })
        } catch (err){
            logger.error(`${err} error in resuming the job(s)`)
            broadcastToAllActiveConnections( "error",  {message: err})
        }
    }
    async rerun(index, sample, run, opts = {}){
        try{
            // check if run exist with run and if run.sample exists
            // if so, then rerun the job
            // if not, then send error message
            // if index is null and sample null, then rerun the entire run including all samples
            let index_run = this.runs.findIndex((r)=>{
                return r.run == run
            })
            if (index_run != -1){
                let r = this.runs[index_run]
                r.rerun(index, sample, opts)
            }
            
           
            
        } catch (err){
            logger.error(`${err} error in rerunning the job(s)`)
            broadcastToAllActiveConnections( "error", { message: err})
            
        }
    }
    pause(val){
        try{
            this.logger.info(`Pausing the queue for all running samples`)
            storage.queue.pause()
            broadcastToAllActiveConnections( "paused", { message: true })
        } catch (err){
            logger.error(`${err} error in pausing the job(s)`)
            broadcastToAllActiveConnections("error",  {message: err})
        }
    }
    async removeReport(){
        const $this = this
        return new Promise((resolve,reject)=>{
            try{
                // await 
                let promises = []
                const $this = this
                promises.push(rmFile(this.seenfile))
                promises.push(rmFile(this.reportfile))
                promises.push(rmFile(`${this.watchdir}/classifications/classifications.last.report`))
                Object.keys($this.seenfiles.fastqs).forEach((f)=>{
                    let filename = `${path.join(this.classificationsDir, 'reports', f)}.report`
                    promises.push(rmFile(filename))
                }) 
                this.resetSeenfiles() 
                Promise.allSettled(promises).then((f)=>{ 
                    $this.watchFastqs(true)
                    $this.watcher.close().then((f)=>{
                        $this.watchFastqs(true)
                    })
                    try { scheduler.clear() } catch (e) { logger.error(`${e} clearing scheduler`) }
                    storage.queue.clear()
                    resolve(f)
                }).catch((err)=>{
                    console.error(err)
                    reject(err)
                })

            } catch (err){
                logger.error(err)
                reject(err)
            }
        })
            
    }
    setParams(params){
        this.database = params.database
        this.reportfile = `${params.watchdir}/classifications/classifications.full.report`
        this.outfile = `${params.watchdir}/classifications/classifications.full.out`
        // this.reportfile = `${params.watchdir}/classifications/classifications.full.json`
        this.classificationsDir = `${params.watchdir}/classifications/`
        this.type = params.readtype
        this.match = params.match
        this.config = params.config
        // this.match = "_R?[1-2].fastq"
        this.compressed = params.compressed
        this.ext = params.ext
        this.watchdir = `${params.watchdir}`
        this.seenfile =  path.join(this.watchdir, "classifications", "files_seen.tsv")
        
        if (!fs.existsSync(path.join(this.watchdir, "classifications"))){
            logger.info("Making file at %s", `${this.watchdir}/classifications` )
            fs.mkdirSync(path.join(this.watchdir, "classifications"), { recursive: true });
            this.streamoutseen = fs.createWriteStream(this.seenfile, { 'flags': 'a'})
        } else {
            this.streamoutseen = fs.createWriteStream(this.seenfile, { 'flags': 'a'})
        }
        if (this.restart){ 
            this.resetSeenfiles() 
        }
    }
    getQueueStatus(){
        return {
            length: scheduler.totalPending() + scheduler.active,
            isPaused: storage.queue.isPaused,
            pending: scheduler.totalPending(),
            pendingLength: scheduler.totalPending(),
        }
    }
    // --- live queue-board controls (driven from the QueueBoard dialog) -------
    getQueueBoard(run){
        try{
            return scheduler.getBoard(run)
        } catch (err){
            logger.error(`${err} error building queue board`)
            return { run, laneOrder: [], lanes: [], upNext: [] }
        }
    }
    // Per-run outcome from every sample's job records (works across restarts,
    // unlike the scheduler's session-only counters) plus a cheap database check.
    runOutcomes(){
        const out = {}
        const now = Date.now()
        if (!this._dbCheck) this._dbCheck = new Map()
        const dbProblem = (sample) => {
            const clf = String(sample.classifier || 'kraken2').toLowerCase()
            const ref = clf === 'minimap2' ? (sample.minimapDatabase || sample.database) : sample.database
            if (!ref) return 'No database/reference set'
            const key = `${clf}|${ref}`
            const hit = this._dbCheck.get(key)
            if (hit && now - hit.at < 15000) return hit.msg
            let msg = null
            try {
                if (clf === 'minimap2'){
                    if (!fs.existsSync(ref)) msg = `Reference not found: ${path.basename(ref)}`
                } else {
                    const dir = resolveKrakenDbDirSync(ref)
                    const missing = ['hash.k2d', 'opts.k2d', 'taxo.k2d'].filter((f) => !fs.existsSync(path.join(dir, f)))
                    if (!fs.existsSync(ref)) msg = `Database not found: ${path.basename(ref)}`
                    else if (missing.length) msg = `Database incomplete (${missing.join(', ')} missing): ${path.basename(ref)}`
                }
            } catch (e) { msg = null }
            this._dbCheck.set(key, { at: now, msg })
            return msg
        }
        const kindOf = (err) => {
            const e = String(err || '')
            if (/taxo\.k2d|hash\.k2d|opts\.k2d|does not contain necessary file|database/i.test(e)) return 'Database incomplete or not found'
            if (/Perseus scored none|not NCBI taxids/i.test(e)) return 'Database taxids are not NCBI (Perseus)'
            if (/ENOENT|No such file/i.test(e)) return 'Input/output file missing'
            if (/Canceled job/i.test(e)) return null
            return null
        }
        for (const r of this.runs || []){
            if (!r || !r.run) continue
            const o = { samples: 0, files: 0, done: 0, failed: 0, cancelled: 0, failedSamples: 0,
                issues: [], tassErrors: 0, lastError: null }
            for (const name of Object.keys(r.samples || {})){
                const s = r.samples[name]
                if (!s) continue
                o.samples += 1
                let sFailed = 0
                for (const job of (s.queueRecords || [])){
                    if (!job) continue
                    const st = job.status || {}
                    o.files += 1
                    if (st.running || st.waiting) continue
                    if (st.cancelled || st.success === -1) o.cancelled += 1
                    else if (st.success === true) o.done += 1
                    else if (st.success === false || (st.error && st.success !== null)){
                        o.failed += 1; sFailed += 1
                        const k = kindOf(st.error)
                        if (k && !o.issues.includes(k)) o.issues.push(k)
                        if (!o.lastError && st.error) o.lastError = `${name}: ${String(st.error).trim().split(/\r?\n/).pop().slice(0, 160)}`
                    }
                }
                if (sFailed) o.failedSamples += 1
                const db = dbProblem(s)
                if (db){ const m = `${s.label || name}: ${db}`; if (o.issues.length < 6) o.issues.push(m); o.dbIssues = (o.dbIssues || 0) + 1 }
                try {
                    const t = s.tassScorer
                    if (t && t.enabled() && (t.state === 'error' || t.state === 'unavailable')) o.tassErrors += 1
                } catch (e) { /* ignore */ }
            }
            out[r.run] = o
        }
        return out
    }
    // Lightweight, ALL-runs summary (counts + rotation order only, no per-job
    // status payloads) so the queue board can show what's queued across every
    // run, not just whichever one is currently selected.
    getQueueBoardAll(){
        try{
            return scheduler.getBoardAll()
        } catch (err){
            logger.error(`${err} error building all-runs queue board`)
            return { runs: [], total: 0, active: 0 }
        }
    }
    setLaneOrder(run, samples){
        try{
            scheduler.setLaneOrder(run, samples)
        } catch (err){
            logger.error(`${err} error setting lane order`)
        }
    }
    prioritizeJob(run, sample, index){
        try{
            scheduler.prioritizeJob(run, sample, index)
        } catch (err){
            logger.error(`${err} error prioritizing job`)
        }
    }
 
    getFile(dir){
        var  ls = spawn('bash', ['-c', ` bash ${path.join(__dirname,'make_new.sh' ) } ${dir} ${output}` ]);

        ls.stdout.on('data', (data) => {
            logger.info(`stdout: ${data}`);
        });
    
        ls.stderr.on('data', (data) => {
            logger.error(`stderr: ${data}`);
        });
        ls.on('close', (code) => {
            logger.info(`child process exited with code ${code}`);
        }); 
    }
    
    copyFile(filepath, outputpath){
        fs.copyFile(filepath, outputpath, (err, data)=>{
            if (err){
                logger.error(err)
            } else {
                logger.info("Copied")
            }
        })
    }
    async globFiles(pattern, options){
        const $this = this
        if (!options){
            options = { ignore: [] }
        }
        let globoptions = options
        if (options.cwd){
            globoptions.cwd = options.cwd
        }
        return new Promise((resolve, reject)=>{
            glob(pattern ,globoptions, (err, files)=>{
                if (err){
                    logger.error(err)
                    reject(err)
                } else {
                    if (options.furtherfilter){
                        let re = new RegExp(options.furtherfilter, "g")
                        let files_true  = files.filter((file)=>{
                            let returnable = file.match(re)
                            return returnable
                        })
                        files = files_true
                    }
                    resolve(files)
                }
            })
        })
    }
    parseNames(files, options){
        if (!options){
            options = {}
        }
        const $this = this
        let basefiles = files.filter((file)=>{
            if (options.filter){
                return options.filter.some((f)=>{
                    let re = new RegExp(f, "g")
                    let matches = re.test(file)
                    return matches
                })
                

            } else {
                return true
            }
        })
        .map((file)=>{
            let returnable = path.basename(file)
            let removal = options.remove
            if (options.removematch){
                returnable = $this.removeMatch(returnable)
            }
            if(removal && Array.isArray(removal)){
                removal.forEach((rem)=>{
                    returnable = returnable.replaceAll(rem, "")
                })
            }
            if (options.sampleparse){
                let seen  = returnable.match(options.sampleparse)
                if (seen && Array.isArray(seen)){
                    returnable = seen[1]
                } 
            }
            
            return {
                path: file,
                sample: returnable,
                name: path.basename(file),
                dir: path.dirname(file),
            }
        })
        return basefiles
    }
    
    extractTaxid(taxid){
        const $this = this
        return new Promise((resolve,reject)=>{
            try{
                if ($this.streamout){
                    
                    $this.streamout.end()
                    $this.streamout.destroy()
                    delete $this.streamout
                    $this.streamout = null
                }
                
                let outparser = parse({columns:  [
                    'classified',
                    'ID',
                    'taxid',
                    'length',
                    'LCA mapping'
                ], delimiter:"\t"}, function (err, records) {
                    return records
                }); 
                
                $this.streamout = fs.createReadStream($this.outfile).pipe(outparser);
                let reads = []
                taxid = taxid.toString() 
                $this.streamout.on("data",(data)=>{    
                    let split = data['LCA mapping'].split(" ")
                    let filtered = split.filter((f)=>{
                        if (f.includes(`${taxid}:`)){
                            return true
                        } else {
                            return false
                        }
                    })
                    if (filtered.length >=1){
                        reads.push(data)
                    }
                    
                }) 
                $this.streamout.on("error", (err)=>{
                    logger.error(err)
                    reject(err) 
                }) 
                $this.streamout.on("close", (end)=>{
                    $this.streamout.end()
                    resolve(reads)
                })
                $this.streamout.on("end", (end)=>{
                    $this.streamout.destroy()
                    resolve(reads)
                })
    
                
            } catch (Err){
                logger.error(Err)
                reject(Err)
            }
        })
        
        
    }
    appendMatch(name){
        let returnable = name
        let match = this.match.replaceAll("\.\*", "")
        returnable = `${returnable}.${match}`
        return returnable
    }
    removeMatch(name){
        let returnable = name
        let match = this.match.replaceAll("\.\*", "")
        let re = new RegExp(match, "g")
        returnable = returnable.replaceAll(re, "")
        return returnable
    }
    async updateRun(info, run, sample){
        try{
            let index = this.runs.findIndex((r)=>{
                return r.run == run
            })
            if (index != -1){
                let r = this.runs[index]
                await r.updateSample(info, run, sample)
                // this.getRunInformation(run)
                // broadcastToAllActiveConnections( "runInformation",  returninfo);
            }
        } catch (err){
            logger.error(`${err} failure to update run`)
        }
    }
    // Stop watching a paired-read directory for new pairs, by run + group (the
    // name shown on the queue/sample group header) or by explicit directory.
    async stopPairWatch(run, { group, dir } = {}){
        try{
            const r = this.runs.find((x) => x.run === run)
            if (!r) return
            if (dir) await r.stopPairWatch(dir)
            else await r.stopPairWatchByGroup(group)
        } catch (err){
            logger.error(`${err} failure to stop pair watch for run ${run}`)
        }
    }
    async flush(){
        logger.info("flushing queue, canceling job(s)")
        const $this = this
        try{
            // Iterate through all runs and cancel all jobs. cancelAll() is async
            // (it awaits each sample's cancel), so these MUST be awaited together
            // before we clear the scheduler/PQueue below -- otherwise clear() can
            // race ahead of the per-job cancellation work and jobs that were still
            // mid-cancel never get their "cancelled" status set or broadcast.
            const cancellations = []
            for (let [key, value] of Object.entries(this.runs)){
                try{
                    cancellations.push(Promise.resolve(value.cancelAll()))
                } catch (err){
                    logger.error(`${err} error in canceling run ${key}`)
                }
            }
            await Promise.all(cancellations)

            try { scheduler.clear() } catch (e) { logger.error(`${e} clearing scheduler`) }
            await storage.queue.clear()

            // Force out any buffered per-job/per-sample updates immediately instead
            // of waiting on the next 400ms runUpdate tick, and reset the queue-length
            // badge for every connected client right away -- this is what makes
            // "Stop All Jobs" feel instant instead of appearing to do nothing.
            // Force out any buffered per-job/per-sample updates immediately rather
            // than waiting on the next frame tick -- this is what makes "Stop All
            // Jobs" feel instant instead of appearing to do nothing.
            try { flushThrottled() } catch (e) { logger.error(`${e} flushing throttled updates`) }
            for (const conn of protocol.connections.values()) {
                if (conn.run) conn.pendingQueue = { total: 0, active: 0 }
            }
            try { protocol.flush() } catch (e) { logger.error(`${e} flushing protocol frames`) }

        } catch (err){
            logger.error(`Error in stopping job(s) ${err}`)
        }
    }
    
    defineSample(filepath){ 
        let re = new RegExp(this.match.replaceAll(".\*", ""), "gi")
        if (this.type == 'paired'){
            let samplename = path.basename(filepath.replace(re, ""))
            return samplename
        } else {
            return path.basename(filepath) 
        }
    }
    
    
    mergeSamples(files){
        const $this=this
        
        let merged = {}
        files.forEach((file)=>{
            let sam = file.sample
            if (!merged[sam]){
                merged[sam] = []
            }
            merged[sam].push(file.path)
        })
        if ($this.type == 'paired'){
            for (let [key, value] of Object.entries(merged)){
                merged[key] = value.join(" ") 
            } 
        }
        return merged
    }
    definedSamplePairs(files){
        let pairs = []
        let re = new RegExp(this.match.replaceAll(".\*", ""), "gi")
        files.forEach((file)=>{
            let samplename = path.basename(filepath.replace(re, ""))
        })
    }
    
    writeSeen(filepath, samplename){
        let seenfile = path.join(this.watchdir, "classifications", "files_seen.tsv")
        if (this.type == 'paired'){
            filepath = filepath.split(" ")
            this.streamoutseen.write(`${samplename}\t${filepath[0]}\t${filepath[1]}\n`)
        } else {
            this.streamoutseen.write(`${samplename}\t${filepath}\n`)
        } 
        
    }
    async classify(database, filepath, report, paired, compressed, samplename){
        const $this=this
        return new Promise((resolve, reject)=>{
            let outputdir = path.dirname(report)
            
    
            logger.info(`report for: ${filepath},  database: ${database}, output to: ${outputdir}` )
            let command = `bash ${__dirname}/src/bundle.sh  -i "${filepath}" -o "${outputdir}"  -d "${database}"  `
            if (paired){ 
                command=`${command} -t paired `
            }
            
            let additionals = ""
            for(let [key, value] of Object.entries(this.config))
            {
                
                if (value && value == true && typeof value == 'boolean'){
                    additionals = `${additionals} --${key}` 
                } else if (value && value !== true){
                    if (Array.isArray(value)){
                        if (value.length >0){
                            additionals = `${additionals} --${key} ${value.join(",")}`
                        }
                    } else {
                        additionals = `${additionals} --${key} ${value}`
                    }
                } 
            }
            if (this.runBundle){
                for(let [key, value] of Object.entries(this.bundleconfig))
                {
                    
                    if (value && value.arg && Array.isArray(value.value)){
                        if (value.value && value.value.length >0){
                             
                            command = `${command} -${value.arg} ${value.value.join(",")}`
                        }
                    } else if (value && value.arg && value.value) {
                            command = `${command} -${value.arg} ${value.value}`    
                    }
                }

            }
            if (compressed == 'TRUE' && !additionals.match(/--gzip-compressed/g)){
                additionals = `${additionals} --gzip-compressed `
            } 
            
            if (additionals !== ''){
                command = `${command} -a "${additionals}"`
            }
            logger.info(`${command} `);
            let classify = spawn('bash', ['-c', command]);
            classify.stdout.on('data', (data) => {
                logger.info(`${data} `);
            }); 
        
            classify.stderr.on('data', (data) => {
                logger.error(`${data}`);
            });
            classify.on('exit', (data) => {
                logger.info(`finished classification for: ${filepath}`);
                broadcastToAllActiveConnections("current", {current : samplename, running: false })
                let reportpath = path.join(outputdir, `full.report`)
                $this.sendFullReportSample(reportpath, samplename)
                resolve()
            });
        })
    } 
    
    
    
    
}