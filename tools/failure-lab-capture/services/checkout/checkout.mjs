import { logger } from '../_log.mjs';
import { chargeCard, reserveStock } from './payment.mjs';
import { validateEmail, validateQuantity } from './validators.mjs';

const log = logger('checkout');

export function placeOrder(order) {
  log.info(`placing order ${order.id}`);
  validateQuantity(order);
  validateEmail(order);
  return chargeCard(order);
}

export function handleCheckout(order) {
  log.info(`POST /checkout order=${order.id}`);
  return placeOrder(order);
}

export function handleReorder(order) {
  log.info(`POST /reorder order=${order.id}`);
  return placeOrder(order);
}

export function submitQuantity(order) { log.info(`validating quantity of order ${order.id}`); return validateQuantity(order); }
export function submitEmail(order) { log.info(`validating email of order ${order.id}`); return validateEmail(order); }
export function submitStock(order) { log.info(`reserving stock for order ${order.id}`); return reserveStock(order); }
