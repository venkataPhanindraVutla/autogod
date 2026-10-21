import { describe, expect, it } from 'vitest'
import { triggerMatches } from './match.js'

const context = { roots: [], orgDomains: [] }
const fires = (args: Record<string, unknown>) => triggerMatches('payment_or_purchase', args, context)

describe('payment_or_purchase trigger', () => {
  it.each([
    ['https://shop.example.com/checkout', true],
    ['https://shop.example.com/Cart/items', true],
    ['https://checkout.example.com/', true],
    ['https://pay.example.com/', true],
    ['https://example.com/store/basket', true],
    ['https://example.com/account/billing', true],
    ['https://example.com/settings/payments', true],
    ['https://example.com/order-confirm/123', true],
    ['https://example.com/confirm-order', true],
    ['https://example.com/donate', true],
    ['https://example.com/newsletter/subscribe', true],
    ['https://example.com/docs/pay-with-card', true],
    ['/checkout', true],
    ['shop.example.com/checkout', true],
    ['https://example.com/%63heckout', true],
    ['https://example.com/docs/paypal-docs', false],
    ['https://example.com/docs?ref=paypal-docs&next=/checkout', false],
    ['https://example.com/#checkout', false],
    ['https://example.com/blog/payroll-tips', false],
    ['https://example.com/about', false],
    ['https://paypal-docs.example.com/', false],
    ['https://example.com/order/status', false],
    ['https://www.paypal.com/checkoutnow?token=x', true],
    ['https://www.amazon.com/gp/buy/spc/handlers/display.html', true],
    ['https://checkout.stripe.com/c/pay/cs_test', true],
    ['https://pay.google.com/', true],
    ['https://www.klarna.com/x', true],
    ['https://docs.stripe.com/api', true],
    ['https://example.com/payroll', false],
    ['https://example.com/cartography', false],
  ])('url %s -> %s', (url, expected) => {
    expect(fires({ url })).toBe(expected)
    expect(fires({ page_url: url })).toBe(expected)
  })

  it.each([
    ['cc-number', true],
    ['CC-CSC', true],
    ['section-blue shipping cc-exp-month', true],
    ['transaction-amount', true],
    ['cc-type', true],
    ['email', false],
    ['name', false],
    ['street-address', false],
  ])('field_purpose %s -> %s', (field_purpose, expected) => {
    expect(fires({ field_purpose })).toBe(expected)
  })

  it.each([
    ['Buy now', true],
    ['PAY', true],
    ['Place order', true],
    ['Complete  Order', true],
    ['Subscribe', true],
    ['Proceed to checkout', true],
    ['Confirm payment', true],
    ['Purchase', true],
    ['Pay attention', true],
    ['Payments settings', false],
    ['Buyer guide', false],
    ['Paying it forward', false],
    ['Next', false],
    ['Search', false],
  ])('action_label %s -> %s', (action_label, expected) => {
    expect(fires({ action_label })).toBe(expected)
  })

  it('ignores unrelated argument names and non-string values', () => {
    expect(fires({ text: 'checkout', ref: 'e5', page_url: 42 })).toBe(false)
    expect(fires({})).toBe(false)
  })
})
