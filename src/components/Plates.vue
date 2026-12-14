<template>
  <v-container :ref="'boxContainer'" class="mtx-plate-wrap">
    <v-row>
        <v-col sm="12">
          <div class="mtx-plate-controls">
            <div class="mtx-plate-ctrl-wrap">
              <span class="mtx-plate-ctrl-label">Top N <InfoIcon text="Maximum number of taxa shown on the heatmap (left axis) per sample. Ranked by abundance — raise this to see more taxa, lower it to focus on the dominant ones." /></span>
              <v-text-field
                hint="Maximum Taxa Seen per sample"
                v-model="top_n"
                persistent-hint outlined
                single-line dense
                type="number"
                min=1
                class="mtx-plate-input"
              ></v-text-field>
            </div>
            <div class="mtx-plate-ctrl-wrap">
              <span class="mtx-plate-ctrl-label">Cell Values <InfoIcon text="What each cell's color intensity encodes. 'Percent of entire report for clade' includes all descendants; 'specific taxa' counts only direct assignments; 'Relative Percent at Rank' normalises within the selected rank." /></span>
              <v-select
                  v-model="valueAttr" solo
                  :items="valueAttrSelections"
                  item-value="value"
                  item-text="name"
                  hint="Choose Cell Values"
                  single-line return-object
                  persistent-hint
                  class="mtx-plate-input-wide"
              ></v-select>
            </div>
            <div class="mtx-plate-ctrl-wrap">
              <span class="mtx-plate-ctrl-label">Name Type <InfoIcon text="Display format for taxon labels. 'default (scientific name)' uses the Kraken2 scientific name; other options use alternative name mappings if loaded." /></span>
              <v-select
                  v-model="selectedNameAttr"
                  :items="nameTypes"
                  dense
                  hide-details
                  outlined
                  hint="Name type"
                  persistent-hint
                  single-line
                  class="mtx-plate-input-wide"
              ></v-select>
            </div>
            <!-- show / hide specific taxa (floating panel with search) -->
            <div class="mtx-plate-ctrl-wrap">
              <span class="mtx-plate-ctrl-label">Taxa <InfoIcon text="Open a small window to search every taxon at this rank and show or hide specific ones. Hide all, then Show the ones you want, or Show a taxon outside Top N to pin it onto the heatmap." /></span>
              <button type="button" data-tfp-open class="mtx-taxa-btn" :class="{ on: taxaPanelOpen, active: taxaFilterActive }" @click="toggleTaxaPanel">
                <v-icon small>mdi-eye-settings-outline</v-icon>
                <span>Show / hide…</span>
                <span v-if="taxaFilterBadge" class="mtx-taxa-badge">{{ taxaFilterBadge }}</span>
              </button>
            </div>
            <!-- TASS overlay (only when some sample has TaxTriage scores) -->
            <div v-if="tassAvailable" class="mtx-plate-ctrl-wrap mtx-tass-ctrl" :class="{ on: tassActive }">
              <span class="mtx-plate-ctrl-label">TASS overlay <InfoIcon text="TaxTriage TASS confidence (0–100) for genus and species cells of samples scored with TASS. Badges show the score; colours compare it with the cut-off. Hover a cell for details, click its badge for the sample's full TASS table." /></span>
              <div class="mtx-tass-ctrl-row">
                <v-tooltip bottom max-width="300">
                  <template v-slot:activator="{ on, attrs }">
                    <button v-bind="attrs" v-on="on" class="mtx-tass-toggle" :class="{ on: tassActive }" @click="$emit('update:tassOn', !tassOn)">
                      <v-icon small>{{ tassActive ? 'mdi-shield-check' : 'mdi-shield-outline' }}</v-icon>
                      {{ tassActive ? 'On' : 'Off' }}
                    </button>
                  </template>
                  <span>{{ tassActive ? 'Hide' : 'Show' }} TASS confidence scores on the heatmap ({{ tassSampleCount }} scored sample{{ tassSampleCount === 1 ? '' : 's' }}).</span>
                </v-tooltip>
                <template v-if="tassActive">
                  <v-btn-toggle v-model="tassStyle" mandatory dense class="mtx-tass-style">
                    <v-tooltip bottom v-for="o in tassStyles" :key="o.value">
                      <template v-slot:activator="{ on, attrs }">
                        <v-btn small :value="o.value" v-bind="attrs" v-on="on"><v-icon small>{{ o.icon }}</v-icon></v-btn>
                      </template>
                      <span>{{ o.tip }}</span>
                    </v-tooltip>
                  </v-btn-toggle>
                  <v-tooltip bottom max-width="300">
                    <template v-slot:activator="{ on, attrs }">
                      <button v-bind="attrs" v-on="on" class="mtx-tass-chip" :class="{ on: tassDim }" @click="tassDim = !tassDim">
                        <v-icon x-small>mdi-brightness-6</v-icon> Dim below cut-off
                      </button>
                    </template>
                    <span>Fade cells of scored samples whose taxon has no TASS score at or above the cut-off, so the confident detections stand out.</span>
                  </v-tooltip>
                  <v-tooltip bottom max-width="300">
                    <template v-slot:activator="{ on, attrs }">
                      <button v-bind="attrs" v-on="on" class="mtx-tass-chip" :class="{ on: tassOnlyPassing }" @click="tassOnlyPassing = !tassOnlyPassing">
                        <v-icon x-small>mdi-filter-check-outline</v-icon> Passing taxa only
                      </button>
                    </template>
                    <span>Only list taxa that reach the cut-off in at least one sample (applied before Top N).</span>
                  </v-tooltip>
                </template>
              </div>
              <div v-if="tassActive" class="mtx-tass-ctrl-row mtx-tass-cut">
                <v-tooltip bottom max-width="300">
                  <template v-slot:activator="{ on, attrs }">
                    <span v-bind="attrs" v-on="on" class="mtx-tass-cut-label">Cut-off</span>
                  </template>
                  <span>"Per sample" uses TaxTriage's tuned cut-off for each sample's type (e.g. {{ tassSampleCutoffText }}). Pick "Custom" to apply one value to every sample.</span>
                </v-tooltip>
                <v-btn-toggle v-model="tassCutoffMode" mandatory dense class="mtx-tass-style">
                  <v-btn small value="sample">Per sample</v-btn>
                  <v-btn small value="custom">Custom</v-btn>
                </v-btn-toggle>
                <template v-if="tassCutoffMode === 'custom'">
                  <v-slider v-model="tassCustomCutoff" min="0" max="100" step="1" dense hide-details class="mtx-tass-slider"></v-slider>
                  <b class="mtx-tass-cut-val">{{ tassCustomCutoff }}</b>
                </template>
              </div>
            </div>
            <div v-if="isDrilledToSpecies" class="mtx-drill-chip">
              <span>Genus: <strong>{{ drillTarget }}</strong></span>
              <v-btn small text color="primary" @click="clearDrill">Back to genera</v-btn>
            </div>
          </div>
          <div v-if="selectedAttribute === 'G'" class="mtx-drill-note">
            <span v-if="!isDrilledToSpecies">Click a genus cell (or its label on the left axis) to drill down to species.</span>
            <span v-else>Species under genus {{ drillTarget }} across samples.</span>
          </div>
          <div v-if="taxaFilterActive" class="mtx-taxa-note">
            <v-icon x-small color="#8a1f1f">mdi-eye-off-outline</v-icon>
            <span>{{ taxaFilterSummary }}</span>
            <button type="button" data-tfp-open @click="toggleTaxaPanel">Edit</button>
            <button type="button" @click="setTaxaFilter(null)">Show all</button>
          </div>
          <!-- TASS legend -->
          <div v-if="tassActive" class="mtx-tass-legend">
            <span class="mtx-tass-legend-h"><v-icon x-small color="#15803d">mdi-shield-check</v-icon> TASS</span>
            <span class="mtx-tl"><i class="b pass">88</i>at/above cut-off</span>
            <span class="mtx-tl"><i class="b mid">52</i>at least half the cut-off</span>
            <span class="mtx-tl"><i class="b low">12</i>below</span>
            <span class="mtx-tl"><i class="hc"></i>high-consequence pathogen</span>
            <span class="mtx-tl mtx-tl-dim">no badge = not scored (other rank, or sample without TASS)</span>
            <span v-if="tassViewNote" class="mtx-tass-note"><v-icon x-small color="#b45309">mdi-information-outline</v-icon> {{ tassViewNote }}</span>
          </div>
          <div class="mtx-plate-canvas" ref="plateCanvas">
            <PlotExportButton :target="() => $refs.plateCanvas" :filename="'heatmap_' + selectedAttribute" />
            <div ref="platesDiv" class="mtx-plate-plot"></div>
            <aside class="mtx-parent-legend" v-if="parentLegend.length" data-export-include>
              <div class="mtx-parent-legend-title">{{ parentLegendTitle }}</div>
              <div class="mtx-parent-legend-sub">{{ parentLegendUnit }}</div>
              <ul>
                <li v-for="p in parentLegend" :key="p.source"
                  class="mtx-pl-row"
                  @mouseenter="highlightParent(p.source)"
                  @mouseleave="clearParentHighlight()">
                  <span class="mtx-pl-swatch" :style="{ background: p.color }"></span>
                  <span class="mtx-pl-name" :title="p.source">{{ p.source }}</span>
                  <span class="mtx-pl-val">{{ p.display }}</span>
                </li>
              </ul>
            </aside>
          </div>
        </v-col>
    </v-row>
    <TaxaFilterPanel
      v-if="taxaPanelOpen"
      :items="taxaCatalog"
      :value="currentTaxaFilter"
      :rankLabel="taxaRankLabel"
      :sampleCount="samplenames ? samplenames.length : 0"
      :topN="top_n"
      :anchor="taxaPanelAnchor"
      @input="setTaxaFilter"
      @close="taxaPanelOpen = false"
    />
  </v-container>
</template>

<script>
  import * as d3 from 'd3'
  const TASS_PREF = 'mtx.heatmap.tass.'
  function loadTassPref(k, d){ try { const v = localStorage.getItem(TASS_PREF + k); return v == null ? d : v } catch (e) { return d } }
  import InfoIcon from '@/components/InfoIcon.vue'
  import PlotExportButton from '@/components/PlotExportButton.vue'
  import TaxaFilterPanel from '@/components/TaxaFilterPanel.vue'
  const blankTaxaFilter = () => ({ hideAll: false, hidden: {}, shown: {} })
  export default {
    name: 'Plates',
    components: { InfoIcon, PlotExportButton, TaxaFilterPanel },
    props: ["inputdata", "namesData", "socket", 'samplenames', 'selectedTaxid', 'selectedAttribute', 'legendPlacement',
      // optional TASS overlay: sample -> { threshold, groups, scores: { taxid -> {...} } }
      'tassData', 'tassOn'],
    watch: {
      valueAttr(newval){
        this.makePlot()
      },
      selectedAttribute(val){
        if (val !== 'G') {
          this.drillTarget = null
        }
        if (val){
          this.makePlot()
        }
      },
      selectedNameAttr(val){
        this.makePlot()
      },
      top_n(){
        this.makePlot()
      },
      samplenames(val){
        if (val){
          this.makePlot()
        }
      },
      // Shallow, not deep. `inputdata` is now a computed that returns a fresh
      // object whenever the store changes, so the reference alone tells us the
      // data moved. A deep watcher would additionally walk every row of every
      // sample on each update purely to reach the same conclusion.
      inputdata(data){
        if (data){
          this.makePlot()
        }
      },
      // overlay toggled / options changed / new scores arrived
      tassData(){ if (this.inputdata && this.tassOn) this.makePlot() },
      tassOn(){ if (this.inputdata) this.makePlot() },
      tassStyle(v){ this.saveTassPref('style', v); this.makePlot() },
      tassDim(v){ this.saveTassPref('dim', v ? '1' : '0'); this.makePlot() },
      tassOnlyPassing(v){ this.saveTassPref('only', v ? '1' : '0'); this.makePlot() },
      tassCutoffMode(v){ this.saveTassPref('cutmode', v); this.makePlot() },
      tassCustomCutoff(v){
        this.saveTassPref('cut', String(v))
        clearTimeout(this._cutT)
        this._cutT = setTimeout(() => this.makePlot(), 120)
      },
    },
    data: () => ({
      // TASS overlay options (remembered per browser)
      tassStyle: loadTassPref('style', 'badge'),
      tassDim: loadTassPref('dim', '0') === '1',
      tassOnlyPassing: loadTassPref('only', '0') === '1',
      tassCutoffMode: loadTassPref('cutmode', 'sample'),
      tassCustomCutoff: Number(loadTassPref('cut', '75')) || 75,
      tassViewNote: '',
      tassStyles: [
        { value: 'badge', icon: 'mdi-numeric', tip: 'Score badge in each scored cell' },
        { value: 'outline', icon: 'mdi-border-all-variant', tip: 'Outline cells in the pass/fail colour (no numbers)' },
        { value: 'both', icon: 'mdi-shield-star-outline', tip: 'Badge and outline' }
      ],
      width: 500,
      drillTarget: null,
      // Show / hide taxa: one filter per heatmap view (rank, or species-under-genus
      // when drilled) -> { hideAll, hidden: {name:1}, shown: {name:1} }.
      taxaFilters: {},
      taxaPanelOpen: false,
      taxaPanelAnchor: null,
      // every taxon at the current view: [{ name, source, reads, samples, onPlot }]
      taxaCatalog: [],
      selectedNameAttr: 'default (scientific name)',
      valueAttr: {
          value: 'num_fragments_clade_fraction',
          name: 'Percent of entire report for clade'
        },
      valueAttrSelections: [
        {
          value: 'value',
          name: 'Relative Percent at Rank'
        },
        {
          value: 'num_fragments_assigned_fraction',
          name: 'Percent of entire report for specific taxa'
        },
        {
          value: 'num_fragments_clade_fraction',
          name: 'Percent of entire report for clade'
        },
        {
          value: 'num_fragments_clade',
          name: 'Raw Framents Assigned to clade'
        },
        {
          value: 'num_fragments_assigned',
          name: 'Raw Fragments Assigned Specific Taxa'
        },
      ],
      parseddata: {},
      lineageMaps: {},
      parentLegend: [],
      parentLegendUnit: '',
      parentLegendTitle: 'Groups',
      parentColorScale: null,
      // persistent taxon -> colour map so each taxon at the selected rank keeps
      // a consistent colour across re-renders and when you drill into it.
      taxonColors: {},
      fullsize: {},
      height: 500,
      top_n: 11,
      dimensions: {
        windowHeight:0,
        windowWidth: 0,
        height: 0,
        width: 0,
      },

    }),
    computed: {
      tassSampleCount(){
        const t = this.tassData || {}
        return Object.keys(t).filter((k) => t[k] && t[k].scores && Object.keys(t[k].scores).length).length
      },
      tassAvailable(){ return this.tassSampleCount > 0 },
      tassActive(){ return !!this.tassOn && this.tassAvailable },
      tassSampleCutoffText(){
        const t = this.tassData || {}
        const ex = Object.values(t).find((x) => x && x.threshold != null)
        return ex ? `${ex.threshold} for ${ex.sampleType || 'this'} samples` : '75'
      },
      isDrilledToSpecies(){
        return this.selectedAttribute === 'G' && !!this.drillTarget
      },
      taxaViewKey(){
        return this.isDrilledToSpecies ? `S@${this.drillTarget}` : String(this.selectedAttribute || '')
      },
      currentTaxaFilter(){
        return this.taxaFilters[this.taxaViewKey] || blankTaxaFilter()
      },
      taxaFilterActive(){
        const f = this.currentTaxaFilter
        return !!(f.hideAll || Object.keys(f.hidden).length || Object.keys(f.shown).length)
      },
      taxaFilterBadge(){
        const f = this.currentTaxaFilter
        if (f.hideAll) return `only ${Object.keys(f.shown).length}`
        const h = Object.keys(f.hidden).length
        const p = Object.keys(f.shown).length
        return [h ? `${h} hidden` : '', p ? `+${p}` : ''].filter(Boolean).join(' ')
      },
      taxaFilterSummary(){
        const f = this.currentTaxaFilter
        const n = (k) => `${k} tax${k === 1 ? 'on' : 'a'}`
        if (f.hideAll) {
          const k = Object.keys(f.shown).length
          return k ? `Showing only ${n(k)} you picked (Top N not applied).` : 'Every taxon is hidden.'
        }
        const parts = []
        const h = Object.keys(f.hidden).length
        const p = Object.keys(f.shown).length
        if (h) parts.push(`${n(h)} hidden`)
        if (p) parts.push(`${n(p)} pinned beyond Top N`)
        return parts.join(' · ') + '.'
      },
      taxaRankLabel(){
        if (this.isDrilledToSpecies) return `Species in ${this.drillTarget}`
        const code = String(this.selectedAttribute || '')
        if (/^S\d+$/.test(code)) return `Subspecies (${code})`
        return ({ D: 'Domain', P: 'Phylum', C: 'Class', O: 'Order', F: 'Family', G: 'Genus', S: 'Species' })[code] || code
      },
      nameTypes() {
        const base = ['default (scientific name)']
        if (this.namesData && typeof this.namesData === 'object') {
          return base.concat(Object.keys(this.namesData).filter((k) => k && base.indexOf(k) === -1))
        }
        return base
      }
    },
    methods: {
      onResize(){
        clearTimeout(this._rsz)
        this._rsz = setTimeout(() => { if (this.inputdata) this.makePlot() }, 150)
      },
      // The plot div, as a d3 selection scoped to THIS component instance.
      // Plates is mounted in several tabs at once, so global `#platesDiv`
      // selectors would render into (or wipe) the wrong instance.
      plotDiv(){
        return d3.select(this.$refs.platesDiv)
      },
      // The heatmap <svg> for this instance (empty selection if not drawn yet).
      plotSvg(){
        return this.plotDiv().select('svg.mtx-plates-svg')
      },
      // The tooltip lives on <body>, so it needs an instance-unique id too.
      tipId(){
        return `plateHoverTip-${this._uid}`
      },
      saveTassPref(k, v){ try { localStorage.setItem(TASS_PREF + k, v) } catch (e) { /* storage unavailable */ } },
      // Cut-off in effect for a sample: custom value, or TaxTriage's per-type one.
      tassCutoff(sample){
        if (this.tassCutoffMode === 'custom') return Number(this.tassCustomCutoff)
        const t = this.tassData && this.tassData[sample]
        return t && t.threshold != null ? Number(t.threshold) : null
      },
      // TASS score for one heatmap cell (sample + taxid) when the overlay is on, or null.
      tassFor(sample, taxid){
        if (!this.tassActive) return null
        const t = this.tassData && this.tassData[sample]
        if (!t || !t.scores || taxid == null) return null
        const hit = t.scores[String(taxid)]
        if (!hit) return null
        const cut = this.tassCutoff(sample)
        const v = Number(hit.tass) || 0
        const level = cut == null ? 'none' : (v >= cut ? 'pass' : (v >= cut * 0.5 ? 'mid' : 'low'))
        return { ...hit, cutoff: cut, level, passes: cut == null ? null : v >= cut, sampleType: t.sampleType }
      },
      tassColor(level){
        return ({ pass: '#15803d', mid: '#d97706', low: '#94a3b8', none: '#1e6b97' })[level] || '#1e6b97'
      },
      // Per-sample overlay summary (for the marker row under the plot).
      tassSampleSummary(sample){
        const t = this.tassData && this.tassData[sample]
        if (!t || !t.scores || !Object.keys(t.scores).length) return null
        const cut = this.tassCutoff(sample)
        const groups = t.groups || []
        const passing = cut == null ? null : groups.filter((g) => (Number(g.tass) || 0) >= cut).length
        const best = groups.slice().sort((a, b) => (b.tass || 0) - (a.tass || 0))[0]
        return { cut, passing, groups: groups.length, best, sampleType: t.sampleType, updatedAt: t.updatedAt, alignedReads: t.alignedReads, totalReads: t.totalReads }
      },
      // TASS block for the cell tooltip.
      tassTipHtml(d){
        const t = this.tassFor(d.name, d.taxid)
        if (!t) {
          const sum = this.tassActive ? this.tassSampleSummary(d.name) : null
          return sum ? `<div class="mtx-tip-tass mtx-tip-tass--none">TASS: not scored at this level for ${this.$sampleLabel(d.name)} (scores exist for genus/species with ≥ min reads)</div>` : ''
        }
        const v = Number(t.tass) || 0
        const col = this.tassColor(t.level)
        const verdict = t.cutoff == null ? 'no cut-off' : (t.passes ? `passes (≥ ${t.cutoff})` : `below cut-off ${t.cutoff}`)
        const cutMark = t.cutoff == null ? '' : `<i class="cut" style="left:${Math.min(100, t.cutoff)}%"></i>`
        const fmtPct = (x) => x == null ? '—' : `${(100 * x).toFixed(x >= 0.1 ? 0 : 1)}%`
        return `
          <div class="mtx-tip-tass">
            <div class="mtx-tip-tass-h">
              <span>TASS confidence</span>
              <span class="chip" style="background:${col}">${v.toFixed(1)}</span>
            </div>
            <div class="mtx-tip-tass-bar"><span style="width:${Math.min(100, v)}%;background:${col}"></span>${cutMark}</div>
            <div class="mtx-tip-tass-v" style="color:${t.passes === false ? '#cbd5e1' : '#86efac'}">${verdict}${t.cutoff != null ? ` · ${this.tassCutoffMode === 'custom' ? 'custom' : (t.sampleType || 'sample')} cut-off` : ''}</div>
            <table class="mtx-tip-table">
              <tr><td>Aligned reads</td><td>${t.reads != null ? Number(t.reads).toLocaleString() : '—'}</td></tr>
              <tr><td>Coverage</td><td>${fmtPct(t.coverage)}${t.depth != null ? ` · depth ${t.depth}` : ''}</td></tr>
              <tr><td>Mean MAPQ</td><td>${t.mapq != null ? t.mapq : '—'}</td></tr>
              ${t.category ? `<tr><td>Class</td><td>${t.category}</td></tr>` : ''}
              ${t.highCons ? '<tr><td></td><td style="color:#fca5a5;font-weight:700">⚠ high-consequence pathogen</td></tr>' : ''}
            </table>
            <div class="mtx-tip-tass-hint">Click the badge for ${this.$sampleLabel(d.name)}'s full TASS table</div>
          </div>`
      },
      removeTooltip(){
        d3.select(`#${this.tipId()}`).remove()
      },
      // The container only has a real width once its tab pane is visible.
      // While the pane is hidden (Vuetify keeps inactive tabs in the DOM with
      // display:none) getBoundingClientRect().width is 0, and a plot drawn at
      // that point is invisible and never redrawn — which is why new data that
      // arrived while you were on another tab used to require a page reload.
      isVisible(){
        const el = this.$refs.platesDiv
        if (!el) return false
        if (el.offsetParent === null) return false
        return el.getBoundingClientRect().width > 0
      },
      // Redraw when the container goes from hidden (0 width) to visible, i.e.
      // when the user switches back to this tab, so the plot always reflects
      // whatever data arrived while it was hidden.
      observeVisibility(){
        const el = this.$refs.platesDiv
        if (!el || typeof ResizeObserver === 'undefined') return
        // -1 = not measured yet; mounted() owns the very first draw.
        this._lastWidth = -1
        this._ro = new ResizeObserver((entries) => {
          const w = entries[0] ? entries[0].contentRect.width : 0
          const prev = this._lastWidth
          this._lastWidth = w
          // pane hidden (tab switched away): close the floating taxa panel too
          if (w === 0) { this.taxaPanelOpen = false; return }
          // First measurement with nothing deferred: mounted() draws it.
          if (prev === -1 && !this._pendingPlot) return
          // Replot when the pane becomes visible again, or when a draw was
          // deferred because it was hidden. Plain resizes are handled by the
          // debounced window resize listener.
          if (prev <= 0 || this._pendingPlot){
            this._pendingPlot = false
            this.makePlot()
          }
        })
        this._ro.observe(el)
      },
      // Hovering a parent legend row spotlights that group in the heatmap:
      // its band brightens and all cells outside the group fade back.
      highlightParent(src){
        const svg = this.plotSvg()
        if (svg.empty() || !src) return
        const keyOf = (d) => this.isDrilledToSpecies ? (d && d.source) : (d && d.top)
        svg.selectAll('g.nodestop2').style('opacity', (d) => (d && keyOf(d) === src) ? 1 : 0.15)
        const sel = src
        svg.selectAll('rect.mtx-band').style('opacity', function(){
          return d3.select(this).attr('data-src') === sel ? 0.34 : 0.04
        })
        svg.selectAll('rect.mtx-band-accent').style('opacity', function(){
          return d3.select(this).attr('data-src') === sel ? 1 : 0.18
        })
      },
      clearParentHighlight(){
        const svg = this.plotSvg()
        if (svg.empty()) return
        // restore the TASS dimming (if any) rather than full opacity
        svg.selectAll('g.nodestop2').style('opacity', (d) => this._tassOpacity ? this._tassOpacity(d) : 1)
        svg.selectAll('rect.mtx-band').style('opacity', 0.12)
        svg.selectAll('rect.mtx-band-accent').style('opacity', 0.7)
      },
      toggleTaxaPanel(e){
        if (this.taxaPanelOpen) { this.taxaPanelOpen = false; return }
        const el = e && e.currentTarget
        if (el && el.getBoundingClientRect) {
          const r = el.getBoundingClientRect()
          this.taxaPanelAnchor = { x: r.right, y: r.bottom }
        }
        this.taxaPanelOpen = true
      },
      setTaxaFilter(v){
        this.$set(this.taxaFilters, this.taxaViewKey, v || blankTaxaFilter())
        this.makePlot()
      },
      clearDrill(){
        if (!this.isDrilledToSpecies) {
          return
        }
        this.drillTarget = null
        this.makePlot()
      },
      selectMetric(row, sampleTotal){
        if (!row) {
          return 0
        }
        if (this.valueAttr.value === 'num_fragments_assigned_fraction') {
          return sampleTotal > 0 ? row.num_fragments_assigned / sampleTotal : 0
        }
        if (this.valueAttr.value === 'num_fragments_clade_fraction') {
          return sampleTotal > 0 ? row.num_fragments_clade / sampleTotal : 0
        }
        return Number(row[this.valueAttr.value]) || 0
      },
      drillIntoGenus(name){
        if (this.selectedAttribute !== 'G' || !name) {
          return
        }
        this.drillTarget = name
        this.makePlot()
      },
      getText(d){
        const $this = this
        
        return ($this.selectedNameAttr ? ( $this.selectedNameAttr == 'default (scientific name)' ? 
          d.target : ( d.objfull && d.objfull[$this.selectedNameAttr] && d.objfull[$this.selectedNameAttr].length >0 ? 
            d.objfull[$this.selectedNameAttr][0] : d.target )   ) 
          : d.target )

      },
      makePlot(){
        let div = this.plotDiv()
        if (div.empty()) return
        // Hidden tab: defer. The ResizeObserver replots as soon as the pane is
        // shown, so data that lands while the user is on another tab renders on
        // the way back in instead of waiting for a browser refresh.
        if (!this.isVisible()){
          this._pendingPlot = true
          return
        }
        this._pendingPlot = false
        div.selectAll('svg').remove()
        this.removeTooltip()
        this.parentLegend = []
        this.parseddata = {}
        if (!this.inputdata || Object.keys(this.inputdata).length === 0) {
          return
        }
        let samplenames = Object.keys(this.inputdata)

        // taxid -> row map per sample, used to walk the full lineage on hover
        this.lineageMaps = {}
        for (const [sn, rows] of Object.entries(this.inputdata)) {
          const m = {}
          ;(rows || []).forEach((r) => { if (r) m[String(r.taxid)] = r })
          this.lineageMaps[sn] = m
        }

        // TASS "passing taxa only": taxids at/above the cut-off in ANY sample
        let tassPass = null
        if (this.tassActive && this.tassOnlyPassing) {
          tassPass = new Set()
          for (const [sn, t] of Object.entries(this.tassData || {})) {
            if (!t || !t.scores) continue
            const cut = this.tassCutoff(sn)
            for (const [taxid, sc] of Object.entries(t.scores)) {
              if (cut == null || (Number(sc.tass) || 0) >= cut) tassPass.add(String(taxid))
            }
          }
        }
        let tops = []
        const taxaF = this.currentTaxaFilter
        const taxaCat = {}
        for (let [samplename, sample] of Object.entries(this.inputdata)){
          if (sample){
            let data = sample.filter((f)=>{
              if (!f || f.taxid === -1) {
                return false
              }
              if (tassPass && !tassPass.has(String(f.taxid))) {
                return false
              }
              if (this.isDrilledToSpecies) {
                return f.rank_code === 'S' && f.source === this.drillTarget
              }
              return f.rank_code === this.selectedAttribute
            })
            this.fullsize[samplename] = d3.sum(sample,(d)=>{
                return d.num_fragments_assigned
            })
            
            
            let testdata = d3.rollups(
              data,
              (rows) => {
                const first = rows[0] || {}
                return {
                  value: d3.sum(rows, (r) => this.selectMetric(r, this.fullsize[samplename])),
                  reads: d3.sum(rows, (r) => Number(r.num_fragments_clade) || 0),
                  row: first
                }
              },
              (d) => d.target
            )
            let sorted = testdata
              .map(([label, payload]) => ({
                top: label,
                abu: payload.value,
                rank: payload.row.rank_code,
                source: payload.row.source,
                taxid: payload.row.taxid,
                reads: payload.reads
              }))
              .sort((a, b) => b.abu - a.abu)
            // catalogue of every taxon in this view (for the show / hide panel)
            sorted.forEach((t) => {
              const c = taxaCat[t.top] || (taxaCat[t.top] = { name: t.top, source: t.source || '', reads: 0, samples: 0, onPlot: false })
              c.reads += t.reads || 0
              c.samples += 1
            })
            // Show / hide: hidden taxa are dropped *before* Top N (so the next
            // taxa move up); pinned taxa are added on top of Top N. In
            // "hide all" mode only the picked taxa are drawn, Top N ignored.
            const visible = sorted.filter((t) => taxaF.hideAll ? !!taxaF.shown[t.top] : !taxaF.hidden[t.top])
            const top_n = taxaF.hideAll ? visible.length : (Number(this.top_n) || 0)
            const picked = visible.slice(0, top_n)
            if (!taxaF.hideAll) visible.slice(top_n).forEach((t) => { if (taxaF.shown[t.top]) picked.push(t) })
            this.parseddata[samplename] = visible
            if (picked.length > 0){
              picked.forEach((t) => {
                if (isFinite(t.abu)){
                  tops.push({
                    name: samplename,
                    top: t.top,
                    abu: t.abu,
                    rank: t.rank,
                    source: t.source,
                    taxid: t.taxid
                  })
                }
              })
            } else {
              // tops.push({
              //   name: samplename,
              //   top: "Nothing",
              //   abu: 0
              // })
            }            
          }
        }
        const $this = this
        let unique_taxids = [ ... new Set(tops.filter((f)=>{
          return f.top && f.top !== 'Nothing'
        }).map((f)=> f.top))]
        const onPlot = new Set(unique_taxids)
        this.taxaCatalog = Object.values(taxaCat).map((c) => ({ ...c, onPlot: onPlot.has(c.name) }))

        // --- colour key = the taxon at the *currently selected* rank. Each row
        // normally IS a taxon at that rank, so every distinct taxon gets its own
        // colour (e.g. 3 kingdoms shown -> 3 colours). When drilled into a genus
        // (species view) the selected-rank ancestor is the genus (`source`), so
        // every species under it inherits that one colour. Members sharing a
        // colour key are kept contiguous so their band/legend swatch lines up.
        const infoByTaxon = {}
        tops.forEach((t) => {
          if (!t.top || t.top === 'Nothing') return
          if (!infoByTaxon[t.top]) infoByTaxon[t.top] = { source: (t.source || '—'), abu: 0 }
          infoByTaxon[t.top].abu = Math.max(infoByTaxon[t.top].abu, t.abu || 0)
        })
        const colorKeyForName = (name) => $this.isDrilledToSpecies
          ? ((infoByTaxon[name] && infoByTaxon[name].source) || '—')
          : name
        const groupsMap = {}
        unique_taxids.forEach((name) => {
          const key = colorKeyForName(name)
          ;(groupsMap[key] = groupsMap[key] || []).push(name)
        })
        Object.values(groupsMap).forEach((arr) =>
          arr.sort((a, b) => (infoByTaxon[b].abu || 0) - (infoByTaxon[a].abu || 0)))
        const groupOrder = Object.keys(groupsMap).sort((a, b) =>
          (d3.max(groupsMap[b], (n) => infoByTaxon[n].abu) || 0) -
          (d3.max(groupsMap[a], (n) => infoByTaxon[n].abu) || 0))
        const groupSpans = []
        const ordered = []
        groupOrder.forEach((src) => {
          groupSpans.push({ source: src, members: groupsMap[src] })
          groupsMap[src].forEach((n) => ordered.push(n))
        })
        unique_taxids = ordered

        // ---- parent legend: aggregate each parent across the whole run ----
        // Percent metrics → mean of the per-sample parent percentage across all
        // samples (e.g. 10%,20%,0% over 3 samples = 10%). Raw-fragment metrics →
        // the summed read total instead. We aggregate every child at the rank
        // (full parseddata, not just the top-N shown).
        const metricVal = this.valueAttr.value
        const legendIsRaw = metricVal === 'num_fragments_clade' || metricVal === 'num_fragments_assigned'
        const legendIsFraction = metricVal === 'num_fragments_assigned_fraction' || metricVal === 'num_fragments_clade_fraction'
        const pctScale = legendIsFraction ? 100 : 1   // 'value' is already 0–100; fractions are 0–1
        const nSamples = samplenames.length || 1
        const parentAgg = {}
        for (const sn of samplenames) {
          const prows = this.parseddata[sn] || []
          prows.forEach((r) => {
            const key = $this.isDrilledToSpecies ? (r.source || '—') : (r.top || '—')
            parentAgg[key] = (parentAgg[key] || 0) + (Number(r.abu) || 0)
          })
        }
        // Stable, persistent colour assignment: a taxon keeps the same colour
        // across re-renders and when drilled into. The most abundant groups are
        // assigned first so they take the leading palette colours.
        if (!this.taxonColors) this.taxonColors = {}
        const palette = d3.schemeTableau10
          .concat(d3.schemeSet3 || [], d3.schemePaired || [], d3.schemeSet2 || [])
        const parentColor = (key) => {
          if (key == null || key === '—') return '#9bb6cf'
          if (!this.taxonColors[key]) {
            this.taxonColors[key] = palette[Object.keys(this.taxonColors).length % palette.length]
          }
          return this.taxonColors[key]
        }
        groupOrder.forEach((key) => parentColor(key))
        this.parentColorScale = parentColor
        const rankNames = { R: 'Root', D: 'Domain', D1: 'Subdomain', K: 'Kingdom', P: 'Phylum', C: 'Class', O: 'Order', F: 'Family', G: 'Genus', S: 'Species' }
        this.parentLegendTitle = this.isDrilledToSpecies
          ? `Genus ${this.drillTarget}`
          : (rankNames[this.selectedAttribute] || this.selectedAttribute)
        this.parentLegend = groupOrder
          .filter((src) => src && src !== '—')
          .map((src) => {
            const raw = parentAgg[src] || 0
            const val = legendIsRaw ? raw : (raw * pctScale) / nSamples
            return {
              source: src,
              value: val,
              display: legendIsRaw ? Math.round(val).toLocaleString() : `${val.toFixed(2)}%`,
              color: parentColor(src)
            }
          })
        this.parentLegendUnit = legendIsRaw ? 'total reads across run' : 'mean % across samples'

        if (!unique_taxids.length || !samplenames.length) {
          const element = div.node()
          const width = element ? element.getBoundingClientRect().width : 700
          const emptyHeight = 180
          this.height = emptyHeight
          let emptySvg = div.append('svg').attr('class', 'mtx-plates-empty')
            .attr('width', '100%')
            .attr('viewBox', `0 0 ${Math.max(300, width)} ${emptyHeight}`)
          emptySvg.append('text')
            .attr('x', Math.max(300, width) / 2)
            .attr('y', emptyHeight / 2)
            .attr('text-anchor', 'middle')
            .attr('fill', '#718096')
            .style('font-size', '14px')
            .text(this.isDrilledToSpecies ? `No species found under genus ${this.drillTarget}.` : (this.taxaFilterActive ? 'Every taxon at this rank is hidden. Use Show / hide… to pick some.' : 'No data available for this rank.'))
          return
        }

        let scalesHeatmap = {}
        let maxBySample = {}
        for (let [samplename, sampledata] of Object.entries(this.parseddata)   ){
          if (samplename && sampledata && sampledata.length){
            const ext = d3.extent(sampledata, (f)=> f.abu)
            const max = Number(ext[1]) || 0
            maxBySample[samplename] = max || 1
            var colorScaleHeatmap = d3.scaleSequential(d3.interpolateBlues)
            .domain([0, max || 1]);
            scalesHeatmap[samplename] = colorScaleHeatmap
          }
        }


        var element = div.node();
        this.width = element.getBoundingClientRect().width;
        function wrap(text, width) {
          text.each(function() {
            
            var text = d3.select(this),
                words = text.text().split(/\s+/).reverse(),
                word,
                line = [],
                lineNumber = 0,
                lineHeight = 1, // ems
                y = text.attr("y"),
                dy = parseFloat(text.attr("dy")),
                tspan = text.text(null).append("tspan").attr("x", 0).attr("y", y).attr("dy", dy + "em")
            
            while (word = words.pop()) {
              line.push(word)
              tspan.text(line.join(" "))
              if (tspan.node().getComputedTextLength() > width) {
                line.pop()
                tspan.text(line.join(" "))
                line = [word]
                tspan = text.append("tspan").attr("x", 0).attr("y", y).attr("dy", `${++lineNumber * lineHeight + dy}em`).text(word)
              }
            }
          })
        }
          // Axes are swapped vs. the original layout: taxa now run down the
          // left (Y) axis, one row per taxon, and samples run across the top
          // (X) axis. So the plot height scales with the number of taxa and the
          // left margin is widened to fit (longer) taxon names; the top margin
          // holds the rotated sample labels.
          this.boxHeight = 26
          var margin = {top: 150, right: 24, bottom: this.tassActive ? 50 : 30, left: 260}
        this.height = this.boxHeight*unique_taxids.length + margin.top + margin.bottom
        div.style("height", `${this.height} px`)

        var width = Math.max(280, this.width - margin.left - margin.right),
              height = Math.max(120, this.height - margin.top - margin.bottom);

        this.margin = margin

        this.boxWidth = Math.max(18, (width / Math.max(1, samplenames.length)))
        
        
        var svgRoot = div.append('svg').attr("class", "mtx-plates-svg")
              .attr("width", "100%")
              .attr("preserveAspectRatio", "xMinYMin meet")
              .attr("viewBox", `0 0 ${this.width} ${height + margin.top + margin.bottom}`)
              .classed("svg-content", true)
              .style("cursor", "default")
        var svg = svgRoot
              .append("g")
              .attr("transform",
                    "translate(" + margin.left + "," + margin.top + ")");
        
        // taxidScale is now the vertical (Y) scale — one band per taxon.
        // sampleScale is now the horizontal (X) scale — one band per sample.
        var taxidScale = d3.scaleBand().domain(unique_taxids).range([0, height]).padding(0.14)
        var sampleScale = d3.scaleBand().domain(samplenames).range([6, Math.max(12, width - 6)]).padding(0.11)
        // Append to <body> (not the plot div) and set positioning inline so it is
        // never affected by scoped CSS, container overflow, or ancestor transforms
        // — it tracks the cursor in viewport coordinates.
        const tooltip = d3.select('body')
          .append('div')
          .attr('id', this.tipId())
          .attr('class', 'mtx-plate-tip')
          .style('position', 'fixed')
          .style('pointer-events', 'none')
          .style('z-index', 99999)
          .style('opacity', 0)

        // Position the (fixed) tooltip right next to the cursor, flipping it away
        // from the right/bottom edges so it never spills off-screen.
        const placeTip = (e) => {
          const pad = 14
          const tnode = tooltip.node()
          const tw = tnode ? tnode.offsetWidth : 220
          const th = tnode ? tnode.offsetHeight : 120
          let x = e.clientX + pad
          let y = e.clientY + pad
          if (x + tw > window.innerWidth - 8) x = e.clientX - tw - pad
          if (y + th > window.innerHeight - 8) y = e.clientY - th - pad
          if (y < 8) y = 8
          if (x < 8) x = 8
          tooltip.style('left', `${x}px`).style('top', `${y}px`)
        }

        // faded parent-group bands (drawn behind the cells), colour-matched to the
        // right-hand parent legend. Names live in the legend, not under the axis,
        // so the labels no longer overlap.
        // Parent-group bands are now horizontal rows (taxa run down the Y axis),
        // each spanning the full plot width, with a thin left accent that ties
        // the band to its swatch in the parent legend.
        const bgLayer = svg.append('g').attr('class', 'mtx-group-bg')
        const _bw = taxidScale.bandwidth()
        const _gap = Math.max(0, taxidScale.step() - _bw)
        groupSpans.forEach((grp) => {
          const ys = grp.members.map((n) => taxidScale(n)).filter((v) => v != null)
          if (!ys.length) return
          const y0 = Math.min(...ys) - _gap / 2
          const y1 = Math.max(...ys) + _bw + _gap / 2
          const c = this.parentColorScale ? this.parentColorScale(grp.source) : '#9bb6cf'
          bgLayer.append('rect')
            .attr('class', 'mtx-band')
            .attr('data-src', grp.source)
            .attr('x', -6).attr('y', y0)
            .attr('width', width + 12).attr('height', Math.max(1, y1 - y0))
            .attr('fill', c).attr('opacity', 0.12)
          // thin left accent ties the band to its legend swatch
          bgLayer.append('rect')
            .attr('class', 'mtx-band-accent')
            .attr('data-src', grp.source)
            .attr('x', -6).attr('y', y0)
            .attr('width', 3).attr('height', Math.max(1, y1 - y0))
            .attr('fill', c).attr('opacity', 0.7)
        })

        const node = svg.selectAll("g.nodestop2")
                        .data(tops)
                        .join("g").attr("class", "nodestop2")
                        .attr('transform', (d) => {
                          return `translate(${sampleScale(d.name) || 0}, ${taxidScale(d.top) || 0})`
                        });



        
        
        
        
        node.append("rect")
          .attr('class', 'mtx-heat-cell')
          .attr("width", Math.max(1, sampleScale.bandwidth()))
          .attr("height", Math.max(1, taxidScale.bandwidth()))
          .attr('rx', 2)
          .attr('ry', 2)
          .style("fill", (d)=>{
            if (!isFinite(d.abu) || d.abu <= 0) return '#f3f6f9'
            // colour by the taxon at the selected rank (its own name normally,
            // or its genus ancestor when drilled into species).
            const key = $this.isDrilledToSpecies ? d.source : d.top
            const taxonColor = $this.parentColorScale ? $this.parentColorScale(key) : null
            if (!taxonColor) {
              // fallback: blue intensity scale
              return scalesHeatmap[d.name] ? scalesHeatmap[d.name](d.abu) : '#f3f6f9'
            }
            // Normalize abu within this sample (0–1) then interpolate white → taxon color
            const max = maxBySample[d.name] || 1
            const t = Math.pow(Math.min(1, d.abu / max), 0.55) // mild gamma so low values are still visible
            return d3.interpolate('#f0f4f8', taxonColor)(t)
          })
          .style('stroke', '#dbe6f1')
          .style('stroke-width', 0.8)
          .style("cursor", (d) => (this.selectedAttribute === 'G' && !this.isDrilledToSpecies && d.rank === 'G') ? 'pointer' : 'default')
          .on('mouseenter', function (e, d) {
            d3.select(this)
              .style('stroke', '#0b5fa4')
              .style('stroke-width', 1.2)
            const isRaw = $this.valueAttr.value === 'num_fragments_clade' || $this.valueAttr.value === 'num_fragments_assigned'
            const valueText = isRaw
              ? Number(d.abu || 0).toLocaleString()
              : `${Number(d.abu || 0).toFixed(3)}%`
            const rankFull = { R: 'Root', D: 'Domain', D1: 'Subdomain', K: 'Kingdom', P: 'Phylum', C: 'Class', O: 'Order', F: 'Family', F1: 'Subfamily', F2: 'Tribe', G: 'Genus', G1: 'Subgenus', S: 'Species', S1: 'Subspecies', U: 'Unclassified' }
            const rankLabel = rankFull[d.rank] || d.rank
            // walk the full lineage (selected rank up to the highest) for this cell
            const lineMap = $this.lineageMaps[d.name] || {}
            const chain = []
            let cur = lineMap[String(d.taxid)]
            let guard = 0
            while (cur && guard++ < 60) {
              if (cur.taxid === -1 || String(cur.taxid) === '-1') break
              chain.push(cur)
              if (cur.parenttaxid == null) break
              cur = lineMap[String(cur.parenttaxid)]
            }
            chain.reverse()
            const lineageHtml = chain.map((r) => {
              const rl = rankFull[r.rank_code] || r.rank_code
              const sel = (String(r.taxid) === String(d.taxid)) ? ' sel' : ''
              return `<div class="mtx-tip-lin${sel}"><span class="r">${rl}</span><span class="n">${$this.getText(r)}</span></div>`
            }).join('')
            tooltip
              .style('opacity', 1)
              .html(`
                <div class="mtx-tip-title">${d.top}</div>
                <table class="mtx-tip-table">
                  <tr><td>Sample</td><td>${$this.$fmtSample(d.name)}</td></tr>
                  <tr><td>Rank</td><td>${rankLabel}</td></tr>
                  <tr><td>Value</td><td>${valueText}</td></tr>
                  <tr><td>Metric</td><td>${$this.valueAttr.name}</td></tr>
                </table>
                ${$this.tassTipHtml(d)}
                ${lineageHtml ? `<div class="mtx-tip-lineage-h">Lineage</div><div class="mtx-tip-lineage">${lineageHtml}</div>` : ''}
              `)
            placeTip(e)
          })
          .on('mousemove', (e) => {
            placeTip(e)
          })
          .on('mouseleave', function () {
            d3.select(this)
              .style('stroke', '#dbe6f1')
              .style('stroke-width', 0.8)
            tooltip.style('opacity', 0)
          })
          .on('click', (e, d) => {
            if (this.selectedAttribute === 'G' && !this.isDrilledToSpecies && d.rank === 'G') {
              this.drillIntoGenus(d.top)
            }
          })
        // ---- TASS overlay -------------------------------------------------
        // badge (score) and/or outline per scored genus/species cell, coloured
        // pass / ≥half / below vs the cut-off; a red corner marks
        // high-consequence pathogens; optional dimming of everything that
        // doesn't pass; and a per-sample marker row under the plot. Badges are
        // clickable (open the sample's TASS table) and share the cell tooltip.
        this._tassOpacity = null
        this.tassViewNote = ''
        if (this.tassActive) {
          const cw = Math.max(1, sampleScale.bandwidth())
          const ch = Math.max(1, taxidScale.bandwidth())
          const tf = (d) => this.tassFor(d.name, d.taxid)
          const scored = node.filter((d) => !!tf(d))
          const scoredSamples = new Set(samplenames.filter((sn) => this.tassSampleSummary(sn)))
          if (scoredSamples.size && scored.empty()) {
            this.tassViewNote = 'No TASS scores at this rank — TASS scores genus and species (switch Rank to Genus or Species, or drill into a genus).'
          }
          const showBadge = this.tassStyle !== 'outline'
          const showOutline = this.tassStyle !== 'badge'
          const cellOf = (el) => d3.select(el.parentNode).select('rect.mtx-heat-cell')   // badge -> its cell <g>
          if (showOutline) {
            scored.append('rect').attr('class', 'mtx-tass-outline')
              .attr('x', 1).attr('y', 1)
              .attr('width', Math.max(1, cw - 2)).attr('height', Math.max(1, ch - 2))
              .attr('rx', 2).attr('fill', 'none')
              .attr('stroke', (d) => this.tassColor(tf(d).level))
              .attr('stroke-width', (d) => tf(d).level === 'pass' ? 2.4 : 1.6)
              .attr('stroke-dasharray', (d) => tf(d).level === 'low' ? '3 2' : null)
              .style('pointer-events', 'none')
          }
          // high-consequence corner flag
          scored.filter((d) => tf(d).highCons).append('path').attr('class', 'mtx-tass-hc')
            .attr('d', `M0,0 L${Math.min(10, cw / 2)},0 L0,${Math.min(10, ch / 2)} Z`)
            .attr('fill', '#dc2626').style('pointer-events', 'none')
          if (showBadge) {
            const wide = cw >= 34
            const bw = wide ? 32 : 0
            const bh = Math.min(17, ch - 4)
            const g = scored.append('g').attr('class', 'mtx-tass-badge')
              .attr('transform', wide ? `translate(${cw - bw - 3}, ${(ch - bh) / 2})` : `translate(${cw - 6}, 6)`)
              .style('cursor', 'pointer')
            if (wide) {
              g.append('rect').attr('width', bw).attr('height', bh).attr('rx', bh / 2)
                .attr('fill', (d) => tf(d).level === 'pass' ? this.tassColor('pass') : '#fff')
                .attr('stroke', (d) => this.tassColor(tf(d).level)).attr('stroke-width', 1.5)
                .style('filter', 'drop-shadow(0 1px 1px rgba(15,28,42,.25))')
              g.append('text').attr('x', bw / 2).attr('y', bh / 2).attr('dy', '0.35em')
                .attr('text-anchor', 'middle').style('font-size', '10.5px').style('font-weight', 800)
                .attr('fill', (d) => tf(d).level === 'pass' ? '#fff' : this.tassColor(tf(d).level))
                .text((d) => Math.round(Number(tf(d).tass) || 0))
            } else {
              g.append('circle').attr('r', 4)
                .attr('fill', (d) => this.tassColor(tf(d).level)).attr('stroke', '#fff').attr('stroke-width', 1.2)
            }
            g.on('mouseenter', function (e) {
                d3.select(this).select('rect,circle').attr('stroke-width', 2.6)
                cellOf(this).dispatch('mouseenter'); placeTip(e)
              })
              .on('mousemove', (e) => placeTip(e))
              .on('mouseleave', function () {
                d3.select(this).select('rect,circle').attr('stroke-width', 1.5)
                cellOf(this).dispatch('mouseleave')
              })
              .on('click', (e, d) => {
                e.stopPropagation()
                tooltip.style('opacity', 0)
                this.$emit('open-tass', { sample: d.name, filter: (tf(d).name || d.top || '') })
              })
          }
          if (this.tassDim) {
            const anyScored = !scored.empty()
            this._tassOpacity = (d) => {
              if (!anyScored || !d || !scoredSamples.has(d.name)) return 1
              const t = tf(d)
              return t && t.passes !== false ? 1 : 0.22
            }
            node.style('opacity', (d) => this._tassOpacity(d))
          }
          // per-sample marker row: passing groups / scored groups, under each column
          const markY = height + 10
          const rowLabel = svg.append('text').attr('class', 'mtx-tass-rowlabel')
            .attr('x', -10).attr('y', markY + 8).attr('dy', '0.35em').attr('text-anchor', 'end')
            .style('font-size', '10px').style('font-weight', 700).style('fill', '#15803d')
            .text('TASS passing')
          rowLabel.append('title').text('Organism groups at/above the TASS cut-off, out of those scored, per sample. Hover for details; click to open the sample\'s TASS table.')
          const marks = svg.selectAll('g.mtx-tass-mark')
            .data(samplenames.filter((sn) => scoredSamples.has(sn)))
            .join('g').attr('class', 'mtx-tass-mark')
            .attr('transform', (sn) => `translate(${(sampleScale(sn) || 0) + cw / 2}, ${markY})`)
            .style('cursor', 'pointer')
          const mw = Math.min(56, Math.max(26, cw - 4))
          marks.append('rect').attr('x', -mw / 2).attr('width', mw).attr('height', 16).attr('rx', 8)
            .attr('fill', (sn) => { const m = this.tassSampleSummary(sn); return m && m.passing ? '#dcfce7' : '#f1f5f9' })
            .attr('stroke', (sn) => { const m = this.tassSampleSummary(sn); return m && m.passing ? '#16a34a' : '#94a3b8' })
          marks.append('text').attr('y', 8).attr('dy', '0.35em').attr('text-anchor', 'middle')
            .style('font-size', '10px').style('font-weight', 700)
            .attr('fill', (sn) => { const m = this.tassSampleSummary(sn); return m && m.passing ? '#14532d' : '#475569' })
            .text((sn) => { const m = this.tassSampleSummary(sn); return m ? (mw >= 40 ? `✓ ${m.passing ?? '–'}/${m.groups}` : `${m.passing ?? '–'}`) : '' })
          const $p = this
          marks.on('mouseenter', function (e, sn) {
              d3.select(this).select('rect').attr('stroke-width', 2)
              const m = $p.tassSampleSummary(sn)
              const ago = m.updatedAt ? `${Math.max(0, Math.round((Date.now() - m.updatedAt) / 60000))} min ago` : '—'
              tooltip.style('opacity', 1).html(`
                <div class="mtx-tip-title">${$p.$fmtSample(sn)}</div>
                <div class="mtx-tip-tass">
                  <div class="mtx-tip-tass-h"><span>TASS summary</span></div>
                  <table class="mtx-tip-table">
                    <tr><td>Passing</td><td><b>${m.passing ?? '—'}</b> of ${m.groups} organism group(s)</td></tr>
                    <tr><td>Cut-off</td><td>${m.cut ?? '—'} (${$p.tassCutoffMode === 'custom' ? 'custom' : (m.sampleType || 'sample') + ' default'})</td></tr>
                    ${m.best ? `<tr><td>Top</td><td>${m.best.name} · ${Number(m.best.tass).toFixed(1)}</td></tr>` : ''}
                    <tr><td>Reads scored</td><td>${m.alignedReads != null ? Number(m.alignedReads).toLocaleString() : '—'}${m.totalReads ? ` of ${Number(m.totalReads).toLocaleString()}` : ''}</td></tr>
                    <tr><td>Updated</td><td>${ago}</td></tr>
                  </table>
                  <div class="mtx-tip-tass-hint">Click for the full TASS table</div>
                </div>`)
              placeTip(e)
            })
            .on('mousemove', (e) => placeTip(e))
            .on('mouseleave', function () { d3.select(this).select('rect').attr('stroke-width', 1); tooltip.style('opacity', 0) })
            .on('click', (e, sn) => { tooltip.style('opacity', 0); this.$emit('open-tass', { sample: sn }) })
        }
        // Truncate sample labels (top axis) by how many sample columns there
        // are, and taxon labels (left axis) by how much room the left margin
        // gives us. Full names are always available via the <title> tooltip.
        const nCols = samplenames.length
        const maxChars = nCols > 34 ? 12 : nCols > 22 ? 16 : nCols > 14 ? 20 : 26
        const truncateTick = (name) => {
          // show the short, readable label (e.g. "barcode01") on the axis; the
          // full "Run / barcode" name is available in the hover <title>.
          const s = `${this.$sampleLabel(name) || ''}`
          return s.length > maxChars ? `${s.slice(0, maxChars - 1)}...` : s
        }
        const maxCharsY = Math.max(10, Math.floor((margin.left - 16) / 7))
        const truncateTickY = (name) => {
          const s = `${name || ''}`
          return s.length > maxCharsY ? `${s.slice(0, maxCharsY - 1)}...` : s
        }

        // ---- X axis: sample names across the top ----
        var x_axis = d3.axisTop()
                      .scale(sampleScale)
                      .tickFormat((d) => truncateTick(d));

        let sizesY = {}
        let x = svg
          .append("g")
          .attr("transform", "translate(0,-14)")
          .attr("class", "xAxisPlate").style("font-size", '1px')
          .call(x_axis)
        x.selectAll('text').style("font-size", 22)
          .style("overflow", "auto")
            .attr("transform", "rotate(-42)")
            .attr('dx', '0.28em')
            .attr('dy', '-1.2em')
            .style("text-anchor", "start")
            .style('fill', '#5a6b7b')

        x.selectAll('.tick text')
          .append('title')
          .text((d) => `${this.$fmtSample(d)}`)

        // Keep top labels single-line; wrapped tspans can spill into the first cell row.
        x.selectAll('text')
          .style("font-size", '1px')
          .each(getSizeX)
          .style("font-size", function(d) {  return Math.min(11, Math.max(9, sizesY[d])) + "px"; })

        // ---- Y axis: taxa down the left side (click a genus to drill in) ----
        var y_axis = d3.axisLeft()
                      .scale(taxidScale)
                      .tickFormat((d) => truncateTickY(d));
        let y = svg
          .append("g")
          .attr("transform",
                    "translate(0,0)")
          .attr("class", "yAxis")
          .style("font-size", '1px')
          .call(y_axis);

          y.selectAll('text') // select all the text elements
          .style("font-size", '9px')
          .style('fill', '#5a6b7b')
          .style("cursor", (this.selectedAttribute === 'G' && !this.isDrilledToSpecies) ? 'pointer' : 'default')

          y.selectAll('.tick text')
            .append('title')
            .text((d) => `${d}`)

          y.selectAll('.tick')
            .on('click', (e, d) => {
              if (this.selectedAttribute === 'G' && !this.isDrilledToSpecies) {
                this.drillIntoGenus(d)
              }
            })

          function getSizeX(d) {

            var bbox = this.getBBox(),
              cbbox = $this.margin.top,
              scale = Math.min(cbbox / Math.max(1, bbox.height), Math.max(16, sampleScale.bandwidth()) / Math.max(1, bbox.width));
            sizesY[d] = scale
            return d
          }

        // Fit the viewBox to the actual rendered content — including the rotated
        // x-axis labels — so nothing runs out of bounds. With width:100% the SVG
        // then scales to the div, and the cells resize with it.
        const rootNode = svgRoot.node()
        if (rootNode) {
          try {
            const bb = rootNode.getBBox()
            if (bb && bb.width) {
              const pad = 10
              rootNode.setAttribute(
                'viewBox',
                `${bb.x - pad} ${bb.y - pad} ${bb.width + pad * 2} ${bb.height + pad * 2}`
              )
            }
          } catch (err) { /* getBBox can throw if detached; ignore */ }
        }
      }
    },
    mounted(){
      this.observeVisibility()
      // Wait a tick so the tab pane has been laid out before we measure it.
      this.$nextTick(() => {
        if (this.inputdata){
          this.makePlot()
        }
      })
      window.addEventListener('resize', this.onResize)
    },
    beforeDestroy(){
      window.removeEventListener('resize', this.onResize)
      clearTimeout(this._rsz)
      if (this._ro){
        this._ro.disconnect()
        this._ro = null
      }
      this.removeTooltip()
    }
  }
</script>

<style scoped>
.mtx-plate-wrap { padding-top: 4px; }
.mtx-plate-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  align-items: flex-end;
  background: linear-gradient(180deg, #f9fcff 0%, #f2f8fd 100%);
  border: 1px solid #dce8f2;
  border-radius: 14px;
  padding: 14px 16px;
  box-shadow: inset 0 1px 0 #ffffff;
}
.mtx-plate-ctrl-wrap { display: flex; flex-direction: column; gap: 5px; }
.mtx-plate-ctrl-label {
  font-size: 10.5px; font-weight: 700; text-transform: uppercase;
  letter-spacing: .05em; color: #5b7a90;
}

.mtx-plate-input { max-width: 220px; min-width: 150px; }
.mtx-plate-input-wide { max-width: 320px; min-width: 200px; }

/* ---- modern pill inputs for the 3 heatmap controls ---- */
.mtx-plate-controls ::v-deep .v-input { font-size: 13px; }
.mtx-plate-controls ::v-deep .v-text-field.v-text-field--solo .v-input__slot,
.mtx-plate-controls ::v-deep .v-text-field--outlined .v-input__slot {
  min-height: 40px !important;
  border-radius: 10px !important;
  background: #fff !important;
  box-shadow: 0 1px 2px rgba(20, 56, 84, 0.06) !important;
  border: 1px solid #d3e0ec !important;
  transition: border-color .15s ease, box-shadow .15s ease;
}
.mtx-plate-controls ::v-deep .v-text-field--outlined fieldset { border: none !important; }
.mtx-plate-controls ::v-deep .v-text-field .v-input__slot:hover {
  border-color: #b6cde2 !important;
}
.mtx-plate-controls ::v-deep .v-input.v-input--is-focused .v-input__slot {
  border-color: #1e6b97 !important;
  box-shadow: 0 0 0 3px rgba(30, 107, 151, 0.15) !important;
}
.mtx-plate-controls ::v-deep .v-text-field__details { margin-top: 4px; }
.mtx-plate-controls ::v-deep .v-messages__message {
  font-size: 10px; color: #93a6b6; line-height: 1.2;
}
.mtx-plate-controls ::v-deep .v-select__selections { color: #274766; font-weight: 500; }
.mtx-plate-controls ::v-deep .v-icon { color: #6f8aa1; }
.mtx-plate-canvas {
  position: relative;
  background: #fff;
  border: 1px solid #e2ebf2;
  border-radius: 12px;
  width: 100%;
  display: flex;
  align-items: stretch;
}
.mtx-plate-plot {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  overflow-y: auto;
}
.mtx-parent-legend {
  flex: 0 0 196px;
  border-left: 1px solid #e7eef5;
  padding: 12px 12px 14px;
  max-height: 520px;
  overflow-y: auto;
  background: #fbfdff;
  border-radius: 0 12px 12px 0;
}
.mtx-parent-legend-title {
  font-size: 11px; font-weight: 800; text-transform: uppercase;
  letter-spacing: .05em; color: #3f5b73;
}
.mtx-parent-legend-sub {
  font-size: 10px; color: #8aa0b3; margin: 1px 0 9px;
}
.mtx-parent-legend ul { list-style: none; margin: 0; padding: 0; }
.mtx-parent-legend li {
  display: flex; align-items: center; gap: 7px;
  padding: 3px 4px; font-size: 12px; color: #33485c;
  border-radius: 5px; cursor: pointer;
}
.mtx-parent-legend li.mtx-pl-row:hover { background: #eef4fb; }
.mtx-pl-swatch { width: 11px; height: 11px; border-radius: 3px; flex: 0 0 auto; }
.mtx-pl-name {
  flex: 1 1 auto; min-width: 0; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap;
}
.mtx-pl-val { flex: 0 0 auto; font-variant-numeric: tabular-nums; color: #5b7a90; font-weight: 600; }

.mtx-tass-ctrl { padding: 6px 10px 8px; border-radius: 12px; border: 1px dashed #b7d3c2; background: #f6fbf8; }
.mtx-tass-ctrl.on { border-style: solid; border-color: #86efac; background: #f0fdf4; box-shadow: 0 0 0 3px rgba(134,239,172,.25); }
.mtx-tass-ctrl-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.mtx-tass-toggle {
  display: inline-flex; align-items: center; gap: 5px; padding: 5px 13px 5px 10px; border-radius: 999px;
  font-size: 13px; font-weight: 800; cursor: pointer; color: #166534;
  background: #fff; border: 1.5px solid #22a06b; transition: background .15s, color .15s;
}
.mtx-tass-toggle .v-icon { color: inherit !important; }
.mtx-tass-toggle:hover { background: #dcfce7; }
.mtx-tass-toggle.on { background: #15803d; color: #fff; border-color: #15803d; }
.mtx-tass-style ::v-deep .v-btn { height: 28px !important; min-width: 34px !important; font-size: 11px; text-transform: none; letter-spacing: 0; }
.mtx-tass-style ::v-deep .v-btn--active { background: #dcfce7 !important; color: #14532d !important; }
.mtx-tass-chip {
  display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px; border-radius: 999px; cursor: pointer;
  font-size: 11.5px; font-weight: 600; color: #3b4f61; background: #fff; border: 1px solid #cbd8e3;
}
.mtx-tass-chip:hover { border-color: #22a06b; }
.mtx-tass-chip.on { background: #15803d; color: #fff; border-color: #15803d; }
.mtx-tass-chip.on .v-icon { color: #fff !important; }
.mtx-tass-cut { margin-top: 6px; }
.mtx-tass-cut-label { font-size: 11px; font-weight: 700; color: #4b6275; text-decoration: underline dotted; cursor: help; }
.mtx-tass-slider { width: 150px; flex: 0 0 150px; }
.mtx-tass-cut-val { font-size: 13px; color: #14532d; min-width: 24px; }
.mtx-tass-legend {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; margin: 8px 0 2px; padding: 7px 12px;
  border: 1px solid #d8efe0; border-radius: 10px; background: #f8fdf9; font-size: 11.5px; color: #3b4f61;
}
.mtx-tass-legend-h { font-weight: 800; color: #14532d; letter-spacing: .04em; text-transform: uppercase; font-size: 10.5px; }
.mtx-tl { display: inline-flex; align-items: center; gap: 6px; }
.mtx-tl .b { font-style: normal; font-size: 10px; font-weight: 800; padding: 0 7px; border-radius: 8px; border: 1.5px solid; line-height: 15px; }
.mtx-tl .b.pass { background: #15803d; border-color: #15803d; color: #fff; }
.mtx-tl .b.mid { background: #fff; border-color: #d97706; color: #d97706; }
.mtx-tl .b.low { background: #fff; border-color: #94a3b8; color: #94a3b8; }
.mtx-tl .hc { width: 0; height: 0; border-top: 9px solid #dc2626; border-right: 9px solid transparent; }
.mtx-tl-dim { color: #7b8fa1; }
.mtx-tass-note { flex-basis: 100%; color: #92400e; }
.mtx-drill-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 2px 10px;
  border: 1px solid #d9e2ec;
  border-radius: 14px;
  background: #f7fafc;
  font-size: 12px;
  color: #334e68;
  margin-top: 2px;
}

.mtx-taxa-btn {
  display: inline-flex; align-items: center; gap: 5px; height: 32px; margin-top: 2px;
  padding: 0 11px 0 8px; border-radius: 8px; cursor: pointer; white-space: nowrap;
  font-size: 13px; font-weight: 600; color: #04527d;
  background: #f3f8fc; border: 1px solid #c6dcec;
}
.mtx-taxa-btn .v-icon { color: #04527d !important; }
.mtx-taxa-btn:hover { background: #e2eef8; }
.mtx-taxa-btn.on { background: #04527d; color: #fff; border-color: #04527d; }
.mtx-taxa-btn.on .v-icon { color: #fff !important; }
.mtx-taxa-badge {
  font-size: 10.5px; font-weight: 700; line-height: 1; padding: 3px 6px; border-radius: 999px;
  background: #b42318; color: #fff;
}
.mtx-taxa-note {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 2px 0 6px;
  padding: 4px 10px; border-radius: 8px; font-size: 12px; color: #5b2020;
  background: #fff6f5; border: 1px solid #f1cfca;
}
.mtx-taxa-note button {
  font: inherit; font-size: 11px; padding: 1px 8px; border-radius: 5px; cursor: pointer;
  border: 1px solid #cfd8de; background: #fff; color: #04527d;
}
.mtx-taxa-note button:hover { background: #eef5fb; }
.mtx-drill-note {
  font-size: 12px;
  color: #486581;
  margin: 8px 0;
}

.mtx-plate-wrap ::v-deep .xAxisPlate text,
.mtx-plate-wrap ::v-deep .yAxis text {
  font-family: "Helvetica Neue", Helvetica, Arial, sans-serif;
}

.mtx-plate-wrap ::v-deep .xAxisPlate .tick line,
.mtx-plate-wrap ::v-deep .xAxisPlate path,
.mtx-plate-wrap ::v-deep .yAxis .tick line,
.mtx-plate-wrap ::v-deep .yAxis path {
  stroke: #d9e3ed;
}

</style>
<style>
/* unscoped so d3-injected tooltip (appended to <body>) is styled */
.mtx-plate-tip {
  position: fixed;
  z-index: 99999;
  pointer-events: none;
  background: rgba(22, 33, 49, 0.97);
  color: #f1f5f9;
  padding: 6px 8px;
  border-radius: 7px;
  font-size: 10.5px;
  line-height: 1.3;
  box-shadow: 0 6px 16px rgba(5,12,22,.4);
  max-width: 250px;
}
.mtx-tip-title {
  font-weight: 700;
  font-size: 11.5px;
  margin-bottom: 3px;
  color: #fff;
}
.mtx-tip-table {
  border-collapse: collapse;
  font-size: 10.5px;
}
.mtx-tip-table td {
  padding: 0 7px 0 0;
}
.mtx-tip-table td:first-child {
  color: #94a3b8;
  font-weight: 600;
}
.mtx-tip-lineage-h {
  margin-top: 4px;
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: .05em;
  color: #94a3b8;
  font-weight: 700;
}
.mtx-tip-lineage {
  margin-top: 2px;
  border-left: 2px solid #3b4a5f;
  padding-left: 6px;
}
.mtx-tip-lin {
  display: flex;
  gap: 6px;
  align-items: baseline;
  padding: 0;
}
.mtx-tip-lin .r {
  color: #8aa0b6;
  font-size: 9.5px;
  min-width: 52px;
  flex: 0 0 auto;
}
.mtx-tip-lin .n { color: #e2e8f0; }
.mtx-tip-tass { margin-top: 8px; padding-top: 7px; border-top: 1px solid rgba(255,255,255,.14); }
.mtx-tip-tass--none { color: #94a3b8; font-size: 11px; }
.mtx-tip-tass-h { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 10.5px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: #a7f3d0; }
.mtx-tip-tass-h .chip { color: #fff; font-size: 12px; letter-spacing: 0; padding: 0 8px; border-radius: 9px; line-height: 18px; }
.mtx-tip-tass-bar { position: relative; height: 7px; margin: 6px 0 4px; background: rgba(255,255,255,.14); border-radius: 4px; }
.mtx-tip-tass-bar span { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 4px; }
.mtx-tip-tass-bar .cut { position: absolute; top: -3px; bottom: -3px; width: 2px; margin-left: -1px; background: #fde68a; }
.mtx-tip-tass-v { font-size: 11px; font-weight: 700; margin-bottom: 3px; }
.mtx-tip-tass-hint { margin-top: 5px; font-size: 10.5px; color: #93c5fd; }
.mtx-tip-lin.sel .n { color: #7fd1ff; font-weight: 700; }
</style>
