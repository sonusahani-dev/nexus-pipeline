import net from 'node:net';
import { pg } from '../lib/deps.mjs';
import { devDatabaseUrl } from '../lib/env.mjs';
import * as repo from '../services/orders-db/repo.mjs';

const SCHEMA = 'cap_scratch';

async function closedPort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function deadlockPair(url, a, b) {
  const c1 = await repo.connectClient(url);
  const c2 = await repo.connectClient(url);
  try {
    const results = await Promise.allSettled([repo.transferStock(c1, a, b, 100), repo.transferStock(c2, b, a, 400)]);
    const failed = results.find((r) => r.status === 'rejected');
    if (!failed) throw new Error('no deadlock happened');
    throw failed.reason;
  } finally { await c1.end(); await c2.end(); }
}

export default {
  id: 'db-failures',
  family: 'database',
  service: 'orders-db',
  root_cause: 'Faults in the orders repository against the real local PostgreSQL: statement timeouts, schema/SQL bugs, constraint violations, deadlocks, refused connections and pool exhaustion.',
  groups: {
    'db.report-timeout': 'getRevenueReport runs a query longer than statement_timeout; PostgreSQL cancels it (57014); wrapped in RepositoryError',
    'db.undefined-column': 'listOrdersByRegion selects a column (region_code) that does not exist in the scratch table (42703); wrapped',
    'db.search-syntax': 'searchOrders concatenates the term unquoted into SQL; the PostgreSQL error depends on the term (42601 syntax error for 5x and it\'s, 42703 column does not exist for hello); wrapped',
    'db.unique-order': 'insertOrder inserts an already existing primary key (23505); wrapped',
    'db.fk-order-item': 'addOrderItem references a missing order (23503); wrapped',
    'db.deadlock-transfer': 'two concurrent transferStock calls lock the same two rows in opposite order (40P01); wrapped',
    'db.connect-refused': 'openConnection targets a closed port (ECONNREFUSED); wrapped in DependencyError',
    'db.pool-exhausted': 'runWithPool: the single pooled connection is held by a long query, the second caller times out; wrapped in PoolExhaustedError',
    'db.raw-report-timeout': 'getRevenueReportRaw: statement timeout (57014) escapes UNWRAPPED, stack has only pg internals',
    'db.raw-undefined-column': 'listOrdersByRegionRaw: missing column (42703) escapes UNWRAPPED',
    'db.raw-search-syntax': 'searchOrdersRaw: the same unquoted-term defect; the PostgreSQL error depends on the term (42601 syntax error for 7z, 42703 column does not exist for abc) and escapes UNWRAPPED',
    'db.raw-connect-refused': 'openConnectionRaw: ECONNREFUSED escapes UNWRAPPED',
  },
  notes: 'All SQL runs as the dev owner role against schema cap_scratch (created and dropped by the capture script; nothing outside cap_* objects is touched). Raw (unwrapped) driver errors have no in-app frame: documented limitation L1 of S-7.',
  async setup() {
    const url = devDatabaseUrl();
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    await admin.query(`CREATE TABLE ${SCHEMA}.cap_orders (id int PRIMARY KEY, sku text NOT NULL, note text)`);
    await admin.query(`CREATE TABLE ${SCHEMA}.cap_items (id serial PRIMARY KEY, order_id int NOT NULL REFERENCES ${SCHEMA}.cap_orders(id))`);
    await admin.query(`CREATE TABLE ${SCHEMA}.cap_stock (sku text PRIMARY KEY, qty int NOT NULL)`);
    await admin.query(`INSERT INTO ${SCHEMA}.cap_orders (id, sku, note) VALUES (1, 'sku-a', 'first'), (2, 'sku-b', 'second')`);
    await admin.query(`INSERT INTO ${SCHEMA}.cap_stock (sku, qty) VALUES ('sku-a', 10), ('sku-b', 10), ('sku-c', 10), ('sku-d', 10)`);
    const client = await repo.connectClient(url);
    return { url, admin, client };
  },
  async teardown(env) {
    await env.client.end().catch(() => undefined);
    await env.admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => undefined);
    await env.admin.end().catch(() => undefined);
  },
  cases: [
    ...[20, 40, 60, 80].map((ms) => ({ key: `report-timeout-${ms}ms`, group: 'db.report-timeout', run: (e) => repo.getRevenueReport(e.client, ms, 1) })),
    ...['EU', 'US-WEST', 'APAC'].map((r) => ({ key: `undefined-column-${r}`, group: 'db.undefined-column', run: (e) => repo.listOrdersByRegion(e.client, r) })),
    ...['hello', '5x', "it's"].map((t, i) => ({ key: `search-syntax-${i}`, group: 'db.search-syntax', run: (e) => repo.searchOrders(e.client, t) })),
    ...[1, 2, 2].map((id, i) => ({ key: `unique-order-${i}`, group: 'db.unique-order', run: (e) => repo.insertOrder(e.client, id, `sku-${i}`) })),
    ...[999, 1000, 4242].map((id) => ({ key: `fk-order-item-${id}`, group: 'db.fk-order-item', run: (e) => repo.addOrderItem(e.client, id) })),
    { key: 'deadlock-ab', group: 'db.deadlock-transfer', run: (e) => deadlockPair(e.url, 'sku-a', 'sku-b') },
    { key: 'deadlock-cd', group: 'db.deadlock-transfer', run: (e) => deadlockPair(e.url, 'sku-c', 'sku-d') },
    ...[0, 1, 2].map((i) => ({ key: `connect-refused-${i}`, group: 'db.connect-refused', run: async () => repo.openConnection(await closedPort()) })),
    ...[[400, 40], [600, 60], [500, 30]].map(([hold, wait]) => ({ key: `pool-exhausted-${hold}-${wait}`, group: 'db.pool-exhausted', run: (e) => repo.runWithPool(e.url, hold, wait) })),
    // raw driver errors (no in-app frame)
    ...[20, 50].map((ms) => ({ key: `raw-report-timeout-${ms}ms`, group: 'db.raw-report-timeout', run: (e) => repo.getRevenueReportRaw(e.client, ms, 1) })),
    ...['EU', 'APAC'].map((r) => ({ key: `raw-undefined-column-${r}`, group: 'db.raw-undefined-column', run: (e) => repo.listOrdersByRegionRaw(e.client, r) })),
    ...['abc', '7z'].map((t, i) => ({
      key: `raw-search-syntax-${i}`, group: 'db.raw-search-syntax', run: (e) => repo.searchOrdersRaw(e.client, t),
      limitation: { kind: 'over_merge', with_group: 'db.raw-undefined-column', note: 'both raw functions return client.query(...) without await: the stack holds only pg internals (and harness callers), so two unrelated SQL errors share a fingerprint (S-7 L1 family)' },
    })),
    ...[0, 1].map((i) => ({ key: `raw-connect-refused-${i}`, group: 'db.raw-connect-refused', run: async () => repo.openConnectionRaw(await closedPort()) })),
  ],
};
