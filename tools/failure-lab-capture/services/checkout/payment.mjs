import { logger } from '../_log.mjs';
import { GatewayError, InventoryError, PaymentDeclinedError, ConfigError } from './errors.mjs';

const log = logger('checkout');

export function chargeCard(order) {
  log.info(`charging ${order.amount} for order ${order.id}`);
  try {
    throw new GatewayError(`issuer declined transaction ${order.id}-${order.amount}`);
  } catch (cause) {
    throw new PaymentDeclinedError(`card declined for order ${order.id}`, { cause });
  }
}

export function reserveStock(order) {
  log.info(`reserving ${order.sku} for order ${order.id}`);
  throw new InventoryError(`${order.sku} is out of stock (requested ${order.quantity})`);
}

export function loadPricingConfig(source, key) {
  log.info(`loading pricing config ${key} from ${source}`);
  try {
    try {
      throw new Error(`key ${key} missing in ${source}`);
    } catch (inner) {
      throw new ConfigError(`pricing table unreadable`, { cause: inner });
    }
  } catch (middle) {
    throw new ConfigError(`pricing config ${key} not loaded`, { cause: middle });
  }
}
