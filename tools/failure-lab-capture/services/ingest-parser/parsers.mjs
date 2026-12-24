// Body/config parsers of the ingest-parser demo service. None of them guards JSON.parse: bad input really throws.
import { logger } from '../_log.mjs';

const log = logger('ingest-parser');

export function parseWebhookBody(text) {
  log.info(`webhook body received bytes=${text.length}`);
  return JSON.parse(text);
}

export function parseConfigBlob(text) {
  log.info(`config blob received bytes=${text.length}`);
  const parsed = JSON.parse(text);
  return parsed.settings;
}

export async function readJsonResponse(base) {
  const res = await fetch(`${base}/badjson`);
  log.info(`upstream answered ${res.status} content-type=${res.headers.get('content-type')}`);
  return res.json();
}
