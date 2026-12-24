import { applyCoupon } from '../services/checkout/pricing.mjs';

const deployment = (version, status, note) => ({
  release: `checkout@${version}`, version, status, source: 'synthetic', synthetic: true,
  deployed_at: version === '2.1.0' ? '2026-11-18T08:55:00.000Z' : '2026-11-18T09:20:00.000Z', note,
});

export default {
  id: 'bad-release',
  family: 'bad-release',
  service: 'checkout',
  root_cause: 'SIMULATED bad release: checkout 2.1.0 removed the missing-coupon guard in applyCoupon, so every order without a coupon throws a TypeError right after the deploy; the hotfix 2.1.1 guards it but adds a coupon range check that rejects percent > 100.',
  groups: {
    'release.coupon-regression': 'applyCoupon in release 2.1.0 dereferences order.coupon.percent on orders without a coupon (TypeError, order ids vary)',
    'release.coupon-range': 'applyCoupon in release 2.1.1 rejects coupon percent above 100 (ValidationError): a different problem after the hotfix',
  },
  notes: 'The code paths and errors are real; only the deployment records are synthetic and labeled synthetic:true (the deployment API arrives with task 3.12). Release strings come from the version passed to the service, 2.1.0 and 2.1.1.',
  async setup() { return {}; },
  async teardown() {},
  cases: [
    ...['o-101', 'o-102', 'o-103', 'o-104', 'o-105', 'o-106'].map((id) => ({
      key: `coupon-regression-${id}`, group: 'release.coupon-regression', version: '2.1.0',
      deployment: deployment('2.1.0', 'succeeded', 'synthetic bad release: guard removed in applyCoupon'),
      run: () => applyCoupon({ id, total: 100 }, '2.1.0'),
    })),
    ...[['o-201', 150], ['o-202', 250]].map(([id, percent]) => ({
      key: `coupon-range-${id}`, group: 'release.coupon-range', version: '2.1.1',
      deployment: deployment('2.1.1', 'succeeded', 'synthetic hotfix release with a range check'),
      run: () => applyCoupon({ id, total: 100, coupon: { percent } }, '2.1.1'),
    })),
  ],
};
