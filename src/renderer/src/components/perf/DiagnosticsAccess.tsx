import { Loader2, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { DiagnosticCapabilities } from '@shared/performance-diagnostics'
import '@/components/shared/cloud-conversion.css'

/** Shown only while the (local) analysis capability check is running or failed. */
export function DiagnosticsAccess({
  checking,
  onRetry
}: {
  capabilities: DiagnosticCapabilities | null
  checking: boolean
  failed: boolean
  onRetry: () => void
}) {
  const { t } = useTranslation('diagnostics')
  return (
    <section className="diagnostics-access-status" aria-live="polite">
      {checking ? (
        <Loader2 className="animate-spin" size={24} aria-hidden="true" />
      ) : (
        <RefreshCw size={24} aria-hidden="true" />
      )}
      <div>
        <h2>{t(checking ? 'checkingAccess' : 'accessUnavailableTitle')}</h2>
        {!checking && <p>{t('accessUnavailable')}</p>}
      </div>
      {!checking && (
        <button className="cloud-offer-action" onClick={onRetry}>
          {t('checkAccess')}
        </button>
      )}
    </section>
  )
}
