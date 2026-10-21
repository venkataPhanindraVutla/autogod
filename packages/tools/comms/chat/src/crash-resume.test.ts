import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openSendJournal, type SendJournal } from '@omnis/comms-gateway'
import { createSlackConnector, slackProvider } from './slack.js'
import { createTeamsConnector, teamsProvider } from './teams.js'
import { createFakeGraph } from './testing/fake-graph.js'
import { createFakeSlack } from './testing/fake-slack.js'
import { live, rig, type Rig } from './testing/setup.js'

let r: Rig
let dir: string
afterEach(async () => {
  await r.close()
  rmSync(dir, { recursive: true, force: true })
})

/** The provider accepts the post, then the daemon dies before the executor checkpoints the outcome. */
function crashingJournal(real: SendJournal): SendJournal {
  return { ...real, complete: () => { throw new Error('crash before checkpoint') } }
}

describe('end-to-end crash and resume (chat sends are durably idempotent)', () => {
  it('slack: crash after the provider accepted the post, then resume, posts exactly once', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'omnis-chat-'))
    const fake = createFakeSlack()
    r = await rig({ provider: slackProvider(), token: 'xoxp-fake-token-0001', handler: fake.handler, make: (url, http) => createSlackConnector({ apiBase: url, http }) })
    const args = { connector: 'slack', account: 'work', recipients: ['#general'], body: 'ship it' }
    const real = openSendJournal({ dir })
    const first = await r.gatewayWith(crashingJournal(real)).tool('comms.message.send').run(args, live('k1'))
    expect(first.ok).toBe(false)
    expect(fake.state.posts).toBe(1)
    real.close()

    const reopened = openSendJournal({ dir })
    const second = await r.gatewayWith(reopened).tool('comms.message.send').run(args, live('k1'))
    expect(second).toMatchObject({ ok: true })
    expect(fake.state.posts).toBe(1)
    expect((second.after as { message_id: string }).message_id).toBe(`C0GENERAL:${fake.state.messages.get('C0GENERAL')![0]!.ts}`)
    reopened.close()
  })

  it('teams: crash after the provider accepted the post, then resume, posts exactly once', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'omnis-chat-'))
    const fake = createFakeGraph()
    r = await rig({ provider: teamsProvider(), token: 'eyfake-graph-token-0001', handler: fake.handler, make: (url, http) => createTeamsConnector({ graphBase: url, http }) })
    const args = { connector: 'teams', account: 'work', recipients: ['Platform/general'], body: 'ship it' }
    const real = openSendJournal({ dir })
    const first = await r.gatewayWith(crashingJournal(real)).tool('comms.message.send').run(args, live('k1'))
    expect(first.ok).toBe(false)
    expect(fake.state.posts).toBe(1)
    real.close()

    const reopened = openSendJournal({ dir })
    const second = await r.gatewayWith(reopened).tool('comms.message.send').run(args, live('k1'))
    expect(second).toMatchObject({ ok: true })
    expect(fake.state.posts).toBe(1)
    reopened.close()
  })
})
