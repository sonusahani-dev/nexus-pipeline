import * as f from '../services/catalog-core/format.mjs';

const cyc = (n) => { const a = { id: n }; a.parent = a; return a; };

export default {
  id: 'type-range-failures',
  family: 'type-range',
  service: 'catalog-core',
  root_cause: 'Programming errors in catalog-core: TypeError (null/undefined dereference, not a function, invalid URL) and RangeError (invalid array length, call stack overflow, bad digits/count).',
  groups: {
    'core.customer-profile': 'formatCustomer reads customer.profile.name while profile is undefined',
    'core.badge-avatar': 'renderBadge (part avatar) reads user.profile.avatar.url while avatar is undefined',
    'core.badge-theme': 'renderBadge (other parts) reads user.settings.theme.name while settings is undefined: a DIFFERENT bug on another line of the same function',
    'core.hook-not-function': 'runHook calls plugin.onLoad() on plugins that define no onLoad',
    'core.cart-null-items': 'totalCart calls reduce on cart.items = null',
    'core.invalid-url': 'buildCallbackUrl passes a non-URL to new URL()',
    'core.invalid-array-length': 'allocateSlots creates new Array(n) with a negative or fractional n',
    'core.tree-recursion': 'flattenTree recurses forever on a cyclic parent chain (RangeError, call stack)',
    'core.path-recursion': 'walkPath recurses forever (RangeError, call stack): another function',
    'core.to-fixed-digits': 'formatMoney calls toFixed with digits outside 0..100',
    'core.repeat-count': 'padLabel repeats a string a negative number of times',
  },
  notes: 'Line numbers differ between the two renderBadge bugs; the v1 fingerprint ignores line numbers by design.',
  async setup() { return {}; },
  async teardown() {},
  cases: [
    ...[11, 12, 13].map((id) => ({ key: `customer-profile-${id}`, group: 'core.customer-profile', run: () => f.formatCustomer({ id }) })),
    ...[21, 22, 23].map((id) => ({ key: `badge-avatar-${id}`, group: 'core.badge-avatar', run: () => f.renderBadge({ id, profile: {} }, 'avatar') })),
    ...[31, 32].map((id) => ({
      key: `badge-theme-${id}`, group: 'core.badge-theme', run: () => f.renderBadge({ id, profile: { avatar: { url: 'u' } } }, 'theme'),
      limitation: { kind: 'over_merge', with_group: 'core.badge-avatar', note: 'two bugs in the same function on different lines share a fingerprint because v1 ignores line numbers (S-7 L2 family: same function, same type)' },
    })),
    ...['audit', 'billing', 'search'].map((name) => ({ key: `hook-${name}`, group: 'core.hook-not-function', run: () => f.runHook({ name }) })),
    ...['c-1', 'c-2', 'c-3'].map((id) => ({ key: `cart-null-${id}`, group: 'core.cart-null-items', run: () => f.totalCart({ id, items: null }) })),
    ...['not a url', '/relative/path', 'http://'].map((s, i) => ({ key: `invalid-url-${i}`, group: 'core.invalid-url', run: () => f.buildCallbackUrl(s) })),
    ...[-1, 2.5, -300].map((n, i) => ({ key: `array-length-${i}`, group: 'core.invalid-array-length', run: () => f.allocateSlots(n) })),
    ...[1, 2, 3].map((n) => ({ key: `tree-recursion-${n}`, group: 'core.tree-recursion', run: () => f.flattenTree(cyc(n)) })),
    ...[['a'], ['a', 'b']].map((p, i) => ({ key: `path-recursion-${i}`, group: 'core.path-recursion', run: () => f.walkPath(p) })),
    ...[101, 150, 1000].map((d) => ({ key: `to-fixed-${d}`, group: 'core.to-fixed-digits', run: () => f.formatMoney(12.5, d) })),
    ...[2, 5].map((w, i) => ({ key: `repeat-${i}`, group: 'core.repeat-count', run: () => f.padLabel('averyverylonglabel', w) })),
  ],
};
