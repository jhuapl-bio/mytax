<template>
  <v-tooltip bottom :disabled="!tooltip" max-width="360">
    <template v-slot:activator="{ on, attrs }">
      <span class="rsw" v-bind="attrs" v-on="on">
        <!-- Running: indeterminate spinner (dark blue). -->
        <v-progress-circular
          v-if="state === 'running'"
          indeterminate
          :size="size"
          :width="width"
          color="blue darken-3"
        />
        <!-- Queued, nothing in flight yet: ring at the completion share (dark blue). -->
        <v-progress-circular
          v-else-if="state === 'queued'"
          :value="status.percent || 0"
          :rotate="-90"
          :size="size"
          :width="width"
          color="blue darken-2"
        />
        <!-- All jobs failed, or the database/reference is missing/incomplete. -->
        <v-icon v-else-if="state === 'error'" :size="size" color="red darken-1">
          mdi-alert-circle
        </v-icon>
        <!-- Finished, but some jobs failed (or TASS failed). -->
        <v-icon v-else-if="state === 'partial'" :size="size" color="orange lighten-1">
          mdi-alert-circle-outline
        </v-icon>
        <v-icon v-else-if="state === 'done'" :size="size" color="green darken-1">
          mdi-check-circle
        </v-icon>
        <v-icon v-else :size="size" color="grey lighten-1">
          mdi-circle-outline
        </v-icon>
      </span>
    </template>
    <div class="rsw-tip">
      <div>{{ tooltip }}</div>
      <div v-for="(m, i) in details" :key="i" class="rsw-tip-line">• {{ m }}</div>
    </div>
  </v-tooltip>
</template>

<script>
// Small status indicator for a single run, driven by the scheduler's
// per-run summary (queueBoardAll.runs[]). Because the classification queue is
// shared across every run, this is what makes work on a NON-selected run
// visible in the run dropdown instead of silently invisible until you switch.
export default {
  name: 'RunStatusWheel',
  props: {
    // { running, pending, done, failed, total, percent }
    status: {
      type: Object,
      default: () => ({ running: 0, pending: 0, done: 0, failed: 0, total: 0, percent: 0 })
    },
    size: { type: Number, default: 18 },
    width: { type: Number, default: 2 },
    // Set false to render bare (e.g. inside an already-tooltipped row).
    showTooltip: { type: Boolean, default: true }
  },
  computed: {
    s () {
      return this.status || {}
    },
    o () {
      return this.s.outcome || null
    },
    state () {
      if ((this.s.running || 0) > 0) return 'running'
      if ((this.s.pending || 0) > 0) return 'queued'
      const o = this.o
      if (o) {
        const settled = (o.files || 0) - (o.cancelled || 0)
        if (o.dbIssues > 0) return 'error'
        if ((o.failed || 0) > 0 && o.failed >= settled) return 'error'
        if ((o.failed || 0) > 0 || (o.tassErrors || 0) > 0) return 'partial'
        if ((o.done || 0) > 0) return 'done'
        return 'idle'
      }
      if ((this.s.failed || 0) > 0) return 'error'
      if ((this.s.total || 0) > 0) return 'done'
      return 'idle'
    },
    details () {
      if (!this.showTooltip || !this.o) return []
      const lines = (this.o.issues || []).slice(0, 5)
      if (this.o.lastError && (this.state === 'error' || this.state === 'partial')) lines.push(this.o.lastError)
      return lines
    },
    tooltip () {
      if (!this.showTooltip) return ''
      const s = this.s
      const o = this.o || {}
      const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`
      switch (this.state) {
        case 'running':
          return `${n(s.running, 'job')} classifying now` + (s.pending ? `, ${s.pending} queued` : '')
        case 'queued':
          return `${n(s.pending, 'job')} queued (${s.percent || 0}% of this run done)`
        case 'error':
          if (o.dbIssues) return `Database problem for ${n(o.dbIssues, 'sample')}` + (o.failed ? ` · ${o.failed} job(s) failed` : '')
          if (o.files) return `All ${n(o.failed, 'job')} failed`
          return `${n(s.failed, 'job')} failed`
        case 'partial':
          if (o.failed) return `Finished with errors: ${o.failed} of ${n(o.files, 'file')} failed in ${n(o.failedSamples, 'sample')}` +
            (o.tassErrors ? ` · TASS failed for ${n(o.tassErrors, 'sample')}` : '')
          return `Finished · TASS failed for ${n(o.tassErrors, 'sample')}`
        case 'done':
          if (o.files) return `All done · ${o.done} of ${n(o.files, 'file')} across ${n(o.samples, 'sample')}`
          return `All ${n(s.total, 'job')} finished`
        default:
          if (o.samples) return `Idle · ${n(o.samples, 'sample')}, nothing classified yet`
          return 'Idle — no jobs queued for this run'
      }
    }
  }
}
</script>

<style scoped>
.rsw-tip { font-size: 12px; line-height: 1.35; }
.rsw-tip-line { opacity: 0.9; word-break: break-word; }
.rsw {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
}
</style>
