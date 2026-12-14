import { randomUUID } from 'crypto'
import { diagnosticId, diagnosticUpload } from '../../shared/performance-diagnostics'
import type {
  DiagnosticPreview,
  DiagnosticSession,
  DiagnosticSummary
} from '../../shared/performance-diagnostics'
import { diagnosticCapabilities } from './diagnostics-local'
import { analyzeRecording } from './local/diagnostics-analyzer'
import { DiagnosticsRecorder } from './diagnostics-recorder'
import { DiagnosticsStore } from './diagnostics-store'

const FAR_FUTURE = '9999-12-31T00:00:00.000Z'

export class PerformanceDiagnostics {
  readonly recorder: DiagnosticsRecorder
  private initialized: Promise<void> | null = null
  private mutation: Promise<unknown> = Promise.resolve()
  private preview: {
    token: string
    id: string
    body: string
    includeProcesses: boolean
    expires: number
  } | null = null
  constructor(readonly store: DiagnosticsStore) {
    this.recorder = new DiagnosticsRecorder(
      store,
      async () => (await diagnosticCapabilities()).available
    )
  }
  async ready(): Promise<void> {
    if (!this.initialized)
      this.initialized = (async () => {
        for (const row of await this.store.list()) {
          if (row.state === 'recording') {
            const s = await this.store.get(row.id)
            s.state = 'interrupted'
            await this.store.save(s)
          }
        }
      })().catch((e) => {
        this.initialized = null
        throw e
      })
    return this.initialized
  }
  private change<T>(work: () => Promise<T>): Promise<T> {
    const next = this.mutation.then(work, work)
    this.mutation = next.catch(() => {})
    return next
  }
  async status(): Promise<{
    rows: DiagnosticSummary[]
    activeId: string | null
    elapsedMs: number
    error: string | null
  }> {
    await this.ready()
    const active = this.recorder.active
    return {
      rows: await this.store.list(),
      activeId: active?.recording.recordId ?? null,
      elapsedMs: active?.recording.durationMs ?? 0,
      error: this.recorder.error
    }
  }
  async start(seconds: unknown, processes: unknown): Promise<string> {
    await this.ready()
    return this.recorder.start(seconds, processes)
  }
  /** Renderer-facing copy. */
  static expose(s: DiagnosticSession): DiagnosticSession {
    return {
      ...s,
      upload: s.upload
        ? { consentAt: s.upload.consentAt, includeProcesses: s.upload.includeProcesses }
        : null
    }
  }
  async get(id: string): Promise<DiagnosticSession> {
    return PerformanceDiagnostics.expose(await this.load(id))
  }
  private async load(id: string): Promise<DiagnosticSession> {
    await this.ready()
    if (this.recorder.active?.recording.recordId === id)
      return structuredClone(this.recorder.active)
    return this.store.get(id)
  }
  private async saved(id: string): Promise<DiagnosticSession> {
    if (!diagnosticId(id) || this.recorder.active?.recording.recordId === id)
      throw new Error('Stop the recording before changing or sharing it.')
    return this.load(id)
  }
  edit(id: string, value: unknown): Promise<void> {
    return this.change(async () => {
      const v = value as { title?: unknown; notes?: unknown; pinned?: unknown } | null
      if (
        !v ||
        typeof v.title !== 'string' ||
        !v.title.trim() ||
        v.title.length > 120 ||
        typeof v.notes !== 'string' ||
        v.notes.length > 2000 ||
        typeof v.pinned !== 'boolean'
      )
        throw new Error('Invalid recording details')
      const s = await this.saved(id)
      await this.store.save({ ...s, title: v.title.trim(), notes: v.notes, pinned: v.pinned })
    })
  }
  async prepare(id: string, includeProcesses: unknown): Promise<DiagnosticPreview> {
    if (typeof includeProcesses !== 'boolean')
      throw new Error('Choose whether to include process names')
    const s = await this.saved(id)
    if (s.recording.samples.length < 2 || s.recording.durationMs < 1000)
      throw new Error('Record for at least two samples before requesting analysis.')
    const body = JSON.stringify({ recording: diagnosticUpload(s.recording, includeProcesses) })
    this.preview = {
      id,
      body,
      includeProcesses,
      token: randomUUID(),
      expires: Date.now() + 300000
    }
    return {
      token: this.preview.token,
      json: body,
      bytes: Buffer.byteLength(body),
      includeProcesses
    }
  }
  /** Run the analysis on this computer (rules, or the user's own model). */
  upload(token: unknown): Promise<DiagnosticSession> {
    return this.change(async () => {
      const p = this.preview
      this.preview = null
      if (!p || token !== p.token || Date.now() > p.expires)
        throw new Error('Analysis preview expired. Review the recording again.')
      const s = await this.saved(p.id)
      // Analyse exactly what the person reviewed.
      const fresh = JSON.stringify({ recording: diagnosticUpload(s.recording, p.includeProcesses) })
      if (fresh !== p.body) throw new Error('Recording changed. Review it again before analysing.')
      return this.analyze(s, p.includeProcesses)
    })
  }
  private async analyze(
    s: DiagnosticSession,
    includeProcesses: boolean
  ): Promise<DiagnosticSession> {
    const id = s.recording.recordId
    s.upload = { consentAt: new Date().toISOString(), includeProcesses }
    s.cloud = {
      recordId: id,
      status: 'processing',
      report: null,
      errorCode: null,
      expiresAt: FAR_FUTURE
    }
    await this.store.save(s)
    try {
      const report = await analyzeRecording(diagnosticUpload(s.recording, includeProcesses))
      s.cloud = { recordId: id, status: 'complete', report, errorCode: null, expiresAt: FAR_FUTURE }
    } catch (error) {
      s.cloud = {
        recordId: id,
        status: 'failed',
        report: null,
        errorCode: (error instanceof Error ? error.message : 'analysis_failed').slice(0, 80),
        expiresAt: FAR_FUTURE
      }
    }
    await this.store.save(s)
    return PerformanceDiagnostics.expose(s)
  }
  /** Re-run the analysis with the current settings. */
  refresh(id: string): Promise<DiagnosticSession> {
    return this.change(async () => {
      const s = await this.saved(id)
      return this.analyze(s, s.upload?.includeProcesses ?? true)
    })
  }
  /** Discard the analysis report (the recording stays). */
  deleteCloud(id: string): Promise<void> {
    return this.change(async () => {
      const s = await this.saved(id)
      s.cloud = null
      s.upload = null
      await this.store.save(s)
    })
  }
  remove(id: string): Promise<void> {
    return this.change(async () => {
      await this.saved(id)
      await this.store.remove(id)
      if (this.preview?.id === id) this.preview = null
    })
  }
}
