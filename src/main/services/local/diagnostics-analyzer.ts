/**
 * Local performance-diagnostics analysis.
 *
 * Replaces the hosted Cloud Pro AI analysis. A built-in rules engine always
 * runs on this computer. Optionally, the user can ask a language model of
 * their choice to write the report instead:
 *   • a local Ollama model (nothing leaves the machine), or
 *   • their own Anthropic or OpenAI-compatible API key.
 * Model output is validated against the same report schema the UI already
 * renders; anything invalid falls back to the rules report.
 */
import { getSettings } from '../settings-store'
import { logError } from '../logger'
import {
  validDiagnosticReport,
  type DiagnosticMetric,
  type DiagnosticRecording,
  type DiagnosticReport,
  type DiagnosticSample
} from '../../../shared/performance-diagnostics'

export const RULES_ANALYZER_VERSION = 'local-rules-1'

type Finding = DiagnosticReport['findings'][number]

interface Window {
  startMs: number
  endMs: number
  samples: DiagnosticSample[]
}

/** Runs of consecutive samples where `pred` holds, at least `minLen` long. */
function runs(
  samples: DiagnosticSample[],
  pred: (s: DiagnosticSample) => boolean,
  minLen: number
): Window[] {
  const out: Window[] = []
  let cur: DiagnosticSample[] = []
  const flush = (): void => {
    if (cur.length >= minLen)
      out.push({ startMs: cur[0].t, endMs: cur[cur.length - 1].t, samples: cur })
    cur = []
  }
  for (const s of samples) {
    if (pred(s)) cur.push(s)
    else flush()
  }
  flush()
  return out
}

const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const seconds = (w: Window): number => Math.max(1, Math.round((w.endMs - w.startMs) / 1000) + 1)
const mb = (b: number): string => `${Math.round(b / (1024 * 1024))} MB`
const gb = (b: number): string => `${(b / 1024 ** 3).toFixed(1)} GB`

/** Process with the highest average share across a window. */
function topProcess(
  w: Window,
  key: 'cpuPercent' | 'memoryBytes'
): { name: string; value: number } | null {
  const totals = new Map<string, number[]>()
  for (const s of w.samples)
    for (const p of s.processes) {
      const v = p[key]
      if (v === null) continue
      const arr = totals.get(p.name) ?? []
      arr.push(v)
      totals.set(p.name, arr)
    }
  let best: { name: string; value: number } | null = null
  for (const [name, vals] of totals) {
    const avg = mean(vals) * (vals.length / w.samples.length) // absent samples count as 0
    if (!best || avg > best.value) best = { name, value: avg }
  }
  return best
}

const evidence = (
  metric: DiagnosticMetric,
  w: Window
): { metric: DiagnosticMetric; startMs: number; endMs: number } => ({
  metric,
  startMs: w.startMs,
  endMs: w.endMs
})

function longest(ws: Window[]): Window | null {
  return ws.reduce<Window | null>(
    (a, b) => (!a || b.endMs - b.startMs > a.endMs - a.startMs ? b : a),
    null
  )
}

/** Deterministic, offline analysis. Pure — unit tested. */
export function analyzeWithRules(r: DiagnosticRecording, now = new Date()): DiagnosticReport {
  const findings: Finding[] = []
  const samples = r.samples
  const hasProcesses = samples.some((s) => s.processes.length > 0)

  // 1. Sustained CPU saturation
  const cpuHot = longest(runs(samples, (s) => (s.cpuPercent ?? 0) >= 85, 5))
  if (cpuHot) {
    const avg = mean(cpuHot.samples.map((s) => s.cpuPercent ?? 0))
    const top = hasProcesses ? topProcess(cpuHot, 'cpuPercent') : null
    const culprit = top && top.value >= 20 ? top : null
    findings.push({
      title: culprit ? `${culprit.name} kept the CPU busy` : 'CPU was saturated',
      confidence: cpuHot.samples.length >= 15 ? 'high' : 'medium',
      observation: `Total CPU stayed at or above 85% for about ${seconds(cpuHot)} seconds (average ${Math.round(avg)}%) on a ${r.system.logicalCores}-thread ${r.system.cpuModel}.${culprit ? ` ${culprit.name} averaged about ${Math.round(culprit.value)}% of the CPU during that time.` : ''}`,
      interpretation: culprit
        ? `${culprit.name} is the most likely reason the computer felt slow here. When the processor has no headroom, everything else has to wait for it.`
        : 'The processor had no spare capacity, so apps and the desktop had to wait. No single recorded process stood out, which points to many busy tasks or work outside the top five processes.',
      nextSteps: culprit
        ? [
            `Check whether ${culprit.name} was doing expected work (an update, a scan, a render) or was stuck.`,
            `Close or restart ${culprit.name}, then record again to compare.`,
            'Look in Startup Manager to stop it launching automatically if you do not need it.'
          ]
        : [
            'Open Task Manager (or Activity Monitor) during the slow moment to see which tasks are busy.',
            'Record again with process names included to identify the cause.',
            'Check for background updates, antivirus scans or indexing.'
          ],
      evidence: [
        evidence('cpuPercent', cpuHot),
        ...(culprit ? [evidence('processCpuPercent', cpuHot)] : [])
      ]
    })
  }

  // 2. Memory pressure
  const memHot = longest(runs(samples, (s) => (s.memoryPercent ?? 0) >= 90, 3))
  if (memHot) {
    const peak = Math.max(...memHot.samples.map((s) => s.memoryPercent ?? 0))
    const top = hasProcesses ? topProcess(memHot, 'memoryBytes') : null
    findings.push({
      title: 'Memory was nearly full',
      confidence: peak >= 95 ? 'high' : 'medium',
      observation: `Memory use was at or above 90% for about ${seconds(memHot)} seconds, peaking at ${Math.round(peak)}% of ${gb(r.system.totalMemoryBytes)}.${top ? ` The largest recorded process was ${top.name} at about ${mb(top.value)}.` : ''}`,
      interpretation:
        'When memory runs out the system starts swapping to disk, which makes switching apps and opening files slow.',
      nextSteps: [
        top
          ? `Close ${top.name} or reduce what it has open (tabs, projects, documents).`
          : 'Close apps you are not using, especially browsers with many tabs.',
        'Check Startup Manager for programs that load at boot and stay resident.',
        `If this happens often, ${gb(r.system.totalMemoryBytes)} of RAM may be too little for your workload.`
      ],
      evidence: [
        evidence('memoryPercent', memHot),
        ...(top ? [evidence('processMemoryBytes', memHot)] : [])
      ]
    })
  }

  // 3. Heavy disk activity
  const DISK_BUSY = 80 * 1024 * 1024
  const io = (s: DiagnosticSample): number =>
    (s.diskReadBytesPerSec ?? 0) + (s.diskWriteBytesPerSec ?? 0)
  const diskHot = longest(runs(samples, (s) => io(s) >= DISK_BUSY, 5))
  if (diskHot) {
    const reads = mean(diskHot.samples.map((s) => s.diskReadBytesPerSec ?? 0))
    const writes = mean(diskHot.samples.map((s) => s.diskWriteBytesPerSec ?? 0))
    const metric: DiagnosticMetric = writes > reads ? 'diskWriteBytesPerSec' : 'diskReadBytesPerSec'
    findings.push({
      title: 'Disk was very busy',
      confidence: 'medium',
      observation: `Disk transfer stayed above ${mb(DISK_BUSY)}/s for about ${seconds(diskHot)} seconds (about ${mb(reads)}/s read and ${mb(writes)}/s written).`,
      interpretation:
        'Sustained disk traffic slows down app launches and file access, especially on hard drives or nearly full SSDs. It often comes from updates, backups, sync clients, antivirus scans or swapping.',
      nextSteps: [
        'Check whether a backup, cloud sync or update was running at that time.',
        'Use the Disk Analyzer to free space if the drive is nearly full.',
        memHot
          ? 'Memory was also nearly full, so some of this is likely swapping. Fix the memory issue first.'
          : 'Run the Cleaner to remove temporary files that sync or indexing tools keep reprocessing.'
      ],
      evidence: [evidence(metric, diskHot)]
    })
  }

  // 4. Process memory growth (possible leak)
  if (hasProcesses && samples.length >= 10) {
    const byName = new Map<string, { t: number; m: number }[]>()
    for (const s of samples)
      for (const p of s.processes)
        if (p.memoryBytes !== null) {
          const arr = byName.get(p.name) ?? []
          arr.push({ t: s.t, m: p.memoryBytes })
          byName.set(p.name, arr)
        }
    let worst: { name: string; from: number; to: number; start: number; end: number } | null = null
    for (const [name, pts] of byName) {
      if (pts.length < samples.length * 0.6) continue
      const third = Math.max(1, Math.floor(pts.length / 3))
      const from = mean(pts.slice(0, third).map((p) => p.m))
      const to = mean(pts.slice(-third).map((p) => p.m))
      if (to - from >= 300 * 1024 * 1024 && to >= from * 1.5) {
        if (!worst || to - from > worst.to - worst.from)
          worst = { name, from, to, start: pts[0].t, end: pts[pts.length - 1].t }
      }
    }
    if (worst) {
      findings.push({
        title: `${worst.name} kept using more memory`,
        confidence: 'low',
        observation: `${worst.name} grew from about ${mb(worst.from)} to ${mb(worst.to)} during the recording.`,
        interpretation:
          'Steady growth can be normal (opening more content) or a sign of a memory leak. Either way it slowly takes memory from other apps.',
        nextSteps: [
          `Restart ${worst.name} and see if the slowdown goes away.`,
          `Update ${worst.name} with the Software Updater. Leaks are often fixed in newer versions.`
        ],
        evidence: [{ metric: 'processMemoryBytes', startMs: worst.start, endMs: worst.end }]
      })
    }
  }

  const limitations = [
    'This report was produced by built-in rules on this computer. It looks for common patterns and may miss unusual causes.'
  ]
  if (!hasProcesses)
    limitations.push('Process names were not recorded, so the report cannot name a specific app.')
  if (samples.length < 10)
    limitations.push('The recording is short. Longer recordings give more reliable results.')
  if (samples.some((s) => s.memoryPercent === null))
    limitations.push('Some memory readings were unavailable.')

  const summary = findings.length
    ? `Found ${findings.length} likely cause${findings.length === 1 ? '' : 's'} of slowness: ${findings.map((f) => f.title.toLowerCase()).join('; ')}.`
    : 'No clear bottleneck was found. CPU, memory and disk all had headroom during this recording. The slowdown may come from the network, the GPU, or a single app waiting on something.'

  return {
    version: 1,
    analyzerVersion: RULES_ANALYZER_VERSION,
    generatedAt: now.toISOString(),
    summary,
    findings: findings.slice(0, 8),
    limitations: limitations.slice(0, 8)
  }
}

// ─── Optional language-model analysis ───────────────────────

export type AiProvider = 'rules' | 'ollama' | 'anthropic' | 'openai'

const DEFAULTS: Record<Exclude<AiProvider, 'rules'>, { endpoint: string; model: string }> = {
  ollama: { endpoint: 'http://127.0.0.1:11434', model: 'llama3.1' },
  anthropic: { endpoint: 'https://api.anthropic.com', model: 'claude-sonnet-5-5' },
  openai: { endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }
}

export function providerLabel(p: AiProvider): string {
  return p === 'ollama'
    ? 'Local Ollama model'
    : p === 'anthropic'
      ? 'Anthropic (your API key)'
      : p === 'openai'
        ? 'OpenAI-compatible (your API key)'
        : 'Built-in rules'
}

function prompt(recording: DiagnosticRecording, rules: DiagnosticReport): string {
  return [
    'You are analysing a short performance recording from a desktop computer to explain why it felt slow.',
    'Reply with ONLY a JSON object matching this TypeScript type, no prose, no code fences:',
    '{"version":1,"analyzerVersion":string,"generatedAt":ISO string,"summary":string(<=1500),"findings":[{"title":string(<=160),"confidence":"low"|"medium"|"high","observation":string(<=1200),"interpretation":string(<=1200),"nextSteps":string[](1-5 items),"evidence":[{"metric":"cpuPercent"|"memoryPercent"|"memoryUsedBytes"|"diskReadBytesPerSec"|"diskWriteBytesPerSec"|"processCpuPercent"|"processMemoryBytes","startMs":int,"endMs":int}](1-5)}](0-8),"limitations":string[](<=8)}',
    `startMs/endMs must be integers between 0 and ${recording.durationMs}. Only claim what the data shows. Plain, non-technical language.`,
    'A rules engine already produced this draft; improve on it, correct it if wrong:',
    JSON.stringify(rules),
    'Recording (t is milliseconds from start):',
    JSON.stringify(recording)
  ].join('\n')
}

function extractJson(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('Model reply contained no JSON')
  return JSON.parse(text.slice(start, end + 1))
}

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120_000)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal
    })
    if (!res.ok) throw new Error(`Model request failed (HTTP ${res.status})`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function askModel(provider: Exclude<AiProvider, 'rules'>, text: string): Promise<string> {
  const s = getSettings().localSecurity
  const endpoint = (s.aiEndpoint || DEFAULTS[provider].endpoint).replace(/\/+$/, '')
  const model = s.aiModel || DEFAULTS[provider].model
  if (provider === 'ollama') {
    const r = (await post(
      `${endpoint}/api/generate`,
      {},
      {
        model,
        prompt: text,
        stream: false,
        format: 'json'
      }
    )) as { response?: string }
    return r.response ?? ''
  }
  if (!s.aiApiKey) throw new Error('Add your API key in Settings to use this provider.')
  if (provider === 'anthropic') {
    const r = (await post(
      `${endpoint}/v1/messages`,
      { 'x-api-key': s.aiApiKey, 'anthropic-version': '2023-06-01' },
      { model, max_tokens: 4000, messages: [{ role: 'user', content: text }] }
    )) as { content?: { type: string; text?: string }[] }
    return (r.content ?? []).map((c) => c.text ?? '').join('')
  }
  const r = (await post(
    `${endpoint}/chat/completions`,
    { Authorization: `Bearer ${s.aiApiKey}` },
    {
      model,
      messages: [{ role: 'user', content: text }],
      response_format: { type: 'json_object' }
    }
  )) as { choices?: { message?: { content?: string } }[] }
  return r.choices?.[0]?.message?.content ?? ''
}

/**
 * Analyse a recording with the configured provider. Always returns a valid
 * report: model failures fall back to the rules report with a note.
 */
export async function analyzeRecording(recording: DiagnosticRecording): Promise<DiagnosticReport> {
  const rules = analyzeWithRules(recording)
  const provider = getSettings().localSecurity.aiProvider
  if (provider === 'rules') return rules
  try {
    const raw = extractJson(await askModel(provider, prompt(recording, rules)))
    const report = {
      ...(raw as object),
      version: 1,
      analyzerVersion:
        `${provider}:${getSettings().localSecurity.aiModel || DEFAULTS[provider].model}`.slice(
          0,
          80
        ),
      generatedAt: new Date().toISOString()
    }
    if (validDiagnosticReport(report, recording.durationMs)) return report
    throw new Error('Model reply did not match the report format')
  } catch (err) {
    logError('Model analysis failed; using built-in rules', err)
    const reason = err instanceof Error ? err.message : String(err)
    return {
      ...rules,
      limitations: [
        `${providerLabel(provider)} could not be used (${reason.slice(0, 200)}), so built-in rules were used instead.`,
        ...rules.limitations
      ].slice(0, 8)
    }
  }
}
