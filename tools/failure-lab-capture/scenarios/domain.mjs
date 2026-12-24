import * as c from '../services/checkout/checkout.mjs';
import { loadPricingConfig } from '../services/checkout/payment.mjs';

export default {
  id: 'domain-failures',
  family: 'domain-validation',
  service: 'checkout',
  root_cause: 'Validation and domain errors thrown from named functions across several files of the checkout service (custom Error subclasses, some with cause chains).',
  groups: {
    'domain.validate-quantity': 'validateQuantity rejects a non-positive quantity (ValidationError, order id and value vary)',
    'domain.validate-email': 'validateEmail rejects an email without @: same class, different validator and root cause',
    'domain.card-declined': 'chargeCard: issuer declined the card (PaymentDeclinedError caused by GatewayError), reached through handleCheckout; the reorder events (handleReorder) share this label',
    'domain.out-of-stock': 'reserveStock: requested sku is out of stock (InventoryError)',
    'domain.pricing-config': 'loadPricingConfig: required key missing, nested ConfigError cause chain of depth 3',
  },
  notes: 'The reorder events share the label domain.card-declined (same root cause). Fingerprint v1 includes up to 5 in-app frames, so a different caller splits them: S-7 J1, documented as a known limitation.',
  async setup() { return {}; },
  async teardown() {},
  cases: [
    ...[[-3, 'o-1'], [0, 'o-2'], [-10, 'o-3'], [0, 'o-4']].map(([q, id]) => ({ key: `quantity-${id}`, group: 'domain.validate-quantity', run: () => c.submitQuantity({ id, quantity: q }) })),
    ...['bad-mail', 'no-at-sign', 'x.y.z'].map((m, i) => ({ key: `email-${i}`, group: 'domain.validate-email', run: () => c.submitEmail({ id: `o-${50 + i}`, email: m }) })),
    ...[['o-11', 25], ['o-12', 990], ['o-13', 5], ['o-14', 130]].map(([id, amount]) => ({ key: `card-declined-${id}`, group: 'domain.card-declined', run: () => c.handleCheckout({ id, amount, quantity: 1, email: 'buyer@example.test' }) })),
    ...[['o-21', 75], ['o-22', 12]].map(([id, amount]) => ({
      key: `card-declined-reorder-${id}`, group: 'domain.card-declined', run: () => c.handleReorder({ id, amount, quantity: 1, email: 'buyer@example.test' }),
      limitation: { kind: 'over_split', note: 'same throw site (chargeCard) reached from handleReorder instead of handleCheckout: v1 uses up to 5 in-app frames including callers (S-7 J1)' },
    })),
    ...['sku-1', 'sku-2', 'sku-3'].map((sku, i) => ({ key: `stock-${sku}`, group: 'domain.out-of-stock', run: () => c.submitStock({ id: `o-${30 + i}`, sku, quantity: 2 + i }) })),
    ...[['prices.json', 'eu_vat'], ['prices.json', 'us_tax']].map(([src, key], i) => ({ key: `pricing-config-${i}`, group: 'domain.pricing-config', run: () => loadPricingConfig(src, key) })),
  ],
};
