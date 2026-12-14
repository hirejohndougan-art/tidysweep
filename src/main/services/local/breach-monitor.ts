/**
 * Local breach monitor.
 *
 * Replaces the hosted Cloud breach monitor. Monitored addresses and results
 * live only on this computer. Lookups go straight from the app to:
 *   • XposedOrNot (free, no key) — default, or
 *   • Have I Been Pwned v3 — when the user adds their own API key.
 */
import { app } from 'electron'
import { join } from 'path'
import { readFile, writeFile, mkdir, rename } from 'fs/promises'
import { getSettings } from '../settings-store'
import { logError } from '../logger'
import type {
  BreachAcknowledgeResult,
  BreachEntry,
  BreachMonitorResult,
  MonitoredEmail
} from '../../../shared/types'

export const BREACH_EMAIL_LIMIT = 10
const RECHECK_AFTER_MS = 24 * 60 * 60 * 1000
const USER_AGENT = 'WindowsTidyAndSweep-BreachMonitor'
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/

interface StoreFile {
  version: 1
  emails: MonitoredEmail[]
}

function storePath(): string {
  return join(app.getPath('userData'), 'breach-monitor.json')
}

async function load(): Promise<StoreFile> {
  try {
    const parsed = JSON.parse(await readFile(storePath(), 'utf8')) as StoreFile
    if (parsed?.version === 1 && Array.isArray(parsed.emails)) return parsed
  } catch {
    /* first run */
  }
  return { version: 1, emails: [] }
}

async function save(s: StoreFile): Promise<void> {
  const p = storePath()
  await mkdir(join(p, '..'), { recursive: true })
  await writeFile(`${p}.tmp`, JSON.stringify(s, null, 2), 'utf8')
  await rename(`${p}.tmp`, p)
}

/** Stable id the renderer uses to acknowledge a breach. */
export function breachKey(email: string, name: string): string {
  return `${email.toLowerCase()}|${name}`
}

// ─── Parsers (pure, unit tested) ────────────────────────────

export function parseXposedOrNot(body: unknown): BreachEntry[] {
  const details = (body as { ExposedBreaches?: { breaches_details?: unknown[] } | null })
    ?.ExposedBreaches?.breaches_details
  if (!Array.isArray(details)) return []
  return details
    .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object')
    .filter((d) => typeof d.breach === 'string')
    .map((d) => ({
      name: String(d.breach),
      title: String(d.breach),
      domain: typeof d.domain === 'string' ? d.domain : '',
      breachDate: d.xposed_date != null ? String(d.xposed_date) : '',
      dataClasses:
        typeof d.xposed_data === 'string'
          ? d.xposed_data
              .split(';')
              .map((x) => x.trim())
              .filter(Boolean)
          : [],
      pwnCount:
        typeof d.xposed_records === 'number' ? d.xposed_records : Number(d.xposed_records) || 0,
      isVerified: d.verified === 'Yes' || d.verified === true,
      isSensitive: false,
      acknowledgedAt: null
    }))
}

export function parseHibp(body: unknown): BreachEntry[] {
  if (!Array.isArray(body)) return []
  return body
    .filter((b): b is Record<string, unknown> => !!b && typeof b === 'object')
    .filter((b) => typeof b.Name === 'string')
    .map((b) => ({
      name: String(b.Name),
      title: typeof b.Title === 'string' ? b.Title : String(b.Name),
      domain: typeof b.Domain === 'string' ? b.Domain : '',
      breachDate: typeof b.BreachDate === 'string' ? b.BreachDate : '',
      dataClasses: Array.isArray(b.DataClasses)
        ? b.DataClasses.filter((x): x is string => typeof x === 'string')
        : [],
      pwnCount: typeof b.PwnCount === 'number' ? b.PwnCount : 0,
      isVerified: b.IsVerified === true,
      isSensitive: b.IsSensitive === true,
      acknowledgedAt: null
    }))
}

// ─── Lookups ────────────────────────────────────────────────

async function getJson(
  url: string,
  headers: Record<string, string>
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  try {
    const res = await fetch(url, { headers, signal: controller.signal })
    if (res.status === 404) return { status: 404, body: null }
    if (res.status === 429) throw new Error('Breach service rate limit reached — try again later.')
    if (res.status === 401) throw new Error('Have I Been Pwned rejected the API key.')
    if (!res.ok) throw new Error(`Breach service error (HTTP ${res.status})`)
    return { status: res.status, body: await res.json() }
  } finally {
    clearTimeout(timer)
  }
}

export async function lookupBreaches(email: string): Promise<BreachEntry[]> {
  const hibpKey = getSettings().localSecurity.hibpApiKey
  if (hibpKey) {
    const { body } = await getJson(
      `https://haveibeenpwned.com/api/v3/breachedaccount/${encodeURIComponent(email)}?truncateResponse=false`,
      { 'hibp-api-key': hibpKey, 'user-agent': USER_AGENT, Accept: 'application/json' }
    )
    return parseHibp(body)
  }
  const { body } = await getJson(
    `https://api.xposedornot.com/v1/breach-analytics?email=${encodeURIComponent(email)}`,
    { Accept: 'application/json', 'user-agent': USER_AGENT }
  )
  return parseXposedOrNot(body)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Merge fresh results, keeping earlier acknowledgements. */
function mergeResults(prev: MonitoredEmail, fresh: BreachEntry[]): MonitoredEmail {
  const acked = new Map(prev.breaches.map((b) => [b.name, b.acknowledgedAt]))
  return {
    ...prev,
    lastCheckedAt: new Date().toISOString(),
    fresh: fresh.some((b) => !acked.has(b.name)),
    breaches: fresh.map((b) => ({ ...b, acknowledgedAt: acked.get(b.name) ?? null }))
  }
}

async function check(store: StoreFile, emails: string[]): Promise<void> {
  let first = true
  for (const email of emails) {
    const i = store.emails.findIndex((e) => e.email === email)
    if (i < 0) continue
    if (!first) await sleep(1_600) // stay inside per-second limits of both services
    first = false
    try {
      store.emails[i] = mergeResults(store.emails[i], await lookupBreaches(email))
    } catch (err) {
      logError(`Breach lookup failed for an address`, err)
      throw err
    }
  }
}

function result(store: StoreFile): BreachMonitorResult {
  return { emails: store.emails, limit: BREACH_EMAIL_LIMIT, usage: store.emails.length }
}

let busy: Promise<unknown> = Promise.resolve()
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = busy.then(work, work)
  busy = next.catch(() => {})
  return next
}

export function getBreachMonitorLocal(): Promise<BreachMonitorResult> {
  return serial(async () => {
    const store = await load()
    const due = store.emails
      .filter(
        (e) =>
          !e.monitoringPaused &&
          (!e.lastCheckedAt || Date.now() - Date.parse(e.lastCheckedAt) > RECHECK_AFTER_MS)
      )
      .map((e) => e.email)
    if (due.length) {
      try {
        await check(store, due)
      } catch {
        /* keep showing last known results */
      }
      await save(store)
    }
    return result(store)
  })
}

export function addBreachMonitorEmailsLocal(emails: string[]): Promise<BreachMonitorResult> {
  return serial(async () => {
    const store = await load()
    const added: string[] = []
    for (const raw of emails) {
      const email = raw.trim().toLowerCase()
      if (!EMAIL_RE.test(email)) throw new Error(`Not a valid email address: ${raw}`)
      if (store.emails.some((e) => e.email === email)) continue
      if (store.emails.length >= BREACH_EMAIL_LIMIT)
        throw new Error(`You can monitor up to ${BREACH_EMAIL_LIMIT} addresses.`)
      store.emails.push({
        email,
        lastCheckedAt: null,
        fresh: false,
        monitoringPaused: false,
        breaches: []
      })
      added.push(email)
    }
    await save(store)
    await check(store, added)
    await save(store)
    return result(store)
  })
}

export function removeBreachMonitorEmailLocal(email: string): Promise<void> {
  return serial(async () => {
    const store = await load()
    store.emails = store.emails.filter((e) => e.email !== email.toLowerCase())
    await save(store)
  })
}

/**
 * Acknowledge breaches. Accepts either "email|BreachName" keys or bare breach
 * names (which then apply to every address).
 */
export function acknowledgeBreachesLocal(ids: string[]): Promise<BreachAcknowledgeResult> {
  return serial(async () => {
    const store = await load()
    const wanted = new Set(ids)
    const now = new Date().toISOString()
    let acknowledged = 0
    for (const e of store.emails) {
      for (const b of e.breaches) {
        if (b.acknowledgedAt) continue
        if (wanted.has(breachKey(e.email, b.name)) || wanted.has(b.name)) {
          b.acknowledgedAt = now
          acknowledged++
        }
      }
      e.fresh = e.breaches.some((b) => !b.acknowledgedAt)
    }
    await save(store)
    return { status: 'ok', acknowledged }
  })
}
