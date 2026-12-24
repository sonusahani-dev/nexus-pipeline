export class ValidationError extends Error {
  constructor(message, field) { super(message); this.name = 'ValidationError'; this.field = field; }
}
export class PaymentDeclinedError extends Error {
  constructor(message, options) { super(message, options); this.name = 'PaymentDeclinedError'; }
}
export class GatewayError extends Error {
  constructor(message) { super(message); this.name = 'GatewayError'; }
}
export class InventoryError extends Error {
  constructor(message) { super(message); this.name = 'InventoryError'; }
}
export class ConfigError extends Error {
  constructor(message, options) { super(message, options); this.name = 'ConfigError'; }
}
