import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import type { KuduSettings } from '@shared/types'

type LocalSecurity = KuduSettings['localSecurity']

const inputClass =
  'w-64 rounded-xl px-3 py-2 text-[12px] text-zinc-300 outline-none placeholder:text-zinc-700'
const inputStyle = { background: 'var(--bg-subtle)', border: '1px solid var(--border-medium)' }

/** A text field that saves when it loses focus, so keys are not written per keystroke. */
function LazyInput({
  value,
  onCommit,
  placeholder,
  secret
}: {
  value: string
  onCommit: (v: string) => void
  placeholder?: string
  secret?: boolean
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  return (
    <input
      type={secret ? 'password' : 'text'}
      autoComplete="off"
      spellCheck={false}
      value={draft}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft.trim())}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      className={inputClass}
      style={inputStyle}
    />
  )
}

interface FeedsStatus {
  feeds: { id: string; name: string; ok: boolean; entries: number; error?: string }[]
  blacklist: { updatedAt: string; domains: number; ips: number; cidrs: number } | null
}

export function LocalSecuritySettings({
  value,
  onChange,
  Row,
  Toggle,
  selectClass,
  selectStyle
}: {
  value: LocalSecurity
  onChange: (patch: Partial<LocalSecurity>) => void
  Row: (p: { label: string; desc?: string; children: ReactNode; last?: boolean }) => ReactElement
  Toggle: (p: { checked: boolean; onChange: (v: boolean) => void }) => ReactElement
  selectClass: string
  selectStyle: React.CSSProperties
}) {
  const { t } = useTranslation('settings')
  const [feeds, setFeeds] = useState<FeedsStatus | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const loadFeeds = (): void => {
    window.kudu
      ?.threatFeedsStatus?.()
      .then(setFeeds)
      .catch(() => {})
  }
  useEffect(loadFeeds, [])

  const set = (patch: Partial<LocalSecurity>): void => onChange(patch)

  const refreshFeeds = async (): Promise<void> => {
    setRefreshing(true)
    try {
      const status = await window.kudu.threatFeedsRefresh()
      const failed = status.filter((f) => !f.ok)
      if (failed.length === status.length)
        toast.error(t('localSec.feedsFailed', 'Could not download any threat feeds'))
      else if (failed.length)
        toast.warning(t('localSec.feedsPartial', 'Some threat feeds could not be downloaded'))
      else toast.success(t('localSec.feedsUpdated', 'Threat feeds updated'))
    } catch {
      toast.error(t('localSec.feedsFailed', 'Could not download any threat feeds'))
    } finally {
      setRefreshing(false)
      loadFeeds()
    }
  }

  const bl = feeds?.blacklist
  const needsKey = value.aiProvider === 'anthropic' || value.aiProvider === 'openai'

  return (
    <>
      <Row
        label={t('localSec.threatLabel', 'Threat Monitor')}
        desc={t(
          'localSec.threatDesc',
          'Check network connections and DNS lookups against free public blocklists (abuse.ch, Spamhaus).'
        )}
      >
        <Toggle
          checked={value.threatMonitorEnabled}
          onChange={(v) => {
            set({ threatMonitorEnabled: v })
            setTimeout(() => window.kudu?.threatMonitorApplySettings?.().catch(() => {}), 300)
          }}
        />
      </Row>
      <Row
        label={t('localSec.notifyLabel', 'Threat notifications')}
        desc={t('localSec.notifyDesc', 'Show a desktop notification when something is flagged.')}
      >
        <Toggle
          checked={value.threatNotifications}
          onChange={(v) => set({ threatNotifications: v })}
        />
      </Row>
      <Row
        label={t('localSec.feedsLabel', 'Threat feeds')}
        desc={
          bl
            ? t('localSec.feedsDesc', {
                defaultValue:
                  'Updated {{date}} · {{domains}} domains, {{ips}} IPs, {{cidrs}} ranges',
                date: new Date(bl.updatedAt).toLocaleString(),
                domains: bl.domains.toLocaleString(),
                ips: bl.ips.toLocaleString(),
                cidrs: bl.cidrs.toLocaleString()
              })
            : t('localSec.feedsNone', 'Not downloaded yet. Feeds refresh every 12 hours.')
        }
      >
        <button
          onClick={refreshFeeds}
          disabled={refreshing}
          className="flex items-center gap-2 rounded-lg px-3 py-2 text-[12px] font-medium text-zinc-300 transition-colors hover:bg-white/10 disabled:opacity-50"
          style={{ background: 'var(--bg-subtle)' }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          {t('localSec.feedsRefresh', 'Update now')}
        </button>
      </Row>
      <Row
        label={t('localSec.nvdLabel', 'NVD API key (optional)')}
        desc={t(
          'localSec.nvdDesc',
          'The vulnerability scanner works without one. A free key from nvd.nist.gov makes scans about 10× faster.'
        )}
      >
        <LazyInput
          secret
          value={value.nvdApiKey}
          onCommit={(v) => set({ nvdApiKey: v })}
          placeholder="—"
        />
      </Row>
      <Row
        label={t('localSec.hibpLabel', 'Have I Been Pwned key (optional)')}
        desc={t(
          'localSec.hibpDesc',
          'Breach Monitor uses the free XposedOrNot service by default. Add your own HIBP key to use Have I Been Pwned instead.'
        )}
      >
        <LazyInput
          secret
          value={value.hibpApiKey}
          onCommit={(v) => set({ hibpApiKey: v })}
          placeholder="—"
        />
      </Row>
      <Row
        label={t('localSec.aiLabel', 'Diagnostics analysis')}
        desc={t(
          'localSec.aiDesc',
          'Who writes Performance Diagnostics reports. Built-in rules never leave this computer; Ollama runs a model on this computer.'
        )}
        last={!(value.aiProvider !== 'rules')}
      >
        <select
          value={value.aiProvider}
          onChange={(e) => set({ aiProvider: e.target.value as LocalSecurity['aiProvider'] })}
          className={selectClass}
          style={selectStyle}
        >
          <option value="rules">{t('localSec.aiRules', 'Built-in rules')}</option>
          <option value="ollama">{t('localSec.aiOllama', 'Local Ollama model')}</option>
          <option value="anthropic">{t('localSec.aiAnthropic', 'Anthropic (your key)')}</option>
          <option value="openai">{t('localSec.aiOpenai', 'OpenAI-compatible (your key)')}</option>
        </select>
      </Row>
      {value.aiProvider !== 'rules' && (
        <>
          <Row
            label={t('localSec.aiModelLabel', 'Model')}
            desc={t('localSec.aiModelDesc', 'Leave empty for the default.')}
          >
            <LazyInput
              value={value.aiModel}
              onCommit={(v) => set({ aiModel: v })}
              placeholder={
                value.aiProvider === 'ollama'
                  ? 'llama3.1'
                  : value.aiProvider === 'anthropic'
                    ? 'claude-sonnet-5-5'
                    : 'gpt-4o-mini'
              }
            />
          </Row>
          <Row
            label={t('localSec.aiEndpointLabel', 'Endpoint')}
            desc={t('localSec.aiEndpointDesc', 'Leave empty for the default address.')}
            last={!needsKey}
          >
            <LazyInput
              value={value.aiEndpoint}
              onCommit={(v) => set({ aiEndpoint: v })}
              placeholder={
                value.aiProvider === 'ollama'
                  ? 'http://127.0.0.1:11434'
                  : value.aiProvider === 'anthropic'
                    ? 'https://api.anthropic.com'
                    : 'https://api.openai.com/v1'
              }
            />
          </Row>
          {needsKey && (
            <Row
              label={t('localSec.aiKeyLabel', 'API key')}
              desc={t(
                'localSec.aiKeyDesc',
                'Recordings are sent to this provider only when you request an analysis.'
              )}
              last
            >
              <LazyInput
                secret
                value={value.aiApiKey}
                onCommit={(v) => set({ aiApiKey: v })}
                placeholder="—"
              />
            </Row>
          )}
        </>
      )}
    </>
  )
}
