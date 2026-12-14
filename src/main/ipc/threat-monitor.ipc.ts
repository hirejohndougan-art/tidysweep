import { ipcMain } from 'electron'
import { IPC } from '../../shared/channels'
import { threatMonitor } from '../services/threat-monitor'
import {
  getFeedStatus,
  refreshThreatFeeds,
  startLocalThreatMonitoring,
  stopLocalThreatMonitoring
} from '../services/local/threat-feeds'
import { loadBlacklist } from '../services/threat-blacklist-store'

export function registerThreatMonitorIpc(): void {
  ipcMain.handle(IPC.THREAT_MONITOR_GET_SNAPSHOT, () => threatMonitor.getThreatSnapshot())

  ipcMain.handle(IPC.THREAT_FEEDS_STATUS, () => {
    const bl = loadBlacklist()
    return {
      feeds: getFeedStatus(),
      blacklist: bl
        ? {
            version: bl.version,
            updatedAt: bl.updatedAt,
            domains: bl.domains.length,
            ips: bl.ips.length,
            cidrs: bl.cidrs.length
          }
        : null
    }
  })

  ipcMain.handle(IPC.THREAT_FEEDS_REFRESH, () => refreshThreatFeeds())

  /** Re-read the enable switch after Settings changes. */
  ipcMain.handle(IPC.THREAT_MONITOR_APPLY_SETTINGS, async () => {
    stopLocalThreatMonitoring()
    await startLocalThreatMonitoring()
  })
}
