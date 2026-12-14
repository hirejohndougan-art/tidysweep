import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: class {
    static isSupported(): boolean {
      return false
    }
    show(): void {}
  },
  safeStorage: { isEncryptionAvailable: () => false }
}))
vi.mock('../settings-store', () => ({
  getSettings: () => ({
    localSecurity: {
      nvdApiKey: '',
      hibpApiKey: '',
      threatMonitorEnabled: true,
      threatNotifications: true,
      aiProvider: 'rules',
      aiEndpoint: '',
      aiModel: '',
      aiApiKey: ''
    }
  })
}))
vi.mock('../logger', () => ({ logError: vi.fn(), logInfo: vi.fn() }))
vi.mock('../threat-monitor', () => ({ threatMonitor: {} }))
vi.mock('../../platform', () => ({ getPlatform: vi.fn() }))

import { mergeFeeds, parseFeed } from './threat-feeds'
import {
  compareVersions,
  findingsFromNvd,
  matchCovers,
  matchInstalledApps,
  normalizeVersion
} from './cve-scanner'
import { parseHibp, parseXposedOrNot } from './breach-monitor'
import { analyzeWithRules } from './diagnostics-analyzer'
import {
  validDiagnosticReport,
  type DiagnosticRecording
} from '../../../shared/performance-diagnostics'

describe('threat feeds', () => {
  it('parses plain IP lists, skipping comments and junk', () => {
    const p = parseFeed('ips', '# Feodo\n1.2.3.4\n\n5.6.7.8 # note\nnot-an-ip\n10.0.0.0/8\n')
    expect(p.ips).toEqual(['1.2.3.4', '5.6.7.8'])
    expect(p.cidrs).toEqual(['10.0.0.0/8'])
  })
  it('parses Spamhaus NDJSON and ignores the metadata line', () => {
    const body =
      '{"cidr":"1.10.16.0/20","sblid":"SBL1","rir":"apnic"}\n{"type":"metadata","timestamp":1}\n'
    expect(parseFeed('spamhaus-json', body).cidrs).toEqual(['1.10.16.0/20'])
  })
  it('parses hosts files, dropping localhost', () => {
    const p = parseFeed('hosts', '# URLhaus\n127.0.0.1 localhost\n127.0.0.1 evil.example.com\n')
    expect(p.domains).toEqual(['evil.example.com'])
  })
  it('merges and de-duplicates feeds', () => {
    const m = mergeFeeds(
      [
        { domains: ['a.com'], ips: ['1.1.1.1'], cidrs: [] },
        { domains: ['a.com', 'b.com'], ips: ['1.1.1.1'], cidrs: ['2.0.0.0/8'] }
      ],
      'local-test'
    )
    expect(m.domains).toEqual(['a.com', 'b.com'])
    expect(m.ips).toEqual(['1.1.1.1'])
    expect(m.version).toBe('local-test')
  })
})

describe('CVE scanner', () => {
  it('normalises versions and compares them numerically', () => {
    expect(normalizeVersion('120.0.6099.130 (64-bit)')).toBe('120.0.6099.130')
    expect(compareVersions('23.01', '9.20')).toBeGreaterThan(0)
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
  })
  it('maps installed programs to CPEs and ignores unknown ones', () => {
    const apps = [
      { name: '7-Zip 23.01 (x64)', version: '', publisher: '', installDate: '', sizeKb: 0 },
      {
        name: 'Google Chrome',
        version: '120.0.6099.130',
        publisher: '',
        installDate: '',
        sizeKb: 0
      },
      { name: 'Java Auto Updater', version: '2.8', publisher: '', installDate: '', sizeKb: 0 },
      { name: 'Some Unknown Tool', version: '1.0', publisher: '', installDate: '', sizeKb: 0 }
    ]
    const m = matchInstalledApps(apps)
    expect(m.map((x) => `${x.vendor}:${x.product}:${x.version}`)).toEqual([
      '7-zip:7-zip:23.01',
      'google:chrome:120.0.6099.130'
    ])
  })
  it('checks CPE version ranges locally', () => {
    const m = {
      vulnerable: true,
      criteria: 'cpe:2.3:a:7-zip:7-zip:*:*:*:*:*:*:*:*',
      versionEndExcluding: '24.07'
    }
    expect(matchCovers(m, '7-zip', '7-zip', '23.01')).toBe('24.07')
    expect(matchCovers(m, '7-zip', '7-zip', '24.07')).toBe(false)
    expect(matchCovers({ ...m, vulnerable: false }, '7-zip', '7-zip', '23.01')).toBe(false)
    // A wildcard with no range is too broad to trust
    expect(matchCovers({ vulnerable: true, criteria: m.criteria }, '7-zip', '7-zip', '23.01')).toBe(
      false
    )
  })
  it('turns an NVD response into verified findings', () => {
    const app = {
      appName: '7-Zip 23.01 (x64)',
      version: '23.01',
      vendor: '7-zip',
      product: '7-zip'
    }
    const body = {
      vulnerabilities: [
        {
          cve: {
            id: 'CVE-2024-11477',
            descriptions: [{ lang: 'en', value: 'Zstandard decompression RCE.' }],
            metrics: { cvssMetricV31: [{ cvssData: { baseScore: 7.8 } }] },
            configurations: [
              {
                nodes: [
                  {
                    cpeMatch: [
                      {
                        vulnerable: true,
                        criteria: 'cpe:2.3:a:7-zip:7-zip:*:*:*:*:*:*:*:*',
                        versionEndExcluding: '24.07'
                      }
                    ]
                  }
                ]
              }
            ]
          }
        },
        {
          cve: {
            id: 'CVE-2016-0001',
            configurations: [
              {
                nodes: [
                  {
                    cpeMatch: [
                      {
                        vulnerable: true,
                        criteria: 'cpe:2.3:a:7-zip:7-zip:*:*:*:*:*:*:*:*',
                        versionEndExcluding: '16.03'
                      }
                    ]
                  }
                ]
              }
            ]
          }
        }
      ]
    }
    const f = findingsFromNvd(app, body, '2026-12-14T00:00:00Z')
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({
      cveId: 'CVE-2024-11477',
      severity: 'high',
      cvssScore: 7.8,
      fixedIn: '24.07'
    })
  })
})

describe('breach monitor parsers', () => {
  it('reads XposedOrNot breach analytics', () => {
    const body = {
      ExposedBreaches: {
        breaches_details: [
          {
            breach: 'ExampleCorp',
            domain: 'example.com',
            xposed_data: 'Email addresses;Passwords',
            xposed_date: '2019',
            xposed_records: 12345,
            verified: 'Yes'
          }
        ]
      }
    }
    expect(parseXposedOrNot(body)).toEqual([
      expect.objectContaining({
        name: 'ExampleCorp',
        dataClasses: ['Email addresses', 'Passwords'],
        pwnCount: 12345,
        isVerified: true,
        acknowledgedAt: null
      })
    ])
    expect(parseXposedOrNot({ ExposedBreaches: null })).toEqual([])
  })
  it('reads Have I Been Pwned responses', () => {
    const body = [
      {
        Name: 'Adobe',
        Title: 'Adobe',
        Domain: 'adobe.com',
        BreachDate: '2013-10-04',
        DataClasses: ['Email addresses', 'Password hints'],
        PwnCount: 152445165,
        IsVerified: true,
        IsSensitive: false
      }
    ]
    expect(parseHibp(body)[0]).toMatchObject({
      name: 'Adobe',
      pwnCount: 152445165,
      isVerified: true
    })
  })
})

describe('diagnostics rules analyser', () => {
  const rec = (cpu: (i: number) => number, mem = 40): DiagnosticRecording => ({
    version: 1,
    recordId: '6f1c2b8e-1a2b-4c3d-8e9f-0a1b2c3d4e5f',
    startedAt: '2026-12-14T10:00:00.000Z',
    durationMs: 29000,
    system: {
      platform: 'win32',
      cpuModel: 'Test CPU',
      logicalCores: 8,
      totalMemoryBytes: 16 * 1024 ** 3,
      osVersion: '10.0'
    },
    samples: Array.from({ length: 30 }, (_, i) => ({
      t: i * 1000,
      cpuPercent: cpu(i),
      memoryPercent: mem,
      memoryUsedBytes: 1024,
      diskReadBytesPerSec: 0,
      diskWriteBytesPerSec: 0,
      processes: [
        { pid: 42, name: 'busy.exe', startedAt: null, cpuPercent: cpu(i) - 5, memoryBytes: 1e8 }
      ]
    }))
  })
  it('names the process behind sustained CPU saturation', () => {
    const r = analyzeWithRules(rec((i) => (i >= 5 && i < 25 ? 97 : 10)))
    expect(validDiagnosticReport(r, 29000)).toBe(true)
    expect(r.findings[0].title).toContain('busy.exe')
    expect(r.findings[0].evidence[0]).toEqual({ metric: 'cpuPercent', startMs: 5000, endMs: 24000 })
  })
  it('reports no bottleneck when there is headroom', () => {
    const r = analyzeWithRules(rec(() => 20))
    expect(validDiagnosticReport(r, 29000)).toBe(true)
    expect(r.findings).toHaveLength(0)
    expect(r.summary).toMatch(/No clear bottleneck/)
  })
  it('flags memory pressure', () => {
    const r = analyzeWithRules(rec(() => 20, 96))
    expect(r.findings.map((f) => f.title)).toContain('Memory was nearly full')
    expect(validDiagnosticReport(r, 29000)).toBe(true)
  })
})
