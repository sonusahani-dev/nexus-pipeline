import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from '../lib/deps.mjs';
import * as s from '../services/file-storage/storage.mjs';

const scratchAbs = () => path.join(REPO_ROOT, s.SCRATCH);

export default {
  id: 'fs-failures',
  family: 'file-system',
  service: 'file-storage',
  root_cause: 'Real file-system errors from the file-storage service on a scratch directory it controls: ENOENT, EISDIR, a permission error on a read-only file, ENOTDIR.',
  groups: {
    'fs.template-enoent': 'loadTemplate (async) reads a template file that does not exist (ENOENT, the file name varies)',
    'fs.template-enoent-sync': 'loadTemplateSync reads a missing template synchronously: a different function and call style',
    'fs.manifest-eisdir': 'readManifest reads a path that is a directory (EISDIR)',
    'fs.report-readonly': 'saveReport writes to a read-only file (EPERM on Windows, EACCES on POSIX)',
    'fs.uploads-enotdir': 'listUploads lists a path that is a regular file (ENOTDIR)',
    'fs.tail-template-enoent': 'loadTemplateTail: missing template, but the promise is returned without await so the stack has no frame of the service (only node:fs internals and the caller)',
    'fs.tail-manifest-eisdir': 'readManifestTail: reading a directory (EISDIR), same missing-frame pattern: a different root cause with the same stack shape',
    'fs.spool-enoent': 'scanSpool lists a missing directory synchronously (ENOENT)',
  },
  notes: 'The permission error code is OS dependent (EPERM on Windows); the root cause and the label are not. Fixtures were captured on Windows.',
  async setup() {
    fs.rmSync(scratchAbs(), { recursive: true, force: true });
    fs.mkdirSync(path.join(scratchAbs(), 'templates'), { recursive: true });
    fs.mkdirSync(path.join(scratchAbs(), 'manifests'), { recursive: true });
    fs.writeFileSync(path.join(scratchAbs(), 'plain.txt'), 'x');
    fs.writeFileSync(path.join(scratchAbs(), 'locked.txt'), 'x');
    fs.chmodSync(path.join(scratchAbs(), 'locked.txt'), 0o444);
    return {};
  },
  async teardown() {
    try { fs.chmodSync(path.join(scratchAbs(), 'locked.txt'), 0o666); } catch { /* ignore */ }
    fs.rmSync(scratchAbs(), { recursive: true, force: true });
  },
  cases: [
    ...['welcome', 'invoice', 'reset-link', 'digest'].map((n) => ({ key: `template-${n}`, group: 'fs.template-enoent', run: () => s.loadTemplate(n) })),
    ...['welcome', 'receipt'].map((n) => ({ key: `template-sync-${n}`, group: 'fs.template-enoent-sync', run: () => s.loadTemplateSync(n) })),
    ...['manifests', 'templates', '.'].map((d, i) => ({ key: `manifest-dir-${i}`, group: 'fs.manifest-eisdir', run: () => s.readManifest(d) })),
    ...['a', 'b', 'c'].map((n) => ({ key: `report-readonly-${n}`, group: 'fs.report-readonly', run: () => s.saveReport('locked.txt', `body ${n}`) })),
    ...['plain.txt', 'locked.txt'].map((f, i) => ({ key: `uploads-notdir-${i}`, group: 'fs.uploads-enotdir', run: () => s.listUploads(f) })),
    ...['welcome', 'digest'].map((n) => ({
      key: `tail-template-${n}`, group: 'fs.tail-template-enoent', run: () => s.loadTemplateTail(n),
      limitation: { kind: 'over_merge', with_group: 'fs.tail-manifest-eisdir', note: 'return fsp.readFile(...) without await in an async function leaves no async frame of the service: the only in-app frames are the callers, shared by unrelated failures (S-7 L1 family; common real-world code pattern)' },
    })),
    ...['manifests', '.'].map((d, i) => ({ key: `tail-manifest-${i}`, group: 'fs.tail-manifest-eisdir', run: () => s.readManifestTail(d) })),
    ...['inbox', 'outbox'].map((d) => ({ key: `spool-${d}`, group: 'fs.spool-enoent', run: () => s.scanSpool(d) })),
  ],
};
