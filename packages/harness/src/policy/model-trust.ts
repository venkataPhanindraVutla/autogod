/**
 * ADR-0014. Model families whose plans may run without a human gate at tier 2 and may propose tier 3. Anything else
 * (a local model, a new or unknown name) plans under `ask` mode and cannot propose a tier-3 step. The user extends the
 * list with exact names in gateway.json `trustedModels`; nothing here shortens it at run time.
 */
const TRUSTED_FAMILIES = [/^gpt-5(?:[.-]|$)/, /^gpt-4\.1(?:-|$)/, /^gpt-4o(?:-|$)/, /^o[34](?:-|$)/]

export function isTrustedModel(model: string, extra: readonly string[] = []): boolean {
  return extra.includes(model) || TRUSTED_FAMILIES.some((family) => family.test(model))
}
