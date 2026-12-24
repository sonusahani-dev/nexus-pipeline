export class RepositoryError extends Error {
  constructor(message, options) { super(message, options); this.name = 'RepositoryError'; }
}
export class DependencyError extends Error {
  constructor(message, options) { super(message, options); this.name = 'DependencyError'; }
}
export class PoolExhaustedError extends Error {
  constructor(message, options) { super(message, options); this.name = 'PoolExhaustedError'; }
}
