// Bounded protobuf wire-format reader (decision: docs/OTLP-DECODER-DECISION.md, alternative (a)).
// Safety properties: every read is checked against the limit of the CURRENT message (never the buffer end), lengths are validated
// against the remaining bytes before anything is sliced, groups and reserved wire types are rejected, varints are at most 10 bytes,
// the total number of fields read per request is budgeted, and strings are decoded from at most `maxStringBytes` bytes.
import { OtlpDecodeError, OtlpLimitError } from './errors.js';
import { OTLP_LIMITS } from './limits.js';

const UTF8 = new TextDecoder('utf-8'); // non-fatal: invalid sequences become U+FFFD (a bad log line must not drop its whole batch)

export class Reader {
  pos = 0;
  lim: number;
  fields = 0;

  constructor(readonly buf: Buffer) { this.lim = buf.length; }

  /** Runs `h` for every field of the message that ends at the current limit. `h` returns false to have the field skipped by wire type. */
  walk(h: (field: number, wt: number) => boolean): void {
    while (this.pos < this.lim) {
      if (++this.fields > OTLP_LIMITS.maxFields) throw new OtlpLimitError('too many protobuf fields in one request');
      const tag = this.varint();
      if (tag > 0xffffffff) throw new OtlpDecodeError('invalid field tag');
      const field = Math.floor(tag / 8);
      const wt = tag % 8;
      if (field === 0) throw new OtlpDecodeError('invalid field number 0');
      if (!h(field, wt)) this.skip(wt);
    }
    if (this.pos !== this.lim) throw new OtlpDecodeError('message overruns its length');
  }

  /** Reads a length-delimited field and runs `fn` confined to its bytes. */
  sub(fn: () => void): void {
    const [s, e] = this.range();
    const savedPos = this.pos;
    const savedLim = this.lim;
    this.pos = s;
    this.lim = e;
    fn();
    if (this.pos !== e) throw new OtlpDecodeError('embedded message overruns its length');
    this.pos = savedPos;
    this.lim = savedLim;
  }

  /** Length-delimited payload [start, end) after validating the length against the remaining bytes. */
  range(): [number, number] {
    const len = this.varint();
    if (len > this.lim - this.pos) throw new OtlpDecodeError('truncated length-delimited field');
    const s = this.pos;
    this.pos += len;
    return [s, s + len];
  }

  /** Varint as a JS number (exact up to 2^53; larger values are only ever compared against bounds or ignored). */
  varint(): number {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.lim) throw new OtlpDecodeError('truncated varint');
      const b = this.buf[this.pos++]!;
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
    throw new OtlpDecodeError('varint longer than 10 bytes');
  }

  /** Varint as an exact 64-bit unsigned bigint. */
  varintBig(): bigint {
    let result = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.lim) throw new OtlpDecodeError('truncated varint');
      const b = this.buf[this.pos++]!;
      result |= BigInt(b & 0x7f) << BigInt(7 * i);
      if (b < 0x80) return BigInt.asUintN(64, result);
    }
    throw new OtlpDecodeError('varint longer than 10 bytes');
  }

  fixed64(): bigint {
    if (this.lim - this.pos < 8) throw new OtlpDecodeError('truncated fixed64');
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  double(): number {
    if (this.lim - this.pos < 8) throw new OtlpDecodeError('truncated double');
    const v = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return v;
  }

  /** UTF-8 string, at most `maxBytes` bytes of it decoded (the rest of the field is skipped). */
  string(maxBytes: number = OTLP_LIMITS.maxStringBytes): string {
    const [s, e] = this.range();
    const end = Math.min(e, s + maxBytes);
    const out = UTF8.decode(this.buf.subarray(s, end));
    return end < e ? out.replace(/�+$/, '') : out;
  }

  /** Lowercase hex of a bytes field of exactly `len` bytes; undefined for any other length or all zeros (OTLP: all-zero ids are invalid/absent). */
  hexId(len: number): string | undefined {
    const [s, e] = this.range();
    if (e - s !== len) return undefined;
    const hex = this.buf.toString('hex', s, e);
    return /^0+$/.test(hex) ? undefined : hex;
  }

  skip(wt: number): void {
    switch (wt) {
      case 0: this.varint(); return;
      case 1: if (this.lim - this.pos < 8) throw new OtlpDecodeError('truncated fixed64'); this.pos += 8; return;
      case 2: this.range(); return;
      case 5: if (this.lim - this.pos < 4) throw new OtlpDecodeError('truncated fixed32'); this.pos += 4; return;
      default: throw new OtlpDecodeError(`unsupported protobuf wire type ${wt}`);
    }
  }

  /** Known fields must arrive with their schema wire type: a mismatch is malformed input, not an unknown field. */
  need(wt: number, expected: number, what: string): void {
    if (wt !== expected) throw new OtlpDecodeError(`${what}: unexpected wire type ${wt}`);
  }
}
