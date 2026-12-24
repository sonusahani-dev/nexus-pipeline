// Generates the dependency-cruiser config from matrix.json so the ADR-001 module matrix is the single source of truth.
// Run from the repo root (relative POSIX paths are required: absolute Windows paths defeat the '/modules/' regexes).
// CI must use the 'err' reporter (the 'json' reporter exits 0 even with violations): see S-8 finding F-S8-1.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { _source, ...matrix } = JSON.parse(fs.readFileSync(path.join(here, 'matrix.json'), 'utf8'));
const modules = Object.keys(matrix);

const forbidden = [];
for (const from of modules) {
  const allowed = new Set([from, 'platform', ...matrix[from]]);
  const denied = modules.filter((m) => !allowed.has(m));
  if (denied.length) {
    forbidden.push({
      name: `boundary-${from}-must-not-import-${denied.join('-or-')}`,
      severity: 'error',
      comment: `ADR-001 matrix: ${from} may only import ${[...allowed].join(', ')}`,
      from: { path: `(^|/)modules/${from}/` },
      to: { path: `(^|/)modules/(${denied.join('|')})/` },
    });
  }
}
// Deep imports: outside code may only import a module through its public index.
forbidden.push({
  name: 'no-deep-imports-into-other-modules',
  severity: 'error',
  comment: 'ADR-001: modules expose a public index; deep imports into another module are forbidden',
  from: { path: '(^|/)modules/([^/]+)/' },
  to: { path: '(^|/)modules/[^/]+/(?!index\\.)', pathNot: ['(^|/)modules/$2/'] },
});
forbidden.push({ name: 'no-circular', severity: 'error', from: {}, to: { circular: true } });

const config = { forbidden, options: { doNotFollow: { path: 'node_modules' }, tsPreCompilationDeps: false } };
fs.writeFileSync(path.join(here, '.dependency-cruiser.cjs'), `module.exports = ${JSON.stringify(config, null, 2)};\n`);
console.log(`wrote ${forbidden.length} rules for ${modules.length} modules (${_source.slice(0, 40)}...)`);
