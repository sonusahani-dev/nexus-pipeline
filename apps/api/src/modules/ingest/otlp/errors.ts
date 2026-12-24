/** Malformed OTLP input (400). Every decoder failure on untrusted input is one of these; anything else is a bug. */
export class OtlpDecodeError extends Error {
  constructor(message: string) { super(message); this.name = 'OtlpDecodeError'; }
}
/** Input that is well-formed but exceeds a documented bound (413). */
export class OtlpLimitError extends OtlpDecodeError {
  constructor(message: string) { super(message); this.name = 'OtlpLimitError'; }
}
