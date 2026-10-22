# `packages/tools/browser/user-bridge`

**Responsibility:** Adapter to the browser extension over native messaging (T-201). Capabilities, rung T3: `browser.tab.list/open/close/close_many/focus/pin/group` and `browser.session.incognito_open`.

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Processes
Chrome starts the native host (`src/host-main.ts`) and owns its stdio (4-byte little-endian length, JSON, 1 MB limit; every message carries a request id and the shared secret, mismatches are dropped). The host also serves a local socket (`OMNIS_RUNTIME_DIR/bridge.sock`); the MCP server (`src/server.ts`, config entry `browser-bridge`, disabled by default) connects to that socket. No host or extension means every call returns `E_UNSUPPORTED` with install steps; there is no fallback to the agent browser.

## Install
1. Load `apps/browser-extension` as an unpacked extension (run `pnpm --filter @omnis/browser-extension build` first). Copy its id from `chrome://extensions`.
2. Call `installBridge({ extensionId, hostPath, extensionDir, storeSecret, ... })`. It generates the per-install secret, hands it to the credential broker as `omnis-bridge` (referenced as `{{cred:omnis-bridge}}`), writes the host manifest for Chrome and/or Edge, and writes `bridge-config.json` (mode 0600, git-ignored) into the extension folder. Reload the extension.
3. Launch the host with `OMNIS_BRIDGE_SECRET` (resolved from the credential) and `OMNIS_RUNTIME_DIR` set. `hostPath` must be an executable launcher for `host-main.ts`.
4. For incognito, turn on "Allow in Incognito" in the extension details; otherwise `incognito_open` returns `E_DENIED` with these steps.
5. Enable `browser-bridge` in `config/tool-servers.json`.

## Host manifest locations
| Browser | macOS | Linux |
|---|---|---|
| Chrome | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.omnis.bridge.json` | `~/.config/google-chrome/NativeMessagingHosts/` |
| Edge | `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.omnis.bridge.json` | `~/.config/microsoft-edge/NativeMessagingHosts/` |
| Chromium | not supported | `~/.config/chromium/NativeMessagingHosts/` |
| Brave | not supported | `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/` |

The relay socket is guarded like the daemon's: each connection must open with `ipc.hello {token}` carrying `OMNIS_BRIDGE_SECRET` (ADR-0010 §3), or it is closed without a reply. The MCP server reads the secret from `OMNIS_BRIDGE_SECRET` (the manifest copies it from omnisd's environment, where the credential broker resolved `{{cred:omnis-bridge}}`); without it every call is `E_UNSUPPORTED`.

Windows needs a registry key and returns `E_UNSUPPORTED`.

## Safety notes
Tab titles and URLs are tagged `untrusted: { source: 'web_page' }`. Open and incognito URLs are http(s) only and carry the `payment_or_purchase` trigger. Closing more than 10 tabs is the separate tier 2 capability `browser.tab.close_many` (the contract has no count trigger); its dry run lists every tab. Undo handles live in host memory. Close undo reopens by URL (`sessions.restore` when the optional `sessions` permission is granted).

## Manual checks
Load the extension in a throwaway Chrome profile, install, list tabs, open/pin/group/close a tab and undo each, try incognito with and without "Allow in Incognito", then remove the host manifest and confirm `E_UNSUPPORTED`.
