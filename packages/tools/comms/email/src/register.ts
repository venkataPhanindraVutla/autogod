import { GatewayError, type Connector, type TokenManager } from '@omnis/comms-gateway'
import { createGmailConnector } from './gmail.js'
import { createGraphMailConnector } from './graph.js'
import { createImapSmtpConnector, type ImapSmtpOptions } from './imap.js'
import { openImapflow, openNodemailer } from './imap-real.js'
import type { ImapAccountConfig } from './imap-ports.js'

/** Stores an IMAP/SMTP password as the account's credential, so `{{cred:imap-<account>}}` resolves to it. */
export async function storeImapPassword(tokens: TokenManager, account: string, password: string): Promise<void> {
  await tokens.saveGrant('imap', account, { access_token: password, token_type: 'Bearer' })
}

export interface EmailConnectorConfig {
  /** Per-account IMAP/SMTP settings; accounts not listed fail with E_UNSUPPORTED. */
  imapAccounts?: Record<string, ImapAccountConfig>
}

/** The three email connectors with real network adapters, for the comms server entry. */
export function createEmailConnectors(config: EmailConnectorConfig = {}): Connector[] {
  const options: ImapSmtpOptions = {
    configFor(account) {
      const found = config.imapAccounts?.[account]
      if (!found) throw new GatewayError('E_UNSUPPORTED', 'imap account is not configured')
      return found
    },
    openImap: openImapflow,
    openSmtp: openNodemailer,
  }
  return [createGmailConnector(), createGraphMailConnector(), createImapSmtpConnector(options)]
}
