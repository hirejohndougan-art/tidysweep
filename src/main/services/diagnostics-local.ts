import { getSettings } from './settings-store'
import { providerLabel } from './local/diagnostics-analyzer'
import type { DiagnosticCapabilities } from '../../shared/performance-diagnostics'

/** Analysis always runs locally (built-in rules, or the user's own model). */
export async function diagnosticCapabilities(): Promise<DiagnosticCapabilities> {
  return {
    available: true,
    requiredPlan: '',
    retentionDays: 0,
    provider: providerLabel(getSettings().localSecurity.aiProvider)
  }
}
