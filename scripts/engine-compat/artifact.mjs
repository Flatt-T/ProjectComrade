// Reproduces the Dockerfile recipe:
// find packages/fusion/dist packages/contracts/dist -type f -name "*.js" -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2];
const files = [];
const walk = rel => { for (const n of readdirSync(join(root, rel))) { const r = `${rel}/${n}`; if (statSync(join(root, r)).isDirectory()) walk(r); else if (n.endsWith('.js')) files.push(r); } };
walk('packages/fusion/dist'); walk('packages/contracts/dist');
files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const lines = files.map(f => `${createHash('sha256').update(readFileSync(join(root, f))).digest('hex')}  ${f}\n`).join('');
console.log(createHash('sha256').update(lines).digest('hex'), files.length, 'files');
