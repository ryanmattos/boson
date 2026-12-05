/**
 * Runner do benchmark de servidor.
 *
 *   pnpm bench:server                                  # todos os alvos e cenários
 *   pnpm bench:server --targets boson,fastify --scenarios json --duration 20
 *
 * Para cada alvo x cenário: sobe o servidor num processo filho, aquece, mede com
 * autocannon e coleta CPU e memória de dentro do processo via IPC.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import autocannon from 'autocannon';
import { scenarios } from './scenarios.ts';
import type { ReadyMessage, StatsMessage } from './servers/_ipc.ts';

const ALL_TARGETS = ['node-http', 'boson', 'boson-node', 'fastify', 'hono', 'uws'] as const;

const { values } = parseArgs({
  options: {
    targets: { type: 'string', default: ALL_TARGETS.join(',') },
    scenarios: { type: 'string', default: scenarios.map((s) => s.name).join(',') },
    duration: { type: 'string', default: '10' },
    warmup: { type: 'string', default: '3' },
    connections: { type: 'string', default: '100' },
    pipelining: { type: 'string', default: '1' },
    workers: { type: 'string', default: String(Math.max(0, Math.min(4, Math.floor(os.cpus().length / 2) - 1))) },
    runs: { type: 'string', default: '1' },
    port: { type: 'string', default: '3737' },
  },
});

const cfg = {
  targets: values.targets.split(',').map((t) => t.trim()),
  scenarios: values.scenarios.split(',').map((s) => s.trim()),
  duration: Number(values.duration),
  warmup: Number(values.warmup),
  connections: Number(values.connections),
  pipelining: Number(values.pipelining),
  workers: Number(values.workers),
  runs: Math.max(1, Number(values.runs)),
  port: Number(values.port),
};

interface Row {
  target: string;
  scenario: string;
  reqPerSec: number;
  latencyP50: number;
  latencyP99: number;
  throughputMBs: number;
  cpuPercent: number;
  /** Microssegundos de CPU do servidor por request: não depende de o gerador estar saturado. */
  cpuMicrosPerReq: number;
  peakRssMB: number;
  errors: number;
  non2xx: number;
  /** CPU do gerador de carga. Perto de 100% por thread = o gerador virou o gargalo, não o servidor. */
  loaderCpuPercent: number;
}

function serverPath(target: string): string {
  return fileURLToPath(new URL(`./servers/${target}.ts`, import.meta.url));
}

function startServer(target: string): Promise<{ child: ChildProcess; supported: readonly string[] }> {
  return new Promise((resolve, reject) => {
    const child = fork(serverPath(target), {
      env: { ...process.env, PORT: String(cfg.port), NODE_ENV: 'production' },
      execArgv: ['--conditions=development'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timeout ao iniciar ${target}`));
    }, 15_000);
    child.once('message', (msg: ReadyMessage) => {
      clearTimeout(timer);
      resolve({ child, supported: msg.scenarios });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${target} saiu com código ${code}\n${stderr.trim()}`));
    });
  });
}

function stats(child: ChildProcess): Promise<StatsMessage> {
  return new Promise((resolve) => {
    const onMsg = (msg: StatsMessage): void => {
      if (msg.type !== 'stats') return;
      child.off('message', onMsg);
      resolve(msg);
    };
    child.on('message', onMsg);
    child.send({ type: 'stats' });
  });
}

function stopServer(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.removeAllListeners('exit');
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
}

function load(path: string, duration: number): Promise<autocannon.Result> {
  return autocannon({
    url: `http://127.0.0.1:${cfg.port}${path}`,
    connections: cfg.connections,
    pipelining: cfg.pipelining,
    duration,
    ...(cfg.workers > 0 ? { workers: cfg.workers } : {}),
  });
}

async function measureMedian(target: string, scenarioName: string): Promise<Row | undefined> {
  const runs: Row[] = [];
  for (let i = 0; i < cfg.runs; i++) {
    const row = await measure(target, scenarioName);
    if (row === undefined) return undefined;
    runs.push(row);
  }
  runs.sort((a, b) => a.reqPerSec - b.reqPerSec);
  return runs[Math.floor(runs.length / 2)];
}

async function measure(target: string, scenarioName: string): Promise<Row | undefined> {
  const scenario = scenarios.find((s) => s.name === scenarioName);
  if (scenario === undefined) throw new Error(`cenário desconhecido: ${scenarioName}`);

  const { child, supported } = await startServer(target);
  try {
    if (!supported.includes(scenarioName)) return undefined;

    if (cfg.warmup > 0) await load(scenario.path, cfg.warmup);

    const before = await stats(child);
    let peakRss = before.rss;
    const sampler = setInterval(() => {
      void stats(child).then((s) => (peakRss = Math.max(peakRss, s.rss)));
    }, 250);
    const loaderBefore = process.cpuUsage();
    const loaderStart = performance.now();
    const result = await load(scenario.path, cfg.duration);
    const loaderCpu = process.cpuUsage(loaderBefore);
    const loaderWall = (performance.now() - loaderStart) * 1000;
    clearInterval(sampler);
    const after = await stats(child);
    peakRss = Math.max(peakRss, after.rss);

    const cpuMicros = after.cpuUser + after.cpuSystem - (before.cpuUser + before.cpuSystem);
    const wallMicros = (after.time - before.time) * 1000;

    return {
      target,
      scenario: scenarioName,
      reqPerSec: result.requests.average,
      latencyP50: result.latency.p50,
      latencyP99: result.latency.p99,
      throughputMBs: result.throughput.average / 1024 / 1024,
      cpuPercent: (cpuMicros / wallMicros) * 100,
      cpuMicrosPerReq: cpuMicros / Math.max(1, result.requests.total),
      peakRssMB: peakRss / 1024 / 1024,
      errors: result.errors + result.timeouts,
      non2xx: result.non2xx,
      loaderCpuPercent: ((loaderCpu.user + loaderCpu.system) / loaderWall) * 100,
    };
  } finally {
    await stopServer(child);
  }
}

const fmt = (n: number, d = 0): string =>
  n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

function table(rows: readonly Row[], scenarioName: string): string {
  const best = Math.max(...rows.map((r) => r.reqPerSec));
  const lines = [
    `### ${scenarioName}`,
    '',
    '| alvo | req/s | rel. | p50 (ms) | p99 (ms) | MB/s | CPU % | µs CPU/req | RSS pico (MB) | erros | CPU gerador % |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...[...rows]
      .sort((a, b) => b.reqPerSec - a.reqPerSec)
      .map(
        (r) =>
          `| ${r.target} | ${fmt(r.reqPerSec)} | ${fmt((r.reqPerSec / best) * 100)}% | ${fmt(r.latencyP50, 2)} | ${fmt(r.latencyP99, 2)} | ${fmt(r.throughputMBs, 1)} | ${fmt(r.cpuPercent)} | ${fmt(r.cpuMicrosPerReq, 2)} | ${fmt(r.peakRssMB, 1)} | ${r.errors + r.non2xx} | ${fmt(r.loaderCpuPercent)} |`,
      ),
    '',
  ];
  return lines.join('\n');
}

const env = {
  node: process.version,
  v8: process.versions.v8,
  platform: `${os.platform()} ${os.release()} ${os.arch()}`,
  cpu: `${os.cpus()[0]?.model ?? '?'} x${os.cpus().length}`,
  memoryGB: Math.round(os.totalmem() / 1024 ** 3),
  date: new Date().toISOString(),
  config: cfg,
};

console.log(
  `Boson bench:server | Node ${env.node} (V8 ${env.v8}) | ${env.cpu} | ` +
    `${cfg.connections} conexões, pipelining ${cfg.pipelining}, ${cfg.duration}s (+${cfg.warmup}s aquecimento), ` +
    `${cfg.workers} workers no gerador, mediana de ${cfg.runs} rodada(s)\n`,
);

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor < 26) {
  console.log(`Aviso: rodando no Node ${process.version}; o projeto usa o Node 26 (veja .nvmrc). Resultados não são comparáveis.\n`);
}

const rows: Row[] = [];
for (const scenarioName of cfg.scenarios) {
  for (const target of cfg.targets) {
    process.stdout.write(`  ${scenarioName.padEnd(10)} ${target.padEnd(10)} `);
    try {
      const row = await measureMedian(target, scenarioName);
      if (row === undefined) {
        console.log('n/a (cenário ainda não suportado)');
        continue;
      }
      rows.push(row);
      console.log(
        `${fmt(row.reqPerSec).padStart(9)} req/s  p99 ${fmt(row.latencyP99, 2)} ms  ${fmt(row.cpuMicrosPerReq, 2)} µs CPU/req`,
      );
    } catch (err) {
      console.log(`pulado: ${(err as Error).message.split('\n')[0]}`);
    }
  }
}

const markdown = cfg.scenarios
  .map((s) => rows.filter((r) => r.scenario === s))
  .filter((r) => r.length > 0)
  .map((r) => table(r, r[0]!.scenario))
  .join('\n');

console.log(`\n${markdown}`);

const loaderLimit = 90 * Math.max(1, cfg.workers);
if (rows.some((r) => r.loaderCpuPercent >= loaderLimit)) {
  console.log(
    `Aviso: o gerador de carga passou de ${loaderLimit}% de CPU em algum alvo, então o gargalo pode ser ele e não o servidor.\n` +
      'Aumente --workers ou use um gerador nativo (oha, wrk) em outra máquina para comparar os alvos mais rápidos.\n',
  );
}

const outDir = fileURLToPath(new URL('../results/', import.meta.url));
await mkdir(outDir, { recursive: true });
const file = `${outDir}server-${env.date.replace(/[:.]/g, '-')}.json`;
await writeFile(file, JSON.stringify({ env, rows }, null, 2));
console.log(`Resultados salvos em ${file}`);
