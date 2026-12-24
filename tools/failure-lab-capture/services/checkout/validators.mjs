import { ValidationError } from './errors.mjs';

export function validateQuantity(order) {
  if (!(order.quantity > 0)) throw new ValidationError(`quantity must be positive, got ${order.quantity} for order ${order.id}`, 'quantity');
  return order;
}

export function validateEmail(order) {
  if (!String(order.email).includes('@')) throw new ValidationError(`email "${order.email}" is not valid for order ${order.id}`, 'email');
  return order;
}
