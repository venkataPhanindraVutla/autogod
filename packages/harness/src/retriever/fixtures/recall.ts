import {
  CapabilitySchema,
  type Capability,
  type EscalationTrigger,
  type Rung,
  type Tier,
} from '@omnis/capability-spec'

/**
 * Descriptions are a single token that appears in that fixture's query and
 * nowhere else. The recall test embeds them with a lexical fake so nearest
 * neighbour is exact. Tokens are not model names and not capability fields.
 */
export interface CatalogFixture {
  capability: Capability
  description: string
}

export interface RecallFixture extends CatalogFixture {
  query: string
}

interface Row {
  id: string
  tier: Tier
  token: string
  recall: boolean
  rungs?: readonly Rung[]
  trigger?: EscalationTrigger
  raiseTo?: Tier
}

const ROWS: readonly Row[] = [
  { id: 'files.crud.rename_batch', tier: 1, token: 'renamebatch', recall: true, trigger: 'path_outside_root', raiseTo: 3 },
  { id: 'files.search.query', tier: 0, token: 'spotlightquery', recall: true },
  { id: 'native.display.set_brightness', tier: 1, token: 'brightnesslevel', recall: true },
  { id: 'native.audio.set_volume', tier: 1, token: 'volumelevel', recall: true },
  { id: 'native.power.sleep', tier: 1, token: 'sleepdisplay', recall: true },
  {
    id: 'comms.email.send',
    tier: 2,
    token: 'outboundmail',
    recall: true,
    rungs: ['T1'],
    trigger: 'external_recipient',
    raiseTo: 3,
  },
  {
    id: 'comms.slack.post',
    tier: 2,
    token: 'slackchannel',
    recall: true,
    rungs: ['T1'],
    trigger: 'external_recipient',
    raiseTo: 3,
  },
  { id: 'dev.git.commit', tier: 1, token: 'commitindex', recall: true },
  {
    id: 'dev.git.push',
    tier: 2,
    token: 'publishbranch',
    recall: true,
    rungs: ['T1'],
    trigger: 'git_force_push',
    raiseTo: 3,
  },
  { id: 'docs.pdf.read', tier: 0, token: 'pdftextlayer', recall: true },
  { id: 'browser.page.open', tier: 1, token: 'openwebpage', recall: true, rungs: ['T3'] },
  { id: 'files.archive.create', tier: 1, token: 'ziparchive', recall: true },
  { id: 'native.network.join_wifi', tier: 1, token: 'wifinetwork', recall: true },
  { id: 'dev.shell.run', tier: 2, token: 'shellcommand', recall: true },
  { id: 'files.trash.move', tier: 1, token: 'trashitem', recall: true, trigger: 'glob_delete', raiseTo: 3 },
  { id: 'calendar.event.create', tier: 1, token: 'calendarevent', recall: true },
  { id: 'docs.docx.edit', tier: 1, token: 'docxparagraph', recall: true, rungs: ['T2'] },
  { id: 'media.image.convert', tier: 1, token: 'imageconvert', recall: true },
  { id: 'dev.docker.prune', tier: 3, token: 'dockerprune', recall: true },
  {
    id: 'dev.docker.remove',
    tier: 1,
    token: 'dockerremove',
    recall: true,
    trigger: 'docker_prune',
    raiseTo: 3,
  },
  {
    id: 'dev.cloud.apply',
    tier: 1,
    token: 'cloudapply',
    recall: true,
    trigger: 'prod_cloud_profile',
    raiseTo: 3,
  },
  { id: 'test.fixture.list', tier: 0, token: 'directorylisting', recall: false },
  { id: 'native.display.read', tier: 0, token: 'displayreading', recall: false },
  { id: 'comms.email.list', tier: 0, token: 'inboxlisting', recall: false },
  { id: 'dev.docker.list', tier: 0, token: 'containerlist', recall: false },
  { id: 'native.app.launch', tier: 1, token: 'launchapplication', recall: false },
]

function toFixture(row: Row): RecallFixture {
  return {
    capability: CapabilitySchema.parse({
      id: row.id,
      tier: row.tier,
      rungs: row.rungs ? [...row.rungs] : ['T0'],
      dry_run: row.tier >= 1,
      idempotency_key: row.tier >= 1 ? `${row.id}:fixture` : undefined,
      tier_escalation: row.trigger && row.raiseTo ? [{ trigger: row.trigger, raise_to: row.raiseTo }] : [],
    }),
    description: row.token,
    query: `${row.token} requested`,
  }
}

export const RECALL_FIXTURES: readonly RecallFixture[] = ROWS.filter((row) => row.recall).map(toFixture)
export const DISTRACTOR_FIXTURES: readonly CatalogFixture[] = ROWS.filter((row) => !row.recall).map(toFixture)
