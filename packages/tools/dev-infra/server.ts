/**
 * One MCP server for dev-infra (shell, env, git, test, http, docker, cloud,
 * codex). All are developer-machine CLIs gated by the same shell classifier,
 * so they share one supervised process. Aggregation stays inside this folder.
 * The IDE launcher opens the installed editor; the Codex worker adapter ships
 * disconnected and answers E_UNSUPPORTED until a later task wires it.
 */
import { runStdioToolServer } from '../../shared/src/index.js'
import { cloudTools } from './cloud/src/index.js'
import { devInfraCodexTools } from './codex/src/index.js'
import { dockerTools } from './docker/src/index.js'
import { envTools } from './env/src/index.js'
import { gitTools } from './git/src/index.js'
import { httpRequest } from './http/src/index.js'
import { shellTool } from './shell/src/index.js'
import { portKill, portLookup, testRun } from './test/src/index.js'

runStdioToolServer({
  serverName: 'omnis-dev-infra',
  tools: [
    shellTool,
    ...envTools,
    ...gitTools,
    testRun,
    portLookup,
    portKill,
    httpRequest,
    ...dockerTools,
    ...cloudTools,
    ...devInfraCodexTools,
  ],
})
