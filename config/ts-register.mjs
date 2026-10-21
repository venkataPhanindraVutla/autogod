// Dev-time runner for tool server entries: the repo has no build step, and
// sources import siblings as './x.js' while the file on disk is './x.ts'.
// Use as: node --import ./config/ts-register.mjs packages/tools/<server>/src/server.ts
import { register } from 'node:module'

register('./ts-resolve.mjs', import.meta.url)
