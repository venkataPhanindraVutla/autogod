import type { ProviderInput } from '@omnis/comms-gateway'
import { GMAIL_SCOPES } from './gmail.js'
import { GRAPH_SCOPES } from './graph.js'

/** Providers are data. The client id comes from app configuration, never from message content. */
export function gmailProvider(clientId: string, overrides: Partial<ProviderInput> = {}): ProviderInput {
  return {
    id: 'gmail',
    display_name: 'Gmail',
    authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_endpoint: 'https://oauth2.googleapis.com/token',
    revocation_endpoint: 'https://oauth2.googleapis.com/revoke',
    client_id: clientId,
    scopes: GMAIL_SCOPES,
    extra_authorization_params: { access_type: 'offline', prompt: 'consent' },
    ...overrides,
  }
}

export function graphMailProvider(clientId: string, tenant = 'common', overrides: Partial<ProviderInput> = {}): ProviderInput {
  return {
    id: 'graph_mail',
    display_name: 'Microsoft 365 mail',
    authorization_endpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    token_endpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    client_id: clientId,
    scopes: [...GRAPH_SCOPES, 'offline_access'],
    ...overrides,
  }
}

/**
 * IMAP/SMTP has no OAuth. The password is stored as a token bundle under this
 * provider (see `storeImapPassword`), so `{{cred:imap-<account>}}` resolves to it
 * at the last moment. The endpoints are never contacted.
 */
export function imapProvider(overrides: Partial<ProviderInput> = {}): ProviderInput {
  return {
    id: 'imap',
    display_name: 'IMAP and SMTP',
    authorization_endpoint: 'https://imap.invalid/unused',
    token_endpoint: 'https://imap.invalid/unused',
    client_id: 'omnis-imap',
    scopes: ['imap', 'smtp'],
    ...overrides,
  }
}
