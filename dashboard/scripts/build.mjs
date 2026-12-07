import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = new URL('../', import.meta.url);
await rm(new URL('dist/', root), { recursive: true, force: true });
await mkdir(new URL('dist/', root), { recursive: true });
await cp(new URL('dashboard/', root), new URL('dist/', root), { recursive: true });
console.log(`Built ${fileURLToPath(new URL('dist/', root))}`);
