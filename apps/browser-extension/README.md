# `apps/browser-extension`

**Responsibility:** MV3 extension: user-session bridge, tab groups, native messaging.

**Owning tasks:** T-201

Permissions: `tabs`, `tabGroups`, `nativeMessaging` (optional: `sessions`). No host permissions, no content scripts.

Build with `pnpm --filter @omnis/browser-extension build` (tsc only, output in `dist/`), then load this folder unpacked. Install and manual checks: `packages/tools/browser/user-bridge/README.md`. The service worker reads the shared secret from `bridge-config.json` written by the installer.
