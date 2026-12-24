// Catalog formatting helpers with real programming bugs (null derefs, wrong types, bad ranges).
import { logger } from '../_log.mjs';

const log = logger('catalog-core');

export function formatCustomer(customer) {
  log.info(`format customer ${customer.id}`);
  return customer.profile.name.toUpperCase();
}

/** Two different bugs in one function: line A (avatar missing) and line B (settings missing). */
export function renderBadge(user, part) {
  log.info(`render badge ${user.id} part=${part}`);
  if (part === 'avatar') {
    return user.profile.avatar.url;
  }
  return user.settings.theme.name;
}

export function runHook(plugin) {
  log.info(`run hook of plugin ${plugin.name}`);
  return plugin.onLoad();
}

export function totalCart(cart) {
  log.info(`total cart ${cart.id}`);
  return cart.items.reduce((sum, item) => sum + item.price, 0);
}

export function buildCallbackUrl(input) {
  log.info(`build callback url from "${input}"`);
  return new URL(input).href;
}

export function allocateSlots(count) {
  log.info(`allocate ${count} slots`);
  return new Array(count).fill(0);
}

export function flattenTree(node, depth = 0) {
  if (depth === 0) log.info(`flatten tree from node ${node.id}`);
  return [node.id, ...flattenTree(node.parent ?? node, depth + 1)];
}

export function walkPath(path, depth = 0) {
  if (depth === 0) log.info(`walk path of length ${path.length}`);
  return walkPath(path.slice(0, 2), depth + 1);
}

export function formatMoney(amount, digits) {
  log.info(`format money ${amount}`);
  return amount.toFixed(digits);
}

export function padLabel(label, width) {
  log.info(`pad label ${label}`);
  return label + ' '.repeat(width - label.length);
}
