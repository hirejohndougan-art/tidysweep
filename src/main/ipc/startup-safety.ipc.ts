import { ipcMain } from 'electron'
import { IPC } from '../../shared/channels'
import type { StartupSafetyResult } from '../../shared/types'

/** Community safety ratings came from the hosted service; none are available locally. */
export function registerStartupSafetyIpc(): void {
  ipcMain.handle(IPC.STARTUP_SAFETY_FETCH, async (): Promise<StartupSafetyResult> => ({
    ratings: [],
    pending: 0
  }))
}
