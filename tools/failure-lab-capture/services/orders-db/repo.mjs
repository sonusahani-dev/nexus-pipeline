// Orders repository against the real local PostgreSQL (scratch schema cap_scratch, created and dropped by the capture script).
import { pg } from '../../lib/deps.mjs';
import { logger } from '../_log.mjs';
import { DependencyError, PoolExhaustedError, RepositoryError } from './errors.mjs';

const log = logger('orders-db');

export async function connectClient(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/** Wrapped: the repository converts the driver error into a domain error at a known throw site. */
export async function getRevenueReport(client, timeoutMs, sleepSeconds = 1) {
  log.info(`revenue report start window=${timeoutMs}ms`);
  try {
    await client.query(`SET statement_timeout = ${Number(timeoutMs)}`);
    return await client.query('SELECT pg_sleep($1)', [sleepSeconds]);
  } catch (cause) {
    log.error(`revenue report failed: ${cause.message}`);
    throw new RepositoryError(`revenue report failed (${cause.code})`, { cause });
  } finally {
    await client.query('SET statement_timeout = 0').catch(() => undefined);
  }
}

/** Raw: the driver error escapes unwrapped (stack contains only pg internals). */
export async function getRevenueReportRaw(client, timeoutMs, sleepSeconds = 1) {
  log.info(`raw revenue report window=${timeoutMs}ms`);
  try {
    await client.query(`SET statement_timeout = ${Number(timeoutMs)}`);
    return await client.query('SELECT pg_sleep($1)', [sleepSeconds]);
  } finally {
    await client.query('SET statement_timeout = 0').catch(() => undefined);
  }
}

export async function listOrdersByRegion(client, region) {
  try {
    return await client.query('SELECT id, region_code FROM cap_scratch.cap_orders WHERE region_code = $1', [region]);
  } catch (cause) {
    log.error(`listOrdersByRegion(${region}) failed: ${cause.message}`);
    throw new RepositoryError(`cannot list orders for region ${region}`, { cause });
  }
}

export async function listOrdersByRegionRaw(client, region) {
  log.info(`raw list orders region=${region}`);
  return client.query('SELECT id, region_code FROM cap_scratch.cap_orders WHERE region_code = $1', [region]);
}

/** Bug on purpose: the search term is concatenated into the SQL unquoted. */
export async function searchOrders(client, term) {
  try {
    return await client.query(`SELECT id FROM cap_scratch.cap_orders WHERE note = ${term}`);
  } catch (cause) {
    log.error(`searchOrders failed for term "${term}": ${cause.message}`);
    throw new RepositoryError(`order search failed`, { cause });
  }
}

export async function searchOrdersRaw(client, term) {
  log.info(`raw search term=${term}`);
  return client.query(`SELECT id FROM cap_scratch.cap_orders WHERE note = ${term}`);
}

export async function insertOrder(client, id, sku) {
  try {
    return await client.query('INSERT INTO cap_scratch.cap_orders (id, sku, note) VALUES ($1, $2, $3)', [id, sku, 'created by orders-db']);
  } catch (cause) {
    log.warn(`insertOrder(${id}) failed: ${cause.message}`);
    throw new RepositoryError(`order ${id} was not created`, { cause });
  }
}

export async function addOrderItem(client, orderId) {
  try {
    return await client.query('INSERT INTO cap_scratch.cap_items (order_id) VALUES ($1)', [orderId]);
  } catch (cause) {
    log.warn(`addOrderItem(${orderId}) failed: ${cause.message}`);
    throw new RepositoryError(`item for order ${orderId} was not added`, { cause });
  }
}

/** Two concurrent callers moving stock in opposite order deadlock; PostgreSQL aborts one of them (40P01). */
export async function transferStock(client, from, to, pauseMs) {
  try {
    await client.query('BEGIN');
    await client.query('UPDATE cap_scratch.cap_stock SET qty = qty - 1 WHERE sku = $1', [from]);
    await new Promise((r) => setTimeout(r, pauseMs));
    await client.query('UPDATE cap_scratch.cap_stock SET qty = qty + 1 WHERE sku = $1', [to]);
    await client.query('COMMIT');
  } catch (cause) {
    await client.query('ROLLBACK').catch(() => undefined);
    log.error(`transferStock aborted: ${cause.message}`);
    throw new RepositoryError(`stock transfer aborted by the database (${cause.code})`, { cause });
  }
}

export async function openConnection(port) {
  try {
    const client = new pg.Client({ host: '127.0.0.1', port, user: 'cap_user', database: 'cap_db', connectionTimeoutMillis: 1000 });
    await client.connect();
    return client;
  } catch (cause) {
    log.error(`database unreachable on port ${port}: ${cause.message}`);
    throw new DependencyError(`orders database unreachable`, { cause });
  }
}

export async function openConnectionRaw(port) {
  log.info(`raw connect port=${port}`);
  const client = new pg.Client({ host: '127.0.0.1', port, user: 'cap_user', database: 'cap_db', connectionTimeoutMillis: 1000 });
  await client.connect();
  return client;
}

/** Pool of one connection that a long query holds: the next caller waits connectionTimeoutMillis and fails. */
export async function runWithPool(url, holdMs, waitMs) {
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 5000 });
  const held = await pool.connect(); // the only connection is now busy
  pool.options.connectionTimeoutMillis = waitMs; // callers that find the pool exhausted give up after waitMs
  const hold = held.query('SELECT pg_sleep($1)', [holdMs / 1000]).catch(() => undefined);
  try {
    log.info(`pool busy, second caller waits ${waitMs}ms`);
    try {
      const c = await pool.connect();
      c.release();
    } catch (cause) {
      log.error(`pool exhausted: ${cause.message}`);
      throw new PoolExhaustedError(`no connection available within ${waitMs}ms`, { cause });
    }
  } finally {
    await hold;
    held.release();
    await pool.end();
  }
}
