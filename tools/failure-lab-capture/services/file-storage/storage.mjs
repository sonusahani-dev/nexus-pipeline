// File-storage demo service: real fs calls on paths under tools/failure-lab-capture/.scratch (relative to the repo root, the capture cwd).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../_log.mjs';

const log = logger('file-storage');
export const SCRATCH = 'tools/failure-lab-capture/.scratch';

export async function loadTemplate(name) {
  log.info(`load template ${name}`);
  return await fsp.readFile(path.posix.join(SCRATCH, 'templates', `${name}.html`), 'utf8');
}

/** Same failure as loadTemplate but the promise is returned WITHOUT await: V8 then records no async frame for this function. */
export async function loadTemplateTail(name) {
  log.info(`load template (tail) ${name}`);
  return fsp.readFile(path.posix.join(SCRATCH, 'templates', `${name}.html`), 'utf8');
}

export function loadTemplateSync(name) {
  log.info(`load template (sync) ${name}`);
  return fs.readFileSync(path.posix.join(SCRATCH, 'templates', `${name}.html`), 'utf8');
}

export async function readManifest(dirName) {
  log.info(`read manifest ${dirName}`);
  return await fsp.readFile(path.posix.join(SCRATCH, dirName), 'utf8');
}

export async function readManifestTail(dirName) {
  log.info(`read manifest (tail) ${dirName}`);
  return fsp.readFile(path.posix.join(SCRATCH, dirName), 'utf8');
}

export async function saveReport(fileName, body) {
  log.info(`save report ${fileName}`);
  return await fsp.writeFile(path.posix.join(SCRATCH, fileName), body);
}

export async function listUploads(fileName) {
  log.info(`list uploads in ${fileName}`);
  return await fsp.readdir(path.posix.join(SCRATCH, fileName));
}

export function scanSpool(dirName) {
  log.info(`scan spool ${dirName}`);
  return fs.readdirSync(path.posix.join(SCRATCH, dirName));
}
