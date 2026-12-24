// Pricing module of the checkout service. Release 2.1.0 introduces a regression in applyCoupon (synthetic BAD RELEASE scenario);
// 2.1.1 is the hotfix that guards the missing coupon but introduces a range check bug of its own.
import { logger } from '../_log.mjs';
import { ValidationError } from './errors.mjs';

const log = logger('checkout-pricing');

export function applyCoupon(order, release) {
  log.info(`applyCoupon order=${order.id} release=${release}`);
  if (release === '2.1.1') {
    if (!order.coupon) return order.total;
    if (order.coupon.percent > 100) throw new ValidationError(`coupon percent ${order.coupon.percent} out of range for order ${order.id}`, 'coupon');
    return order.total;
  }
  const discount = order.total * (order.coupon.percent / 100); // 2.1.0 regression: assumes every order carries a coupon
  return order.total - discount;
}
