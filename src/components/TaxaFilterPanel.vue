<!--
  TaxaFilterPanel.vue — small floating window for showing / hiding taxa on the
  heatmap (modelled on the MBON "Organisms…" controls).

  The filter it edits is one plain object per heatmap view:
    { hideAll: Boolean, hidden: { name: 1 }, shown: { name: 1 } }
  - default (hideAll false): Top N decides; `hidden` taxa are removed before
    Top N is taken, and `shown` taxa are pinned onto the plot even when they
    fall outside Top N.
  - hideAll true: only the `shown` taxa are drawn (Top N does not apply).

  The panel is appended to <body> while mounted so it floats above the page
  and is not clipped or offset by the transformed tab panes it lives in.
-->
<template>
  <div class="tfp" :style="{ left: pos.x + 'px', top: pos.y + 'px' }" role="dialog" aria-label="Show or hide taxa">
    <div class="tfp-h" @mousedown="dragStart">
      <span class="ttl">Show / hide taxa</span>
      <span class="rk">{{ rankLabel }}</span>
      <button type="button" class="x" title="Close" @mousedown.stop @click="$emit('close')">×</button>
    </div>

    <input ref="q" v-model="q" class="tfp-q" type="text" autocomplete="off"
      :placeholder="'Search ' + items.length.toLocaleString() + ' taxa at ' + rankLabel + '…'" @keydown.enter="onEnter" />

    <div class="tfp-tabs">
      <button type="button" :class="{ on: tab === 'm' }" @click="tab = 'm'">{{ q.trim() ? 'Matches' : 'All' }} <span class="n">{{ matches.length }}</span></button>
      <button type="button" :class="{ on: tab === 'c' }" @click="tab = 'c'">Changed <span class="n">{{ changedNames.length }}</span></button>
      <span class="sp"></span>
      <button type="button" class="g" title="Clear every hide / pin and go back to the plain Top N view" @click="showAll">Show all</button>
      <button type="button" class="g hd" title="Hide every taxon, then pick the ones to show" @click="hideAll">Hide all</button>
    </div>

    <div v-if="tab === 'm' && q.trim() && matches.length > 1" class="tfp-bulk">
      <span>{{ matches.length.toLocaleString() }} matches:</span>
      <button type="button" title="Pin every match onto the heatmap" @click="bulk('show')">Show matches</button>
      <button type="button" class="hd" title="Hide every match" @click="bulk('hide')">Hide matches</button>
      <button type="button" title="Hide everything else and show only these matches" @click="bulk('only')">Only these</button>
    </div>

    <div ref="list" class="tfp-list">
      <div v-for="o in rows" :key="o.name" class="tfp-row"
        :class="{ hid: stateOf(o.name) === 'hide', pin: stateOf(o.name) === 'show' }">
        <div class="tfp-nm">
          <div class="tfp-top">
            <span class="tfp-name" :title="o.name">{{ o.name }}</span>
            <span v-if="o.onPlot" class="tfp-dot" title="Currently drawn on the heatmap"></span>
          </div>
          <div class="tfp-sub">{{ subText(o) }}</div>
        </div>
        <div class="tfp-seg" role="group" :aria-label="o.name">
          <button type="button" data-s="show" :class="{ on: stateOf(o.name) === 'show' }"
            :title="value.hideAll ? 'Show this taxon' : 'Pin onto the heatmap, even outside Top N'" @click="setState(o.name, 'show')">Show</button>
          <button type="button" data-s="hide" :class="{ on: stateOf(o.name) === 'hide' }"
            title="Hide from the heatmap" @click="setState(o.name, 'hide')">Hide</button>
        </div>
        <button type="button" class="tfp-b" :class="{ on: isOnly(o.name) }"
          :title="isOnly(o.name) ? 'Showing only this — click to show all' : 'Show only this taxon'" @click="only(o.name)">Only</button>
      </div>
      <div v-if="!rows.length" class="tfp-note">
        {{ tab === 'c' ? 'Nothing hidden or pinned yet.' : (q.trim() ? 'No taxon matches “' + q.trim() + '”.' : 'No taxa at this rank yet.') }}
      </div>
      <div v-else-if="tab === 'm' && matches.length > rows.length" class="tfp-note">
        {{ q.trim()
          ? 'Showing ' + rows.length + ' of ' + matches.length.toLocaleString() + ' matches — keep typing to narrow.'
          : 'Top ' + rows.length + ' by reads of ' + matches.length.toLocaleString() + ' taxa — type to search them all.' }}
      </div>
    </div>

    <div class="tfp-f">
      <span class="st">{{ statusText }}</span>
    </div>
  </div>
</template>

<script>
const blank = () => ({ hideAll: false, hidden: {}, shown: {} })

export default {
  name: 'TaxaFilterPanel',
  props: {
    // [{ name, source, reads, samples, onPlot }]
    items: { type: Array, default: () => [] },
    value: { type: Object, default: blank },
    rankLabel: { type: String, default: '' },
    sampleCount: { type: Number, default: 0 },
    topN: { type: [Number, String], default: 0 },
    anchor: { type: Object, default: null } // { x, y } viewport point to open near
  },
  data() {
    return { q: '', tab: 'm', pos: { x: 80, y: 120 } }
  },
  computed: {
    byName() {
      const m = {}
      this.items.forEach((o) => { m[o.name] = o })
      return m
    },
    matches() {
      const toks = this.q.trim().toLowerCase().split(/\s+/).filter(Boolean)
      const list = !toks.length ? this.items : this.items.filter((o) => {
        const hay = (o.name + ' ' + (o.source || '')).toLowerCase()
        return toks.every((t) => hay.indexOf(t) !== -1)
      })
      // exact / prefix hits first when searching, then by reads
      const ql = this.q.trim().toLowerCase()
      const score = (o) => {
        if (!ql) return 0
        const n = o.name.toLowerCase()
        return n === ql ? 2 : (n.indexOf(ql) === 0 ? 1 : 0)
      }
      return list.slice().sort((a, b) => score(b) - score(a) || b.reads - a.reads || a.name.localeCompare(b.name))
    },
    changedNames() {
      const v = this.value
      const names = new Set(Object.keys(v.shown || {}))
      if (!v.hideAll) Object.keys(v.hidden || {}).forEach((n) => names.add(n))
      return Array.from(names).sort((a, b) => a.localeCompare(b))
    },
    rows() {
      if (this.tab === 'c') {
        return this.changedNames.map((n) => this.byName[n] || { name: n, source: '', reads: 0, samples: 0, onPlot: false, missing: true })
      }
      return this.matches.slice(0, this.q.trim() ? 200 : 60)
    },
    statusText() {
      const v = this.value
      const nShown = Object.keys(v.shown || {}).length
      const nHidden = Object.keys(v.hidden || {}).length
      if (v.hideAll) {
        return nShown
          ? `Everything else hidden · showing only ${nShown} picked tax${nShown === 1 ? 'on' : 'a'}`
          : 'Everything hidden — click Show on the taxa you want.'
      }
      const parts = []
      if (nHidden) parts.push(`${nHidden} hidden`)
      if (nShown) parts.push(`${nShown} pinned beyond Top N`)
      return parts.length ? `Top ${this.topN} per sample · ${parts.join(' · ')}` : `Top ${this.topN} per sample, nothing hidden.`
    }
  },
  watch: {
    q() { if (this.$refs.list) this.$refs.list.scrollTop = 0; if (this.q.trim()) this.tab = 'm' }
  },
  mounted() {
    document.body.appendChild(this.$el)
    const w = 430
    const a = this.anchor
    const x = a ? a.x - w + 40 : window.innerWidth - w - 24
    const y = a ? a.y + 8 : 120
    this.pos = {
      x: Math.max(8, Math.min(window.innerWidth - w - 8, x)),
      y: Math.max(8, Math.min(window.innerHeight - 200, y))
    }
    // Stays open while you work with the heatmap (like a palette window);
    // close with ×, Esc, the opener button, or by leaving the tab.
    this._esc = (e) => { if (e.key === 'Escape') this.$emit('close') }
    document.addEventListener('keydown', this._esc)
    setTimeout(() => { if (this.$refs.q) this.$refs.q.focus() }, 30)
  },
  beforeDestroy() {
    document.removeEventListener('keydown', this._esc)
    this.dragEnd()
    if (this.$el && this.$el.parentNode) this.$el.parentNode.removeChild(this.$el)
  },
  methods: {
    emit(v) { this.$emit('input', { hideAll: !!v.hideAll, hidden: { ...(v.hidden || {}) }, shown: { ...(v.shown || {}) } }) },
    stateOf(name) {
      const v = this.value
      if (v.shown && v.shown[name]) return 'show'
      if (v.hideAll) return 'hide'
      if (v.hidden && v.hidden[name]) return 'hide'
      return ''
    },
    setState(name, s) {
      const v = { hideAll: this.value.hideAll, hidden: { ...this.value.hidden }, shown: { ...this.value.shown } }
      const cur = this.stateOf(name)
      delete v.hidden[name]
      delete v.shown[name]
      if (cur !== s) {
        if (s === 'show') v.shown[name] = 1
        else if (!v.hideAll) v.hidden[name] = 1
      }
      this.emit(v)
    },
    isOnly(name) {
      const v = this.value
      const s = Object.keys(v.shown || {})
      return v.hideAll && s.length === 1 && s[0] === name
    },
    only(name) {
      this.emit(this.isOnly(name) ? blank() : { hideAll: true, hidden: {}, shown: { [name]: 1 } })
    },
    showAll() { this.emit(blank()) },
    hideAll() { this.emit({ hideAll: true, hidden: {}, shown: {} }) },
    bulk(kind) {
      const names = this.matches.map((o) => o.name)
      const v = { hideAll: this.value.hideAll, hidden: { ...this.value.hidden }, shown: { ...this.value.shown } }
      if (kind === 'only') { this.emit({ hideAll: true, hidden: {}, shown: Object.fromEntries(names.map((n) => [n, 1])) }); return }
      names.forEach((n) => {
        delete v.hidden[n]
        delete v.shown[n]
        if (kind === 'show') v.shown[n] = 1
        else if (!v.hideAll) v.hidden[n] = 1
      })
      this.emit(v)
    },
    // Enter on a search with exactly one match pins / shows it.
    onEnter() {
      if (this.matches.length === 1 && this.stateOf(this.matches[0].name) !== 'show') this.setState(this.matches[0].name, 'show')
    },
    subText(o) {
      if (o.missing) return 'not in the current data at this rank'
      const bits = []
      if (o.source && o.source !== '—') bits.push(o.source)
      bits.push(`${Math.round(o.reads || 0).toLocaleString()} reads`)
      bits.push(`${o.samples}/${this.sampleCount} samples`)
      return bits.join(' · ')
    },
    dragStart(e) {
      if (e.button !== 0) return
      const sx = e.clientX - this.pos.x
      const sy = e.clientY - this.pos.y
      this._mv = (ev) => {
        this.pos = {
          x: Math.max(0, Math.min(window.innerWidth - 60, ev.clientX - sx)),
          y: Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - sy))
        }
      }
      this._up = () => this.dragEnd()
      document.addEventListener('mousemove', this._mv)
      document.addEventListener('mouseup', this._up)
      e.preventDefault()
    },
    dragEnd() {
      if (this._mv) document.removeEventListener('mousemove', this._mv)
      if (this._up) document.removeEventListener('mouseup', this._up)
      this._mv = this._up = null
    }
  }
}
</script>

<style scoped>
.tfp { position: fixed; z-index: 3900; width: 430px; max-width: 94vw; max-height: 78vh; background: #fff; border: 1px solid #cfd8de;
  border-radius: 10px; box-shadow: 0 10px 32px rgba(0, 0, 0, .22); display: flex; flex-direction: column; font-size: 12.5px; color: #1f2d36; }
.tfp-h { display: flex; align-items: center; gap: 6px; padding: 7px 10px; border-bottom: 1px solid #eef1f4; cursor: move; user-select: none;
  background: #f6f9fb; border-radius: 10px 10px 0 0; }
.tfp-h .ttl { font-weight: 650; font-size: 14px; }
.tfp-h .rk { font-size: 11px; color: #56707f; background: #e6eef4; border-radius: 999px; padding: 1px 8px; }
.tfp-h .x { border: 0; background: none; font-size: 20px; line-height: 1; cursor: pointer; color: #56707f; margin-left: auto; }
.tfp-q { margin: 8px 10px 6px; padding: 5px 8px; border: 1px solid #cfd8de; border-radius: 6px; font: inherit; outline: none; }
.tfp-q:focus { border-color: #1e6b97; box-shadow: 0 0 0 2px rgba(30, 107, 151, .15); }
.tfp-tabs { display: flex; align-items: center; gap: 4px; padding: 0 10px 6px; }
.tfp-tabs .sp { flex: 1; }
.tfp-tabs button { font: inherit; font-size: 11px; padding: 2px 9px; border-radius: 999px; border: 1px solid #cfd8de; background: #fff; cursor: pointer; color: #1f2d36; }
.tfp-tabs button.on { background: #04527d; border-color: #04527d; color: #fff; }
.tfp-tabs button .n { opacity: .75; margin-left: 2px; }
.tfp-tabs button.g { border-radius: 5px; background: #f6f8fa; }
.tfp-tabs button.g:hover { background: #eef5fb; }
.tfp-tabs button.hd, .tfp-bulk button.hd { color: #b42318; border-color: #e5a29b; }
.tfp-bulk { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: 0 10px 6px; font-size: 11px; color: #56707f; }
.tfp-bulk button { font: inherit; font-size: 11px; padding: 1px 7px; border-radius: 5px; border: 1px solid #cfd8de; background: #f6f8fa; cursor: pointer; color: #04527d; }
.tfp-bulk button:hover { background: #eef5fb; }
.tfp-list { overflow: auto; border-top: 1px solid #eef1f4; flex: 1 1 auto; min-height: 120px; }
.tfp-row { display: flex; align-items: center; gap: 6px; padding: 5px 10px; border-bottom: 1px solid #f2f4f6; }
.tfp-row:hover { background: #f8fafb; }
.tfp-row.hid .tfp-name { text-decoration: line-through; color: #8a1f1f; }
.tfp-row.pin { background: #f0f8f6; }
.tfp-nm { flex: 1; min-width: 0; }
.tfp-top { display: flex; align-items: center; gap: 5px; min-width: 0; }
.tfp-name { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tfp-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: #1e6b97; }
.tfp-sub { color: #7a8c97; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tfp-seg { display: inline-flex; border: 1px solid #cfd8de; border-radius: 6px; overflow: hidden; flex: none; }
.tfp-seg button { font: inherit; font-size: 11px; padding: 2px 7px; border: 0; background: #fff; color: #44606f; cursor: pointer; }
.tfp-seg button + button { border-left: 1px solid #cfd8de; }
.tfp-seg button.on[data-s=show] { background: #e6f4f1; color: #0f766e; font-weight: 700; }
.tfp-seg button.on[data-s=hide] { background: #b42318; color: #fff; font-weight: 700; }
.tfp-b { font: inherit; font-size: 11px; padding: 2px 7px; border: 1px solid #cfd8de; border-radius: 6px; background: #fff; cursor: pointer; flex: none; color: #04527d; }
.tfp-b:hover { background: #eef5fb; }
.tfp-b.on { background: #04527d; color: #fff; border-color: #04527d; }
.tfp-note { padding: 12px 10px; color: #7a8c97; text-align: center; font-size: 11.5px; }
.tfp-f { padding: 6px 10px; border-top: 1px solid #eef1f4; font-size: 11px; color: #56707f; background: #fbfcfd; border-radius: 0 0 10px 10px; }
</style>
