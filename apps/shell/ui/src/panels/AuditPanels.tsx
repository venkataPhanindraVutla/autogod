import { useContext } from 'react'
import { BridgeContext } from '../host/BridgeContext'
import { DiagnosticsPanelHost } from './DiagnosticsPanel'
import { LedgerPanelHost } from './LedgerPanel'

/** T-503 mount point for `Shell`: the ledger viewer and the diagnostics switch, on the live bridge. */
export function AuditPanels() {
  const bridge = useContext(BridgeContext)
  if (!bridge) return null
  return (
    <>
      <LedgerPanelHost bridge={bridge} />
      <DiagnosticsPanelHost bridge={bridge} />
    </>
  )
}
