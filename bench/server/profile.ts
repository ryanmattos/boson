/**
 * Perfila um alvo do benchmark de servidor sob carga.
 *
 *   pnpm bench:profile                                  # boson, plaintext, perfil de CPU
 *   pnpm bench:profile --target fastify --scenario json --mode deopt
 *
 * Modos:
 *   cpu   --cpu-prof: gera .cpuprofile (abra no Chrome DevTools > Performance, ou em https://www.speedscope.app)
 *   heap  --heap-prof: gera .heapprofile (Chrome DevTools > Memory) com as alocações por função
 *   deopt --trace-opt --trace-deopt: log de quais funções o TurboFan/Maglev otimizou e por que desotimizou
 *   gc    --trace-gc: uma linha por coleta de lixo (scavenge / mark-compact) e quanto tempo levou
 *
 * Tudo vai para profiles/<data>-<alvo>-<cenário>-<modo>/.
 */
import { fork } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import autocannon from 'autocannon';
import { scenarios } from './scenarios.ts';

const MODES = {
  cpu: ['--cpu-prof', '--cpu-prof-interval=100'],
  heap: ['--heap-prof'],
  deopt: ['--trace-opt', '--trace-deopt'],
  gc: ['--trace-gc'],
} as const satisfies Record<string, readonly string[]>;
type Mode = keyof typeof MODES;

const { values } = parseArgs({
  options: {
    target: { type: 'string', default: 'boson' },
    scenario: { type: 'string', default: 'plaintext' },
    mode: { type: 'string', default: 'cpu' },
    duration: { type: 'string', default: '10' },
    connections: { type: 'string', default: '100' },
    port: { type: 'string', default: '3738' },
  },
});

if (!(values.mode in MODES)) {
  throw new Error(`modo inválido: ${values.mode} (use ${Object.keys(MODES).join(', ')})`);
}
const mode = values.mode as Mode;
const scenario = scenarios.find((s) => s.name === values.scenario);
if (scenario === undefined) throw new Error(`cenário desconhecido: ${values.scenario}`);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = fileURLToPath(
  new URL(`../../profiles/${stamp}-${values.target}-${scenario.name}-${mode}/`, import.meta.url),
);
await mkdir(outDir, { recursive: true });

const dirFlag = mode === 'cpu' ? [`--cpu-prof-dir=${outDir}`] : mode === 'heap' ? [`--heap-prof-dir=${outDir}`] : [];
const child = fork(
  fileURLToPath(new URL(`./servers/${values.target}.ts`, import.meta.url)),
  {
    env: { ...process.env, PORT: values.port, NODE_ENV: 'production' },
    execArgv: ['--conditions=development', ...MODES[mode], ...dirFlag],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  },
);
if (mode === 'deopt' || mode === 'gc') {
  const log = createWriteStream(`${outDir}${mode}.log`);
  child.stdout?.pipe(log);
} else {
  child.stdout?.resume();
}
child.stderr?.pipe(process.stderr);

await new Promise<void>((resolve, reject) => {
  child.once('message', () => resolve());
  child.once('exit', (code) => reject(new Error(`${values.target} saiu com código ${code}`)));
});

console.log(`Perfilando ${values.target} / ${scenario.name} (${mode}) por ${values.duration}s...`);
const result = await autocannon({
  url: `http://127.0.0.1:${values.port}${scenario.path}`,
  connections: Number(values.connections),
  duration: Number(values.duration),
});
console.log(`${Math.round(result.requests.average).toLocaleString('en-US')} req/s durante o perfil (o profiler deixa mais lento).`);

child.removeAllListeners('exit');
await new Promise<void>((resolve) => {
  child.once('exit', () => resolve());
  child.send({ type: 'exit' });
});
console.log(`Arquivos em ${outDir}`);
