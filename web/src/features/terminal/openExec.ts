import { isMock } from '@/api/client'
import { openExecSocket, type ExecConnection, type ExecParams } from './execSocket'
import { openMockExec } from './mockExec'

/** Opens an exec session: the real WebSocket, or the local fake shell in mock mode. */
export function openExec(p: ExecParams): ExecConnection {
  return isMock ? openMockExec(p) : openExecSocket(p)
}
