/**
 * Local threat-feed manager.
 *
 * Replaces the hosted Cloud blacklist with free public feeds that are
 * downloaded straight from their publishers, merged into the existing
 * ThreatBlacklist format, and handed to the threat monitor. Flagged
 * connections are surfaced as desktop notifications instead of being posted
 * to a server.
 */
import { BrowserWindow, Notification } from 'electron'
import { IPC } from '../../../shared/channels'
import { getSettings } from '../settings-store'
import { loadBlacklist, saveBlacklist, validateBlacklist } from '../threat-blacklist-store'
import { threatMonitor } from '../threat-monitor'
import { logError, logInfo } from '../logger'
import type { ThreatBlacklist, ThreatSnapshot } from '../threat-types'

export interface ThreatFeed {
  id: string
  name: string
  url: string
  kind: 'ips' | 'cidrs' | 'hosts' | 'spamhaus-json'
}

/** Free, public feeds. Each is independent: one failing never blocks the rest. */
export const THREAT_FEEDS: ThreatFeed[] = [
  {
    id: 'feodo',
    name: 'abuse.ch Feodo Tracker (botnet C2, recommended)',
    url: 'https://feodotracker.abuse.ch/downloads/ipblocklist_recommended.txt',
    kind: 'ips'
  },
  {
    id: 'spamhaus-drop-v4',
    name: 'Spamhaus DROP (IPv4)',
    url: 'https://www.spamhaus.org/drop/drop_v4.json',
    kind: 'spamhaus-json'
  },
  {
    id: 'spamhaus-drop-v6',
    name: 'Spamhaus DROP (IPv6)',
    url: 'https://www.spamhaus.org/drop/drop_v6.json',
    kind: 'spamhaus-json'
  },
  {
    id: 'urlhaus',
    name: 'abuse.ch URLhaus (malware hosts)',
    url: 'https://urlhaus.abuse.ch/downloads/hostfile/',
    kind: 'hosts'
  }
]

const REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000
const STALE_AFTER_MS = 11 * 60 * 60 * 1000
const FEED_TIMEOUT_MS = 60_000
const MAX_FEED_BYTES = 30 * 1024 * 1024
const NOTIFY_COOLDOWN_MS = 10 * 60 * 1000

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
const IPV6 = /^[0-9a-f:]+$/i
const CIDR = /^[0-9a-f:.]+\/\d{1,3}$/i
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i

export interface ParsedFeed {
  domains: string[]
  ips: string[]
  cidrs: string[]
}

/** Parse one feed body. Pure function — unit tested without network. */
export function parseFeed(kind: ThreatFeed['kind'], body: string): ParsedFeed {
  const out: ParsedFeed = { domains: [], ips: [], cidrs: [] }
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (kind === 'spamhaus-json') {
      try {
        const row = JSON.parse(line) as { cidr?: unknown }
        if (typeof row.cidr === 'string' && CIDR.test(row.cidr)) out.cidrs.push(row.cidr)
      } catch {
        /* metadata or malformed line */
      }
      continue
    }
    const token = line.split(/[\s;,]+/)
    if (kind === 'hosts') {
      // "127.0.0.1 evil.example" — the host is the last field
      const host = (token.length > 1 ? token[1] : token[0]).toLowerCase()
      if (host !== 'localhost' && DOMAIN.test(host)) out.domains.push(host)
      else if (IPV4.test(host)) out.ips.push(host)
      continue
    }
    const value = token[0]
    if (CIDR.test(value)) out.cidrs.push(value)
    else if (IPV4.test(value) || (value.includes(':') && IPV6.test(value))) out.ips.push(value)
  }
  return out
}

export function mergeFeeds(parts: ParsedFeed[], version: string): ThreatBlacklist {
  const domains = new Set<string>()
  const ips = new Set<string>()
  const cidrs = new Set<string>()
  for (const p of parts) {
    p.domains.forEach((d) => domains.add(d))
    p.ips.forEach((i) => ips.add(i))
    p.cidrs.forEach((c) => cidrs.add(c))
  }
  return {
    version,
    updatedAt: new Date().toISOString(),
    domains: [...domains],
    ips: [...ips],
    cidrs: [...cidrs]
  }
}

async function download(url: string): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'follow' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const len = Number(res.headers.get('content-length') ?? 0)
    if (len > MAX_FEED_BYTES) throw new Error('feed too large')
    const text = await res.text()
    if (text.length > MAX_FEED_BYTES) throw new Error('feed too large')
    return text
  } finally {
    clearTimeout(timer)
  }
}

export interface FeedStatus {
  id: string
  name: string
  ok: boolean
  entries: number
  error?: string
}

let lastStatus: FeedStatus[] = []
let refreshTimer: NodeJS.Timeout | null = null
let refreshing: Promise<FeedStatus[]> | null = null
let lastNotifiedAt = 0

export function getFeedStatus(): FeedStatus[] {
  return lastStatus
}

/** Download every feed, merge, save, and reload the monitor. */
export function refreshThreatFeeds(): Promise<FeedStatus[]> {
  if (refreshing) return refreshing
  refreshing = (async () => {
    const parts: ParsedFeed[] = []
    const status: FeedStatus[] = []
    for (const feed of THREAT_FEEDS) {
      try {
        const parsed = parseFeed(feed.kind, await download(feed.url))
        parts.push(parsed)
        status.push({
          id: feed.id,
          name: feed.name,
          ok: true,
          entries: parsed.domains.length + parsed.ips.length + parsed.cidrs.length
        })
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        status.push({ id: feed.id, name: feed.name, ok: false, entries: 0, error })
        logError(`Threat feed ${feed.id} failed`, err)
      }
    }
    lastStatus = status
    if (parts.length === 0) return status
    const merged = validateBlacklist(
      mergeFeeds(parts, `local-${new Date().toISOString().slice(0, 10)}`)
    )
    if (!merged) return status
    saveBlacklist(merged)
    await threatMonitor.reloadBlacklist()
    notifyRenderer()
    logInfo(
      `Threat feeds refreshed: ${merged.domains.length} domains, ${merged.ips.length} IPs, ${merged.cidrs.length} CIDRs`
    )
    return status
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}

function notifyRenderer(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.THREAT_MONITOR_UPDATED, null)
  }
}

function notifyThreat(snapshot: ThreatSnapshot): void {
  notifyRenderer()
  if (!getSettings().localSecurity.threatNotifications) return
  if (!Notification.isSupported()) return
  const now = Date.now()
  if (now - lastNotifiedAt < NOTIFY_COOLDOWN_MS) return
  lastNotifiedAt = now
  const conn = snapshot.flaggedConnections.length
  const dns = snapshot.flaggedDns.length
  const parts: string[] = []
  if (conn) parts.push(`${conn} connection${conn === 1 ? '' : 's'}`)
  if (dns) parts.push(`${dns} DNS lookup${dns === 1 ? '' : 's'}`)
  new Notification({
    title: 'Threat Monitor',
    body: `Flagged ${parts.join(' and ')} to known malicious hosts. Open Threat Monitor for details.`
  }).show()
}

/** Start local threat monitoring. Safe to call repeatedly. */
export async function startLocalThreatMonitoring(): Promise<void> {
  stopLocalThreatMonitoring()
  if (!getSettings().localSecurity.threatMonitorEnabled) return
  threatMonitor.setThreatCallback(notifyThreat)
  await threatMonitor.start()
  const current = loadBlacklist()
  const stale = !current || Date.now() - Date.parse(current.updatedAt) > STALE_AFTER_MS
  if (stale) refreshThreatFeeds().catch((err) => logError('Threat feed refresh failed', err))
  refreshTimer = setInterval(() => {
    refreshThreatFeeds().catch((err) => logError('Threat feed refresh failed', err))
  }, REFRESH_INTERVAL_MS)
}

export function stopLocalThreatMonitoring(): void {
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = null
  threatMonitor.setThreatCallback(null)
  threatMonitor.stop()
}
