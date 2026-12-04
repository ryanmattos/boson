/**
 * Compila o crate Rust e copia a biblioteca para `boson.node`.
 *   node build.ts           # release (LTO, opt-level 3)
 *   node build.ts --debug   # debug, compila mais rápido
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const debug = process.argv.includes('--debug');
const root = fileURLToPath(new URL('.', import.meta.url));
execFileSync('cargo', ['build', ...(debug ? [] : ['--release'])], { cwd: root, stdio: 'inherit' });

const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
const prefix = process.platform === 'win32' ? '' : 'lib';
const lib = `${root}target/${debug ? 'debug' : 'release'}/${prefix}boson_native.${ext}`;
copyFileSync(lib, `${root}boson.node`);
console.log(`boson.node <- ${lib}`);
