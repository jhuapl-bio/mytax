<!--
  Heatmap.vue — standalone heatmap tab (replaces the old Run Stats tab).
  Wraps the Plates heatmap (top taxa per sample) and exposes the rank /
  name-type controls that Run Stats used to provide in its toolbar.
-->
<template>
  <v-container class="mtx-heatmap">
    <section class="mtx-heat-hero">
      <div class="mtx-heat-hero-title-wrap">
        <div class="mtx-heat-kicker">Comparative Taxonomy</div>
        <h2 class="mtx-heat-hero-title">Sample Heatmap</h2>
        <p class="mtx-heat-hero-sub">Organisms run down the left axis and samples across the top. Hover a cell to inspect exact values and click a genus to drill into species.</p>
      </div>
      <div class="mtx-heat-hero-stats">
        <div class="mtx-stat">
          <span class="k">Samples</span>
          <strong>{{ sampleKeys.length }}</strong>
        </div>
        <div class="mtx-stat mtx-stat-rank">
          <span class="k">Rank <InfoIcon text="Taxonomic rank used to group taxa on the heatmap's left (Y) axis. Switch between Domain, Phylum, Class, Order, Family, Genus, and Species." /></span>
          <v-select
            v-model="selectedAttribute"
            :items="ranks"
            @change="rankTouched = true"
            dense
            hide-details
            solo
            flat
            class="mtx-stat-rank-select"
          ></v-select>
        </div>
        <!-- Only offered when at least one sample in view has TASS scores -->
        <div v-if="tassSampleCount" class="mtx-stat mtx-stat-tass" :class="{ 'mtx-stat-tass--on': showTass }">
          <span class="k">TASS confidence <InfoIcon text="Overlay TaxTriage TASS confidence scores (0–100) on genus and species cells of samples scored with TASS (minimap2 samples with TASS on). More overlay options appear above the plot once it is on." /></span>
          <v-tooltip bottom max-width="320">
            <template v-slot:activator="{ on, attrs }">
              <button v-bind="attrs" v-on="on" class="mtx-tass-btn" :class="{ on: showTass }" @click="showTass = !showTass">
                <v-icon small :color="showTass ? '#14532d' : 'white'">{{ showTass ? 'mdi-shield-check' : 'mdi-shield-outline' }}</v-icon>
                <span>{{ showTass ? 'Overlay on' : 'Show overlay' }}</span>
              </button>
            </template>
            <span>{{ showTass ? 'Hide' : 'Show' }} TASS scores on the heatmap cells. {{ tassSampleCount }} of {{ sampleKeys.length }} sample(s) have scores.</span>
          </v-tooltip>
          <span class="mtx-stat-tass-sub">{{ tassSampleCount }} of {{ sampleKeys.length }} scored · {{ tassPassingTotal }} passing</span>
        </div>
      </div>
    </section>

    <section class="mtx-heat-body">
      <Plates
        v-if="hasData"
        :inputdata="sampleData"
        :samplenames="sampleKeys"
        :selectedAttribute="selectedAttribute"
        :namesData="namesData"
        :selectedTaxid="selectedTaxid"
        :legendPlacement="legendPlacement"
        :socket="socket"
        :tassData="tassBySample"
        :tassOn.sync="showTass"
        @open-tass="openTass"
      />
      <div v-else class="mtx-heatmap-blank">No samples loaded yet.</div>
    </section>

    <!-- full TASS table for one sample, opened from a badge / sample marker -->
    <v-dialog v-model="tassDialog" max-width="980" scrollable>
      <TassResults
        v-if="tassDialog && tassOpen"
        :key="tassOpen.sample + '|' + (tassOpen.filter || '')"
        :sample="tassOpen.sample"
        :label="$sampleLabel ? $sampleLabel(tassOpen.sample) : tassOpen.sample"
        :run="run || ''"
        :socket="socket"
        :initialFilter="tassOpen.filter || ''"
        @close="tassDialog = false"
      />
    </v-dialog>
  </v-container>
</template>

<script>
import Plates from '@/components/Plates.vue'
import InfoIcon from '@/components/InfoIcon.vue'
import TassResults from '@/components/TassResults.vue'
import taxaSource from '@/mixins/taxaSource'

export default {
  name: 'Heatmap',
  // Store-backed data source: supplies `sampleData` on demand from the
  // columnar store instead of receiving every parsed row as a prop.
  mixins: [taxaSource],
  components: { Plates, InfoIcon, TassResults },
  // `samples` / `taxaQuery` / `storeTick` arrive via the taxaSource mixin;
  // `sampleData` is derived from the store there rather than passed in.
  props: ['socket', 'namesData', 'selectedsamples', 'sampleMeta', 'run', 'bundleconfig', 'fullsize'],
  data() {
    return {
      // The heatmap shows a fixed number of taxa per rank.
      taxaLimit: 1000,
      selectedTaxid: 0,
      selectedAttribute: 'S',
      // false until the user picks a rank themselves; until then the heatmap
      // follows the most specific rank that has calls (species first).
      rankTouched: false,
      legendPlacement: 'bottom',
      // TASS overlay: sample -> { taxid -> { tass, passes, name } }, built from
      // the on-demand `getTass` results. Off by default; remembered per browser.
      tassBySample: {},
      tassDialog: false,
      tassOpen: null,
      showTass: (() => { try { return localStorage.getItem('mtx.heatmap.showTass') === '1' } catch (e) { return false } })(),
      ranks: [
        { text: 'Domain', value: 'D' }, { text: 'Phylum', value: 'P' },
        { text: 'Class', value: 'C' }, { text: 'Order', value: 'O' },
        { text: 'Family', value: 'F' }, { text: 'Genus', value: 'G' },
        { text: 'Species', value: 'S' }, { text: 'Subspecies (S1)', value: 'S1' }
      ]
    }
  },
  computed: {
    hasData() {
      return this.sampleData && Object.keys(this.sampleData).length > 0
    },
    sampleKeys() {
      return Object.keys(this.sampleData || {})
    },
    tassSampleCount() {
      return this.sampleKeys.filter((k) => this.tassBySample[k] && Object.keys(this.tassBySample[k].scores).length).length
    },
    tassPassingTotal() {
      return this.sampleKeys.reduce((n, k) => n + ((this.tassBySample[k] && this.tassBySample[k].passing) || 0), 0)
    },
  },
  mounted() {
    this.bindTass()
    this.requestTass(true)
    // TASS passes finish independently of report updates; refresh periodically
    // while the overlay is on (cheap: one small reply per scored sample).
    this._tassTimer = setInterval(() => { if (this.showTass) this.requestTass(true) }, 30000)
  },
  beforeDestroy() {
    if (this._tassTimer) clearInterval(this._tassTimer)
    if (this._tassBound && typeof this._tassBound.off === 'function') this._tassBound.off('tassResult', this._onTass)
  },
  methods: {
    bindTass() {
      const sock = this.socket
      if (!sock || typeof sock.on !== 'function' || this._tassBound === sock) return
      if (this._tassBound && typeof this._tassBound.off === 'function') this._tassBound.off('tassResult', this._onTass)
      this._onTass = (e) => {
        if (!e || !e.sample || (this.run && e.run && e.run !== this.run)) return
        const r = e.result
        if (!r || !Array.isArray(r.organisms)) {
          if (this.tassBySample[e.sample]) this.$delete(this.tassBySample, e.sample)
          return
        }
        const th = r.threshold
        const scores = {}
        const put = (o) => {
          if (!o || o.key == null || o.tass == null) return
          scores[String(o.key)] = {
            tass: o.tass, passes: th == null ? null : o.tass >= th, name: o.name, reads: o.reads,
            coverage: o.coverage, depth: o.depth, mapq: o.mapq, category: o.category, highCons: !!o.highCons
          }
        }
        r.organisms.forEach((o) => {
          put(o)
          ;(o.members || []).forEach((m) => { put(m); (m.strains || []).forEach(put) })
        })
        const prev = this.tassBySample[e.sample]
        if (prev && prev.updatedAt === r.updatedAt) return
        this.$set(this.tassBySample, e.sample, {
          groups: r.organisms.map((o) => ({ key: String(o.key), name: o.name, tass: o.tass })),
          updatedAt: r.updatedAt, threshold: th, sampleType: r.sampleType, scores,
          organisms: r.organisms.length, passing: r.passing, alignedReads: r.alignedReads, totalReads: r.totalReads
        })
      }
      sock.on('tassResult', this._onTass)
      this._tassBound = sock
    },
    openTass({ sample, filter } = {}) {
      if (!sample) return
      this.tassOpen = { sample, filter: filter || '' }
      this.tassDialog = true
    },
    // Ask the server for each visible sample's TASS result (throttled unless forced).
    requestTass(force) {
      const sock = this.socket
      if (!sock || typeof sock.emit !== 'function' || !this.run) return
      const now = Date.now()
      if (!force && this._tassAsked && now - this._tassAsked < 15000) return
      this._tassAsked = now
      this.sampleKeys.forEach((sample) => sock.emit('getTass', { run: this.run, sample }))
    },
  },
  watch: {
    socket() { this.bindTass(); this.requestTass(true) },
    run() { this.tassBySample = {}; this.rankTouched = false; this.requestTass(true) },
    sampleKeys(n, o) { if ((n || []).length !== (o || []).length) this.requestTass(true) },
    showTass(v) {
      try { localStorage.setItem('mtx.heatmap.showTass', v ? '1' : '0') } catch (e) { /* storage unavailable */ }
      if (v) this.requestTass(true)
    },
    // Was `sampleData: { deep: true }`. Deep-watching an object of row arrays
    // meant Vue traversed every row of every sample just to decide whether this
    // handler should run -- on every arriving report. `storeTick` is one
    // integer that changes exactly when the data does.
    storeTick: {
      immediate: true,
      handler() {
        // new report data usually means a TASS pass will follow soon
        if (this.showTass) this.requestTass(false)
        const val = this.sampleData
        // Keep the rank list in sync with what's present in the data, preserving
        // distinct subspecies depth ranks (S1, S2, S3, ...).
        if (!val) return
        const present = new Set()
        Object.values(val).forEach((rows) => {
          if (rows) rows.forEach((r) => {
            if (r.rank_code) present.add(String(r.rank_code))
          })
        })
        const rankLabel = (code) => /^S\d+$/.test(code)
          ? `Subspecies (${code})`
          : ({ D: 'Domain', P: 'Phylum', C: 'Class', O: 'Order', F: 'Family', G: 'Genus', S: 'Species' }[code] || code)
        const base = ['D', 'P', 'C', 'O', 'F', 'G', 'S'].filter((r) => present.has(r))
        const subs = Array.from(present).filter((r) => /^S\d+$/.test(r))
          .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
        const found = [...base, ...subs]
        if (found.length) this.ranks = found.map((c) => ({ text: rankLabel(c), value: c }))
        // Default rank: species when any species-level calls exist, otherwise
        // subspecies, then genus and upward. Re-evaluated as reports stream in
        // (early reports may not have species yet) until the user picks a rank;
        // after that we only step in if their rank disappears from the data.
        const preferred = ['S', ...subs, 'G', 'F', 'O', 'C', 'P', 'D'].find((r) => present.has(r))
        const missing = this.ranks.findIndex((r) => r.value === this.selectedAttribute) === -1
        if (preferred && (!this.rankTouched || missing) && this.selectedAttribute !== preferred) {
          this.selectedAttribute = preferred
        }
      }
    }
  }
}
</script>

<style scoped>
.mtx-heatmap {
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mtx-heat-hero {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  align-items: flex-start;
  background: linear-gradient(130deg, #0e3f6a 0%, #1e6b97 55%, #4a9bbb 100%);
  color: #fff;
  border-radius: 14px;
  padding: 14px 16px;
  box-shadow: 0 6px 16px rgba(20, 56, 84, 0.18);
}
.mtx-heat-hero-title-wrap { max-width: 760px; }
.mtx-heat-kicker {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: .08em;
  opacity: .85;
  margin-bottom: 2px;
}
.mtx-heat-hero-title {
  margin: 0;
  font-size: 24px;
  line-height: 1.15;
  font-weight: 800;
}
.mtx-heat-hero-sub {
  margin: 7px 0 0;
  font-size: 13px;
  line-height: 1.4;
  opacity: .95;
}
.mtx-heat-hero-stats { display: flex; gap: 8px; align-items: stretch; }
.mtx-stat {
  min-width: 88px;
  background: rgba(255,255,255,.15);
  border: 1px solid rgba(255,255,255,.24);
  border-radius: 10px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}
.mtx-stat .k {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: .06em;
  opacity: .88;
}
.mtx-stat strong { font-size: 18px; margin-top: 2px; }

.mtx-stat-rank { min-width: 100px; }
.mtx-stat-rank-select { margin-top: 2px; }
.mtx-stat-rank-select ::v-deep .v-input__control { min-height: unset !important; }
.mtx-stat-rank-select ::v-deep .v-input__slot {
  background: transparent !important;
  box-shadow: none !important;
  padding: 0 !important;
  min-height: unset !important;
}
.mtx-stat-rank-select ::v-deep .v-select__selection {
  color: #fff !important;
  font-size: 18px !important;
  font-weight: 700;
  margin: 0;
}
.mtx-stat-rank-select ::v-deep .v-icon { color: rgba(255,255,255,.7) !important; font-size: 18px !important; }
.mtx-stat-rank-select ::v-deep .v-text-field__details { display: none; }

.mtx-stat-tass { min-width: 150px; transition: background .15s, border-color .15s; }
.mtx-stat-tass--on { background: rgba(134, 239, 172, .22); border-color: rgba(187, 247, 208, .7); }
.mtx-tass-btn {
  display: inline-flex; align-items: center; gap: 6px; margin-top: 4px;
  padding: 4px 12px 4px 9px; border-radius: 999px; cursor: pointer;
  font-size: 13px; font-weight: 700; color: #fff;
  background: rgba(255,255,255,.12); border: 1.5px solid rgba(255,255,255,.75);
  transition: background .15s, color .15s, transform .1s;
}
.mtx-tass-btn:hover { background: rgba(255,255,255,.26); }
.mtx-tass-btn:active { transform: scale(.97); }
.mtx-tass-btn.on { background: #dcfce7; color: #14532d; border-color: #bbf7d0; }
.mtx-stat-tass-sub { font-size: 10px; opacity: .9; margin-top: 4px; }

.mtx-heat-body {
  background: #fff;
  border: 1px solid #d9e6f1;
  border-radius: 14px;
  padding: 6px 6px 2px;
}
.mtx-heatmap-blank { color: #8a97a4; font-style: italic; padding: 60px; text-align: center; }

@media (max-width: 980px) {
  .mtx-heat-hero { flex-direction: column; }
  .mtx-heat-hero-stats { width: 100%; }
}
</style>
