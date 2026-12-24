// Pattern- and key-based redaction for AI Evidence Packs (AI-GOVERNANCE section 4, SECURITY.md section 7).
// Applied BEFORE hashing, persisting, or sending any data to an LLM provider.

const SENSITIVE_KEY_RE =
  /^(authorization|cookie|set-cookie|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session|credential|ssn|credit[_-]?card)$/i;

const PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const CONN_STR_RE = /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s"'`]+:[^\s"'`@]+@[^\s"'`]+/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/g;
const LUHN_CANDIDATE_RE = /\b(?:\d[ -]?){13,19}\b/g;

function isLuhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

/**
 * Redacts sensitive patterns from free text and truncates to `maxChars` (default 500).
 */
export function redactText(raw: string, maxChars = 500): string {
  let text = String(raw ?? '');
  text = text.replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED_PRIVATE_KEY]');
  text = text.replace(CONN_STR_RE, (m) => {
    const protoEnd = m.indexOf('://');
    const at = m.indexOf('@');
    return `${m.slice(0, protoEnd + 3)}***:***@${m.slice(at + 1)}`;
  });
  text = text.replace(BEARER_RE, 'Bearer [REDACTED]');
  text = text.replace(JWT_RE, '[REDACTED_JWT]');
  text = text.replace(AWS_KEY_RE, '[REDACTED_AWS_KEY]');
  text = text.replace(EMAIL_RE, '<email>');
  text = text.replace(IPV4_RE, '<ip>');
  text = text.replace(LUHN_CANDIDATE_RE, (match) => {
    const digits = match.replace(/[^0-9]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && isLuhnValid(digits)) {
      return '[REDACTED_PAN]';
    }
    return match;
  });

  if (text.length > maxChars) {
    return `${text.slice(0, maxChars - 3)}...`;
  }
  return text;
}

/**
 * Recursively redacts an attribute map / JSON object using key-based denylist + pattern redaction.
 */
export function redactAttributes(obj: unknown, depth = 0): unknown {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return redactText(obj, 500);
  if (typeof obj !== 'object') return obj;
  if (depth > 6) return '[TRUNCATED]';
  if (Array.isArray(obj)) return obj.slice(0, 20).map((v) => redactAttributes(v, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactAttributes(v, depth + 1);
    }
  }
  return out;
}
