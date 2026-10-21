# T-108 Keychain backend

| Field | Value |
|---|---|
| Phase | Phase 1 follow-up (B10 wave 2; needed by T-211, T-212 and the credential broker) |
| Depends on | T-011, T-107, T-210 |
| Target path | `packages/tools/native-os/helpers/macos-swift/Sources/Keychain.swift`, `packages/harness/src/credentials`, `packages/tools/comms/gateway` |
| Size | M |

## Why
The credential broker (`createKeychainAdapter`) and the comms gateway (`SecureStore`) are ports with only in-memory fakes. Nothing stores a secret in the real Keychain, so OAuth tokens and `{{cred:...}}` values cannot persist. The `security` CLI is not acceptable: `add-generic-password -w` puts the secret in argv.

## Goal
The Swift helper stores and reads generic passwords with the Security framework, and both the harness broker and the comms gateway use it, with secrets passed only over the helper's stdin/stdout JSON.

## Requirements
1. `Keychain.swift` with `keychainDispatch` for `keychain.get`, `keychain.set`, `keychain.delete`, `keychain.exists` through `Runtime.swift` (`SecItemCopyMatching`, `SecItemAdd`, `SecItemUpdate`, `SecItemDelete`; `kSecClassGenericPassword`). Fixture mode via `OMNIS_KEYCHAIN_FIXTURE` (a temp JSON file) for tests.
2. **Namespace guard in the helper:** the `service` must start with `omnis.`; anything else is E_DENIED before any Security call, so no caller can read the user's other Keychain items. Account names are length-limited and printable.
3. Items are created with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and not synchronised to iCloud.
4. Secrets never appear in argv, env, logs, errors or the helper's stderr. A test runs each method through the compiled helper in fixture mode and asserts the secret is absent from argv, env and stderr.
5. **Harness:** a `KeychainBackend` that spawns the helper binary (path from config, never imported) for the broker; services `omnis.cred.<name>`.
6. **Comms gateway:** a `SecureStore` adapter with the same spawn approach for `omnis.oauth.<provider>-<account>`, registered by the comms server entry (T-017) when `OMNIS_MACOS_HELPER` is set; otherwise tokens stay unavailable with E_UNSUPPORTED and an explanation.
7. The helper hook line for `Bridge.swift` and the collision-test addition go in the report (integrator-owned).

## Acceptance
- [ ] get/set/delete/exists round-trip through the compiled helper in fixture mode (tests).
- [ ] A service outside `omnis.` is E_DENIED with no Security call (test).
- [ ] No secret in argv, env or stderr (test).
- [ ] Broker and gateway adapters work against the fixture-mode helper (tests).
- [ ] README lists the manual live check (set, read back, delete one `omnis.test` item; view it in Keychain Access).
- [ ] Lint, typecheck, full suite pass.
