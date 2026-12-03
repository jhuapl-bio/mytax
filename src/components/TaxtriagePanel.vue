<!--
  TaxtriagePanel — where the TaxTriage scripts used for TASS scoring come from.

  TASS is computed by TaxTriage's bin/match_paths.py. The server looks for a
  checkout in this order: a local path set here (or $MYTAX_TAXTRIAGE_DIR) →
  the git submodule at external/taxtriage → a copy downloaded from GitHub with
  the button below (~/.config/mytax2/tools/taxtriage). This panel shows which
  one is in use, lets the user download/update the managed copy at a chosen
  branch/tag/commit, point at a local checkout, and override the Python
  interpreter or pathogen sheet. Emits `send` with a socket message.
-->
<template>
  <div class="ttp">
    <!-- current source -->
    <div class="ttp-card" :class="'ttp-card--' + cardState">
      <div class="ttp-row">
        <span class="ttp-dot"></span>
        <div class="ttp-main">
          <div class="ttp-name">
            TaxTriage
            <span class="ttp-tag" v-if="status.source">{{ sourceLabel(status.source) }}</span>
          </div>
          <div class="ttp-sub">
            <template v-if="status.present">
              <b class="ttp-ok">{{ versionText }}</b>
              <span v-if="status.version && status.version.date" class="ttp-dim"> · {{ fmtDate(status.version.date) }}</span>
            </template>
            <b v-else class="ttp-missing">Not found</b>
            <span v-if="status.customInvalid" class="ttp-warn"> · local path not usable: {{ status.customInvalid }}</span>
          </div>
        </div>
        <v-btn x-small text :disabled="!online" @click="$emit('send', { type: 'getTaxtriage', refresh: true })" title="Re-check">
          <v-icon x-small left>mdi-refresh</v-icon>Re-check
        </v-btn>
      </div>
      <code v-if="status.dir" class="ttp-path" :title="status.dir">{{ status.dir }}</code>

      <!-- python -->
      <div class="ttp-py" :class="py.ok ? 'ttp-py--ok' : 'ttp-py--bad'">
        <v-icon x-small class="mr-1" :color="py.ok ? 'green darken-1' : 'orange darken-2'">{{ py.ok ? 'mdi-language-python' : 'mdi-alert-circle-outline' }}</v-icon>
        <span v-if="py.ok">Python {{ py.version }} has everything match_paths.py imports
          <span class="ttp-dim">(pysam {{ py.modules && py.modules.pysam }}, sourmash {{ py.modules && py.modules.sourmash }})</span></span>
        <span v-else-if="py.error">Python not usable: {{ py.error }}</span>
        <span v-else>Python {{ py.version || '' }} is missing: <b>{{ (py.missing || []).join(', ') }}</b> — install them with
          “TASS scoring: Python packages” below.</span>
      </div>
      <div class="ttp-py" v-if="status.present && !status.pathogens">
        <v-icon x-small class="mr-1" color="orange darken-2">mdi-alert-circle-outline</v-icon>
        No pathogen sheet found (assets/pathogen_sheet.csv) — set one under Advanced.
      </div>
      <div class="ttp-ready" v-if="status.ready">
        <v-icon x-small class="mr-1" color="green darken-1">mdi-check-circle</v-icon>
        Ready: turn on “TASS confidence scores” for a minimap2 sample in its settings.
      </div>
    </div>

    <!-- download / update managed copy -->
    <div class="ttp-block">
      <div class="ttp-label">Download from GitHub</div>
      <div class="ttp-dl-row">
        <v-text-field v-model="refDraft" dense outlined hide-details label="Branch, tag or commit"
          :placeholder="status.defaultRef || 'main'" style="max-width: 220px" :disabled="busy"></v-text-field>
        <v-btn small depressed color="primary" class="ml-2" :disabled="!online || busy" @click="pull">
          <v-icon small left>{{ managedValid ? 'mdi-update' : 'mdi-download' }}</v-icon>{{ managedValid ? 'Update' : 'Download' }}
        </v-btn>
        <v-btn v-if="busy" small outlined color="red darken-1" class="ml-2" @click="$emit('send', { type: 'cancelTaxtriagePull' })">
          <v-icon small left>mdi-close</v-icon>Cancel
        </v-btn>
      </div>
      <div class="ttp-hint">
        Fetches only <code>bin/</code> and the small <code>assets/</code> files ({{ status.git ? 'sparse git checkout' : 'tarball — git not found on the server' }})
        into <code>{{ status.managedDir }}</code>. Used when no local path or submodule is set.
      </div>
      <div v-if="dl && (dl.running || dl.error || dl.lastResult)" class="ttp-dl">
        <v-progress-linear v-if="dl.running" :indeterminate="dl.progress == null" :value="dl.progress || 0" height="5" rounded
          color="blue darken-1" background-color="#dbe6f0"></v-progress-linear>
        <div v-if="dl.error" class="ttp-err"><v-icon x-small color="red darken-1" class="mr-1">mdi-alert-circle-outline</v-icon>{{ dl.error }}</div>
        <div v-else-if="!dl.running && dl.lastResult" class="ttp-hint">Last pull: {{ dl.lastResult }} ({{ dl.ref }})</div>
        <pre v-if="dl.log && dl.log.length && (dl.running || dl.error || showLog)" class="ttp-log">{{ dl.log.slice(-12).join('\n') }}</pre>
        <button v-if="!dl.running && !dl.error && dl.log && dl.log.length" class="ttp-link" @click="showLog = !showLog">{{ showLog ? 'hide' : 'show' }} log</button>
      </div>
    </div>

    <!-- local checkout / submodule -->
    <div class="ttp-block">
      <div class="ttp-label">Use a local checkout</div>
      <div class="ttp-dl-row">
        <v-text-field v-model="pathDraft" dense outlined hide-details clearable
          placeholder="/path/to/taxtriage (the folder holding bin/match_paths.py)" prepend-inner-icon="mdi-folder-outline"
          @keyup.enter="savePath"></v-text-field>
        <v-btn small depressed class="ml-2" :disabled="!online" @click="savePath">Save</v-btn>
        <v-btn small text v-if="status.customPath" :disabled="!online" @click="pathDraft = ''; savePath()">Clear</v-btn>
      </div>
      <div class="ttp-hint">
        Or add it as a git submodule — no setting needed, it is picked up from <code>{{ status.submoduleDir || 'external/taxtriage' }}</code>:
        <code>bash scripts/setup-taxtriage.sh --submodule</code>
      </div>
      <div class="ttp-cands">
        <div v-for="c in (status.candidates || [])" :key="c.source + c.dir" class="ttp-cand" :class="{ 'ttp-cand--used': c.dir === status.dir }">
          <v-icon x-small :color="c.valid ? 'green darken-1' : 'grey'">{{ c.valid ? (c.dir === status.dir ? 'mdi-check-circle' : 'mdi-check') : 'mdi-minus-circle-outline' }}</v-icon>
          <span class="ttp-cand-src">{{ sourceLabel(c.source) }}</span>
          <code :title="c.dir">{{ c.dir }}</code>
          <span class="ttp-dim" v-if="!c.valid">{{ c.reason }}</span>
          <span class="ttp-used" v-if="c.dir === status.dir">in use</span>
        </div>
      </div>
    </div>

    <!-- advanced -->
    <div class="ttp-adv">
      <button class="ttp-link" @click="showAdv = !showAdv">
        <v-icon x-small>{{ showAdv ? 'mdi-chevron-down' : 'mdi-chevron-right' }}</v-icon> Advanced: repository, Python interpreter, pathogen sheet
      </button>
      <div v-if="showAdv" class="ttp-adv-body">
        <v-text-field v-model="repoDraft" dense outlined hide-details label="Repository (https)" :placeholder="status.defaultRepo"></v-text-field>
        <v-text-field v-model="pythonDraft" dense outlined hide-details clearable label="Python interpreter for TASS"
          :placeholder="(py.executable || 'python3') + ' (default)'"></v-text-field>
        <v-text-field v-model="pathogensDraft" dense outlined hide-details clearable label="Pathogen sheet CSV"
          :placeholder="(status.pathogens || 'assets/pathogen_sheet.csv') + ' (default)'"></v-text-field>
        <div class="ttp-dl-row">
          <v-spacer></v-spacer>
          <v-btn small depressed :disabled="!online" @click="saveAdv">Save</v-btn>
        </div>
        <div class="ttp-hint">A separate interpreter is useful when TaxTriage's packages live in their own env; the in-app installer only targets the Mytax2 environment.</div>
      </div>
    </div>
  </div>
</template>

<script>
export default {
  name: 'TaxtriagePanel',
  props: {
    status: { type: Object, default: () => ({}) },
    online: { type: Boolean, default: true }
  },
  data() {
    return { refDraft: '', pathDraft: '', repoDraft: '', pythonDraft: '', pathogensDraft: '', showAdv: false, showLog: false, seeded: false }
  },
  computed: {
    py() { return this.status.python || {} },
    dl() { return this.status.download || null },
    busy() { return !!(this.dl && this.dl.running) },
    managedValid() {
      const c = (this.status.candidates || []).find((x) => x.source === 'managed')
      return !!(c && c.valid)
    },
    cardState() {
      if (this.busy) return 'busy'
      return this.status.ready ? 'ready' : 'missing'
    },
    versionText() {
      const v = this.status.version || {}
      const id = v.describe || v.commit
      const ref = v.ref || v.branch
      if (id && ref && id !== ref) return `${ref} @ ${id}`
      return id || ref || 'found'
    }
  },
  watch: {
    status: {
      immediate: true,
      handler(s) {
        if (!s || !s.ts || this.seeded) return
        this.seeded = true
        this.refDraft = s.ref || ''
        this.pathDraft = s.customPath || ''
        this.repoDraft = s.repo || ''
        this.pythonDraft = s.pythonSetting || ''
        this.pathogensDraft = s.customPathogens || ''
      }
    }
  },
  methods: {
    sourceLabel(src) {
      return ({ custom: 'local path', env: '$MYTAX_TAXTRIAGE_DIR', submodule: 'git submodule', managed: 'downloaded in-app' })[src] || src
    },
    fmtDate(d) {
      const t = new Date(d)
      return isNaN(t) ? d : t.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    },
    pull() { this.$emit('send', { type: 'pullTaxtriage', ref: (this.refDraft || '').trim() || undefined }) },
    savePath() { this.$emit('send', { type: 'setTaxtriageSettings', path: (this.pathDraft || '').trim() || null }) },
    saveAdv() {
      this.$emit('send', {
        type: 'setTaxtriageSettings',
        repo: (this.repoDraft || '').trim(),
        python: (this.pythonDraft || '').trim(),
        pathogens: (this.pathogensDraft || '').trim()
      })
      this.showAdv = false
    }
  }
}
</script>

<style scoped>
.ttp { text-align: left; display: flex; flex-direction: column; gap: 10px; }
.ttp-card { border: 1px solid #d8e2ec; border-left: 3px solid #9aa9b8; border-radius: 10px; padding: 10px 12px; background: #fff; }
.ttp-card--ready { border-left-color: #22a06b; }
.ttp-card--missing { border-left-color: #e0a100; }
.ttp-card--busy { border-left-color: #1e6b97; }
.ttp-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ttp-dot { width: 9px; height: 9px; border-radius: 50%; background: #9aa9b8; flex: 0 0 auto; }
.ttp-card--ready .ttp-dot { background: #22a06b; }
.ttp-card--missing .ttp-dot { background: #e0a100; }
.ttp-card--busy .ttp-dot { background: #1e6b97; }
.ttp-main { flex: 1 1 auto; min-width: 0; }
.ttp-name { font-size: 14px; font-weight: 700; color: #1d2b3a; display: flex; align-items: center; gap: 6px; }
.ttp-tag { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: #4b6275; background: #eef3f8; border-radius: 8px; padding: 0 6px; }
.ttp-sub { font-size: 12px; color: #5b6f82; }
.ttp-ok { color: #15803d; }
.ttp-missing { color: #a16207; }
.ttp-warn { color: #b91c1c; }
.ttp-dim { color: #6b7f92; font-size: 11px; }
.ttp-path { display: block; margin-top: 6px; font-size: 11px; background: #f4f7fa; padding: 3px 6px; border-radius: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ttp-py, .ttp-ready { display: flex; align-items: flex-start; font-size: 12px; color: #1d2b3a; margin-top: 6px; line-height: 1.45; }
.ttp-py--bad { color: #92400e; }
.ttp-block { border: 1px solid #e1e8ef; border-radius: 10px; padding: 10px 12px; background: #fbfdff; }
.ttp-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: #4b6275; margin-bottom: 6px; }
.ttp-dl-row { display: flex; align-items: center; }
.ttp-hint { font-size: 11px; color: #6b7f92; margin-top: 5px; line-height: 1.45; }
.ttp-hint code, .ttp-cand code { font-size: 10.5px; background: #eef3f8; padding: 0 4px; border-radius: 3px; }
.ttp-dl { margin-top: 8px; }
.ttp-err { font-size: 12px; color: #b91c1c; margin-top: 4px; }
.ttp-log { margin-top: 6px; max-height: 160px; overflow: auto; font-size: 10.5px; line-height: 1.35; background: #0f1c2a; color: #cfe3f5; border-radius: 6px; padding: 6px 8px; white-space: pre-wrap; word-break: break-all; }
.ttp-link { background: none; border: 0; font-size: 12px; color: #1e6b97; cursor: pointer; padding: 0; }
.ttp-cands { margin-top: 8px; display: flex; flex-direction: column; gap: 3px; }
.ttp-cand { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: #3b4f61; min-width: 0; }
.ttp-cand code { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 360px; }
.ttp-cand-src { width: 130px; flex: 0 0 auto; color: #4b6275; }
.ttp-cand--used { font-weight: 600; }
.ttp-used { font-size: 10px; font-weight: 700; color: #15803d; background: #dcfce7; border-radius: 8px; padding: 0 6px; }
.ttp-adv-body { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
</style>
