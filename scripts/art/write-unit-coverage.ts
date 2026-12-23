// Writes docs/persistent-world/PW37-unit-coverage.md (run from apps/web with vite-node).
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { coverage, markdown } from './unit-coverage';

const out = fileURLToPath(new URL('../../docs/persistent-world/PW37-unit-coverage.md', import.meta.url));
const rows = coverage();
writeFileSync(out, markdown(rows));
console.log(`${rows.length} units -> ${out}`);
