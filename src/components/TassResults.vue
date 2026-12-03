<!--
  TassResults — TASS (TaxTriage confidence) scores for ONE minimap2 sample.

  The sample status frame only carries the scorer state + a few top hits; the
  full table is requested on demand (`getTass` → `tassResult`) when this panel
  opens and again whenever the server reports a newer result. Rows are the
  top-level groups match_paths.py reports (genus by default), expandable to
  species and strains. Scores are 0–100; the cut-off comes from TaxTriage's
  per-sample-type thresholds when available.
-->
<template>
  <v-card class="tass">
    <div class="tass-head">
      <v-icon color="white" class="mr-2">mdi-shield-check-outline</v-icon>
      <div class="tass-titles">
        <div class="tass-kicker">TASS confidence · TaxTriage</div>
        <div class="tass-title" :title="sample">{{ label || sample }}</div>
      </div>
      <v-spacer></v-spacer>
      <span class="tass-state" :class="'tass-state--' + state">
        <v-progress-circular v-if="state === 'running' || state === 'queued' || state === 'waiting'" indeterminate size="10" width="2" class="mr-1"></v-progress-circular>
        <v-icon v-else x-small class="mr-1">{{ stateIcon }}</v-icon>{{ stateText }}
      </span>
      <v-btn icon dark small class="ml-2" @click="$emit('close')"><v-icon>mdi-close</v-icon></v-btn>
    </div>

    <v-card-text class="tass-body">
      <div v-if="status.step && state !== 'done'" class="tass-step">{{ status.step }}</div>
      <div v-if="status.error" class="tass-error">
        <v-icon small color="red darken-1" class="mr-1">mdi-alert-circle-outline</v-icon>
        <span>{{ status.error }}</span>
        <v-btn v-if="state === 'unavailable'" x-small text color="primary" class="ml-2" @click="$emit('open-tools')">Set up TaxTriage…</v-btn>
      </div>
      <div v-for="(w, i) in (result && result.warnings) || []" :key="'w' + i" class="tass-warn">
        <v-icon x-small color="orange darken-2" class="mr-1">mdi-information-outline</v-icon>{{ w }}
      </div>

      <div v-if="!result" class="tass-empty">
        <v-icon color="#7d97ad" class="mr-2">mdi-timer-sand</v-icon>
        <span v-if="!status.enabled">TASS scoring is off for this sample. Turn it on in the sample's settings (minimap2 classifier only).</span>
        <span v-else>No scores yet — they appear after the first classified files have been scored.</span>
      </div>

      <template v-else>
        <div class="tass-meta">
          <div><span>Updated</span><b>{{ ago(result.updatedAt) }}</b></div>
          <div><span>Reads scored</span><b>{{ fmtCount(result.alignedReads) }}</b> <i>of {{ fmtCount(result.totalReads) }}</i></div>
          <div><span>BAMs</span><b>{{ result.bams }}</b></div>
          <div><span>Cut-off</span><b>{{ result.threshold != null ? result.threshold : '—' }}</b> <i v-if="result.threshold != null">{{ result.passing }} pass</i></div>
          <div><span>Sample type</span><b>{{ result.sampleType || '—' }}</b> <i>{{ result.platform }}</i></div>
          <div><span>TaxTriage</span><b :title="result.taxtriage && result.taxtriage.dir">{{ (result.taxtriage && result.taxtriage.commit) || (result.taxtriage && result.taxtriage.source) || '—' }}</b></div>
        </div>

        <div class="tass-tools">
          <v-text-field v-model="filter" dense outlined hide-details clearable prepend-inner-icon="mdi-magnify"
            placeholder="Filter organisms" class="tass-filter"></v-text-field>
          <v-checkbox v-if="result.threshold != null" v-model="onlyPassing" dense hide-details class="ml-3 mt-0 tass-only" :label="`≥ ${result.threshold} only`"></v-checkbox>
          <v-spacer></v-spacer>
          <v-btn small text @click="exportCsv" :disabled="!rows.length"><v-icon small left>mdi-download</v-icon>CSV</v-btn>
        </div>

        <table class="tass-table">
          <thead>
            <tr>
              <th style="width: 30%">Organism</th>
              <th style="width: 22%">TASS</th>
              <th class="num" style="width: 9%">Reads</th>
              <th class="num" style="width: 8%" title="Breadth of coverage">Cov.</th>
              <th class="num" style="width: 8%" title="Mean depth">Depth</th>
              <th class="num" style="width: 7%" title="Mean MAPQ">MAPQ</th>
              <th style="width: 16%">Class</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="o in rows">
              <tr :key="'o' + o.key" class="tass-top" :class="{ 'tass-fail': o.passes === false }" @click="toggle(o.key)">
                <td class="tass-org">
                  <v-icon x-small class="mr-1">{{ open[o.key] ? 'mdi-chevron-down' : 'mdi-chevron-right' }}</v-icon>
                  <span class="tass-name" :title="o.name">{{ o.name }}</span>
                  <v-icon v-if="o.highCons" x-small color="red darken-2" class="ml-1" title="High-consequence pathogen">mdi-biohazard</v-icon>
                  <span class="tass-n" v-if="o.members && o.members.length > 1">{{ o.members.length }}</span>
                </td>
                <td><div class="tass-bar"><span :style="barStyle(o)"></span><b>{{ fmtScore(o.tass) }}</b></div></td>
                <td class="num">{{ fmtCount(o.reads) }}</td>
                <td class="num">{{ fmtCov(o.coverage) }}</td>
                <td class="num">{{ o.depth != null ? o.depth : '—' }}</td>
                <td class="num">{{ o.mapq != null ? o.mapq : '—' }}</td>
                <td><span class="tass-cat" :class="'tass-cat--' + catKey(o.category)">{{ o.category || '—' }}</span></td>
              </tr>
              <template v-if="open[o.key]">
                <template v-for="m in o.members">
                  <tr :key="'m' + o.key + m.key" class="tass-member" :class="{ 'tass-fail': result.threshold != null && (m.tass || 0) < result.threshold }">
                    <td class="tass-org tass-indent1">
                      <span class="tass-name" :title="m.name"><i>{{ m.name }}</i></span>
                      <v-icon v-if="m.highCons" x-small color="red darken-2" class="ml-1">mdi-biohazard</v-icon>
                    </td>
                    <td><div class="tass-bar tass-bar--sm"><span :style="barStyle(m)"></span><b>{{ fmtScore(m.tass) }}</b></div></td>
                    <td class="num">{{ fmtCount(m.reads) }}</td>
                    <td class="num">{{ fmtCov(m.coverage) }}</td>
                    <td class="num">{{ m.depth != null ? m.depth : '—' }}</td>
                    <td class="num">{{ m.mapq != null ? m.mapq : '—' }}</td>
                    <td><span class="tass-cat" :class="'tass-cat--' + catKey(m.category)">{{ m.category || '—' }}</span></td>
                  </tr>
                  <tr v-for="s in (m.strains || [])" :key="'s' + o.key + m.key + s.key" class="tass-strain">
                    <td class="tass-org tass-indent2"><span class="tass-name" :title="s.name">{{ s.name }}</span></td>
                    <td><div class="tass-bar tass-bar--sm"><span :style="barStyle(s)"></span><b>{{ fmtScore(s.tass) }}</b></div></td>
                    <td class="num">{{ fmtCount(s.reads) }}</td>
                    <td class="num">{{ fmtCov(s.coverage) }}</td>
                    <td class="num">{{ s.depth != null ? s.depth : '—' }}</td>
                    <td class="num">{{ s.mapq != null ? s.mapq : '—' }}</td>
                    <td></td>
                  </tr>
                </template>
                <tr :key="'d' + o.key" class="tass-detail">
                  <td colspan="7">
                    <span>Gini {{ fmtNum(o.gini) }}</span><span>Breadth score {{ fmtNum(o.breadth) }}</span>
                    <span>MinHash {{ fmtNum(o.minhash) }}</span><span>RPM {{ fmtCount(o.rpm) }}</span>
                    <span v-if="o.taxonomy">{{ lineage(o.taxonomy) }}</span>
                  </td>
                </tr>
              </template>
            </template>
            <tr v-if="!rows.length"><td colspan="7" class="tass-none">{{ result.organisms.length ? 'Nothing matches the filter.' : 'No organism passed the minimum read count yet.' }}</td></tr>
          </tbody>
        </table>
        <div class="tass-foot">
          Scores from TaxTriage <code>match_paths.py</code> over all of this sample's minimap2 alignments
          (reads: {{ result.settings && result.settings.minReads }}+ per organism, MAPQ ≥ {{ result.settings && result.settings.minmapq }},
          grouped by {{ result.settings && result.settings.rank }}).
          <span v-if="!result.fastaUsed">No reference FASTA was available, so the MinHash term is off.</span>
          Full output: <code>tass/{{ sample }}.paths.json</code> in the sample's report folder.
        </div>
      </template>

      <div v-if="showLog" class="tass-logwrap">
        <pre class="tass-log">{{ logLines.length ? logLines.join('\n') : 'No log for the current server session yet.' }}</pre>
      </div>
    </v-card-text>

    <v-divider></v-divider>
    <v-card-actions class="px-4">
      <v-btn small text color="primary" v-if="online && status.enabled" :disabled="state === 'running' || state === 'queued'" @click="rescore">
        <v-icon small left>mdi-refresh</v-icon>Re-score now
      </v-btn>
      <v-btn small text v-if="online && (state === 'running' || state === 'queued' || state === 'waiting')" @click="send('cancelTass')">
        <v-icon small left>mdi-cancel</v-icon>Cancel
      </v-btn>
      <v-btn small text v-if="online" @click="toggleLog"><v-icon small left>mdi-text-box-outline</v-icon>{{ showLog ? 'Hide log' : 'Log' }}</v-btn>
      <v-spacer></v-spacer>
      <v-btn small depressed @click="$emit('close')">Close</v-btn>
    </v-card-actions>
  </v-card>
</template>

<script>
import { formatCount } from '@/utils/format'

export default {
  name: 'TassResults',
  props: {
    sample: { type: String, required: true },
    label: { type: String, default: '' },
    run: { type: String, default: '' },
    socket: { type: [Object, Function], default: null },
    // live scorer state from the sample status frame (status.tass)
    live: { type: Object, default: null },
    online: { type: Boolean, default: true },
    // pre-fill the organism filter (e.g. opened from a heatmap badge)
    initialFilter: { type: String, default: '' }
  },
  data() {
    return { result: null, fetched: null, filter: this.initialFilter || '', onlyPassing: false, open: {}, showLog: false, logLines: [], now: Date.now() }
  },
  computed: {
    status() { return this.live || this.fetched || {} },
    state() { return this.status.state || (this.result ? 'done' : 'idle') },
    stateText() {
      if (this.state === 'waiting' && this.status.nextAt) return `Next pass in ${Math.max(0, Math.round((this.status.nextAt - this.now) / 1000))}s`
      return ({ idle: 'Idle', waiting: 'Waiting for more reads', queued: 'Queued', running: 'Scoring…', done: 'Up to date', error: 'Failed', unavailable: 'Not set up' })[this.state] || this.state
    },
    stateIcon() {
      return ({ idle: 'mdi-pause-circle-outline', done: 'mdi-check-circle', error: 'mdi-alert-circle', unavailable: 'mdi-wrench-outline' })[this.state] || 'mdi-progress-clock'
    },
    rows() {
      if (!this.result) return []
      const f = (this.filter || '').trim().toLowerCase()
      return (this.result.organisms || []).filter((o) => {
        if (this.onlyPassing && o.passes === false) return false
        if (!f) return true
        if ((o.name || '').toLowerCase().includes(f)) return true
        return (o.members || []).some((m) => (m.name || '').toLowerCase().includes(f) || (m.strains || []).some((s) => (s.name || '').toLowerCase().includes(f)))
      })
    }
  },
  watch: {
    // a newer result exists on the server: fetch it
    'live.updatedAt'(v, old) { if (v && v !== old) this.fetch() },
    socket() { this.bind(); this.fetch() }
  },
  mounted() {
    this.bind()
    this.fetch()
    this._clock = setInterval(() => { this.now = Date.now() }, 1000)
  },
  beforeDestroy() {
    if (this._clock) clearInterval(this._clock)
    this.unbind()
  },
  methods: {
    fmtCount: formatCount,
    hasSocket() { return this.socket && typeof this.socket.emit === 'function' && typeof this.socket.on === 'function' },
    bind() {
      if (!this.hasSocket() || this._bound === this.socket) return
      this.unbind()
      this._onResult = (e) => {
        if (!e || e.sample !== this.sample) return
        if (e.status) this.fetched = e.status
        if (e.result) {
          const first = !this.result
          this.result = e.result
          // opened for one organism: expand its group right away
          if (first && this.initialFilter) {
            const f = this.initialFilter.toLowerCase()
            ;(e.result.organisms || []).forEach((o) => {
              if ((o.name || '').toLowerCase().includes(f) || (o.members || []).some((m) => (m.name || '').toLowerCase().includes(f))) this.$set(this.open, o.key, true)
            })
          }
        }
      }
      this._onLog = (e) => { if (e && e.sample === this.sample) this.logLines = e.lines || [] }
      this.socket.on('tassResult', this._onResult)
      this.socket.on('tassLog', this._onLog)
      this._bound = this.socket
    },
    unbind() {
      if (this._bound && typeof this._bound.off === 'function') {
        this._bound.off('tassResult', this._onResult)
        this._bound.off('tassLog', this._onLog)
      }
      this._bound = null
    },
    send(type, extra = {}) {
      if (!this.hasSocket()) return
      this.socket.emit(type, { run: this.run, sample: this.sample, ...extra })
    },
    fetch() { this.send('getTass') },
    rescore() { this.send('runTass') },
    toggleLog() {
      this.showLog = !this.showLog
      if (this.showLog) this.send('getTassLog')
    },
    toggle(k) { this.$set(this.open, k, !this.open[k]) },
    fmtScore(v) { return v == null ? '—' : Number(v).toFixed(1) },
    fmtCov(v) { return v == null ? '—' : `${(100 * v).toFixed(v >= 0.1 ? 0 : 1)}%` },
    fmtNum(v) { return v == null ? '—' : Number(v).toFixed(2) },
    catKey(c) { return String(c || 'none').toLowerCase().replace(/[^a-z]/g, '') },
    barStyle(o) {
      const v = Math.max(0, Math.min(100, Number(o.tass) || 0))
      const th = this.result && this.result.threshold
      const color = th == null ? '#1e6b97' : (v >= th ? '#15803d' : (v >= th * 0.5 ? '#d97706' : '#9aa9b8'))
      return { width: `${v}%`, background: color }
    },
    lineage(t) {
      return ['domain', 'phylum', 'class', 'order', 'family', 'genus'].map((k) => t[k]).filter(Boolean).join(' › ')
    },
    ago(ts) {
      if (!ts) return '—'
      const s = Math.round((this.now - ts) / 1000)
      if (s < 60) return `${s}s ago`
      if (s < 3600) return `${Math.round(s / 60)}m ago`
      return new Date(ts).toLocaleString()
    },
    exportCsv() {
      const head = ['level', 'group', 'name', 'key', 'tass', 'passes', 'reads', 'coverage', 'mean_depth', 'mean_mapq', 'rpm', 'gini', 'minhash', 'category', 'high_consequence']
      const lines = [head.join(',')]
      const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))
      const th = this.result.threshold
      const add = (level, group, o) => lines.push([level, group, o.name, o.key, o.tass, th == null ? '' : (o.tass || 0) >= th, o.reads, o.coverage, o.depth, o.mapq, o.rpm, o.gini, o.minhash, o.category, o.highCons].map(esc).join(','))
      for (const o of this.rows) {
        add('group', o.name, o)
        for (const m of o.members || []) {
          add('species', o.name, m)
          for (const s of m.strains || []) add('strain', o.name, s)
        }
      }
      const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `${this.sample}.tass.csv`
      document.body.appendChild(a)
      a.click()
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove() }, 0)
    }
  }
}
</script>

<style scoped>
.tass { overflow: hidden; text-align: left; }
.tass-head { display: flex; align-items: center; padding: 12px 14px; background: linear-gradient(120deg, #14532d, #1e6b57); color: #fff; }
.tass-titles { min-width: 0; }
.tass-kicker { font-size: 10px; letter-spacing: .08em; text-transform: uppercase; opacity: .8; }
.tass-title { font-size: 17px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 520px; }
.tass-state { display: inline-flex; align-items: center; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 10px; background: rgba(255,255,255,.16); color: #fff; }
.tass-state--error { background: #fde8e8; color: #b91c1c; }
.tass-state--unavailable { background: #fef3c7; color: #92400e; }
.tass-state--done { background: #dcfce7; color: #15803d; }
.tass-body { padding: 12px 16px !important; }
.tass-step { font-size: 12px; color: #1e6b97; margin-bottom: 6px; }
.tass-error { display: flex; align-items: flex-start; font-size: 12px; color: #b91c1c; background: #fef2f2; border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; word-break: break-word; }
.tass-warn { font-size: 11.5px; color: #92400e; margin-bottom: 4px; }
.tass-empty { display: flex; align-items: center; font-size: 13px; color: #4b6275; background: #f4f8fb; border-radius: 8px; padding: 10px 12px; }
.tass-meta { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin-bottom: 10px; }
.tass-meta > div { border: 1px solid #e1e8ef; border-radius: 8px; padding: 5px 8px; background: #fbfdff; font-size: 12px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tass-meta span { display: block; font-size: 10px; text-transform: uppercase; letter-spacing: .05em; color: #6b7f92; }
.tass-meta b { color: #1d2b3a; }
.tass-meta i { color: #6b7f92; font-style: normal; font-size: 11px; }
.tass-tools { display: flex; align-items: center; margin-bottom: 6px; }
.tass-filter { max-width: 260px; }
.tass-table { width: 100%; border-collapse: collapse; font-size: 12.5px; table-layout: fixed; }
.tass-table th { font-size: 10.5px; text-transform: uppercase; letter-spacing: .04em; color: #6b7f92; text-align: left; padding: 4px 6px; border-bottom: 1px solid #dbe4ec; }
.tass-table td { padding: 4px 6px; border-bottom: 1px solid #eef2f6; vertical-align: middle; }
.tass-table .num { text-align: right; font-variant-numeric: tabular-nums; }
.tass-top { cursor: pointer; }
.tass-top:hover { background: #f6fafc; }
.tass-fail td { color: #6b7f92; }
.tass-org { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tass-name { font-weight: 600; color: #1d2b3a; }
.tass-fail .tass-name { color: #5b6f82; font-weight: 500; }
.tass-member .tass-name { font-weight: 500; }
.tass-strain .tass-name { font-weight: 400; font-size: 11.5px; color: #3b4f61; }
.tass-indent1 { padding-left: 26px !important; }
.tass-indent2 { padding-left: 44px !important; }
.tass-n { font-size: 10px; color: #4b6275; background: #eef3f8; border-radius: 8px; padding: 0 5px; margin-left: 6px; }
.tass-bar { position: relative; display: flex; align-items: center; height: 16px; background: #eef3f8; border-radius: 4px; overflow: hidden; }
.tass-bar--sm { height: 13px; }
.tass-bar span { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 4px; opacity: .85; }
.tass-bar b { position: relative; z-index: 1; font-size: 11px; padding-left: 6px; color: #0f1c2a; font-variant-numeric: tabular-nums; line-height: 1; text-shadow: 0 0 2px rgba(255,255,255,.9); }
.tass-bar--sm b { font-size: 10.5px; }
.tass-cat { display: inline-block; white-space: nowrap; font-size: 10.5px; font-weight: 600; padding: 1px 6px; border-radius: 8px; background: #eef3f8; color: #3b4f61; }
.tass-only ::v-deep label { font-size: 12.5px; }
.tass-cat--primary { background: #fee2e2; color: #b91c1c; }
.tass-cat--opportunistic { background: #ffedd5; color: #c2410c; }
.tass-cat--potential { background: #fef3c7; color: #92400e; }
.tass-cat--commensal { background: #dcfce7; color: #15803d; }
.tass-detail td { font-size: 11px; color: #5b6f82; background: #fafcfd; }
.tass-detail span { margin-right: 14px; }
.tass-none { text-align: center; color: #6b7f92; padding: 14px !important; }
.tass-foot { font-size: 11px; color: #6b7f92; margin-top: 8px; line-height: 1.5; }
.tass-foot code { font-size: 10.5px; background: #eef3f8; padding: 0 4px; border-radius: 3px; }
.tass-logwrap { margin-top: 10px; }
.tass-log { max-height: 260px; overflow: auto; font-size: 10.5px; line-height: 1.35; background: #0f1c2a; color: #cfe3f5; border-radius: 6px; padding: 6px 8px; white-space: pre-wrap; word-break: break-all; }
@media (max-width: 700px) { .tass-meta { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
