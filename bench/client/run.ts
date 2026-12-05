/**
 * Runner do benchmark de client (inspirado no js-framework-benchmark).
 *
 *   pnpm bench:client                                   # compila os apps e roda tudo
 *   node run.ts --apps vanilla,solid --iterations 20 --cpu-throttle 4
 *
 * Cada medição usa uma página nova. O tempo vai do clique até o primeiro
 * callback depois do próximo frame (requestAnimationFrame + setTimeout 0), o
 * que inclui script, estilo, layout e pintura daquele frame. É uma aproximação:
 * o js-framework-benchmark oficial lê o trace do Chrome, e dá pra evoluir pra isso depois.
 * Operações muito curtas ficam presas ao intervalo de frame (~16,7 ms a 60 Hz), por
 * isso também medimos o tempo só de JavaScript (até a fila de microtasks esvaziar).
 */
import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { chromium, type Browser, type Page } from 'playwright';

const ALL_APPS = ['vanilla', 'boson', 'solid', 'svelte'] as const;

const { values } = parseArgs({
  options: {
    apps: { type: 'string', default: ALL_APPS.join(',') },
    ops: { type: 'string' },
    iterations: { type: 'string', default: '10' },
    'cpu-throttle': { type: 'string', default: '1' },
  },
});

interface Op {
  readonly name: string;
  readonly description: string;
  /** Passos antes da medição (ids de botões clicados em sequência). */
  readonly prep: readonly string[];
  readonly measure: string;
  readonly expectRows: number;
}

const WARM = ['run', 'clear', 'run', 'clear', 'run', 'clear', 'run', 'clear', 'run', 'clear'];
const OPS: readonly Op[] = [
  { name: 'create1k', description: 'criar 1.000 linhas', prep: WARM, measure: 'run', expectRows: 1_000 },
  { name: 'replace1k', description: 'substituir 1.000 linhas', prep: [...WARM, 'run'], measure: 'run', expectRows: 1_000 },
  { name: 'update10th', description: 'atualizar cada 10ª linha', prep: ['run', 'update', 'update', 'update'], measure: 'update', expectRows: 1_000 },
  { name: 'swap', description: 'trocar 2 linhas', prep: ['run', 'swaprows', 'swaprows'], measure: 'swaprows', expectRows: 1_000 },
  { name: 'clear1k', description: 'limpar 1.000 linhas', prep: ['run'], measure: 'clear', expectRows: 0 },
  { name: 'create10k', description: 'criar 10.000 linhas', prep: [], measure: 'runlots', expectRows: 10_000 },
];

const apps = values.apps.split(',').map((a) => a.trim());
const ops = values.ops === undefined ? OPS : OPS.filter((o) => values.ops!.split(',').includes(o.name));
const iterations = Number(values.iterations);
const throttle = Number(values['cpu-throttle']);
const appsDir = fileURLToPath(new URL('./apps/', import.meta.url));

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

/** Servidor estático mínimo: /<app>/... -> apps/<app>/dist/... */
function serve(): Promise<Server> {
  const server = createServer(async (req, res) => {
    const [, app = '', ...rest] = (req.url ?? '/').split('?')[0]!.split('/');
    const file = normalize(join(appsDir, app, 'dist', rest.join('/') || 'index.html'));
    if (!file.startsWith(appsDir)) return void res.writeHead(403).end();
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function openApp(browser: Browser, base: string, app: string): Promise<Page> {
  const page = await browser.newPage();
  if (throttle > 1) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  }
  await page.goto(`${base}/${app}/`);
  await page.waitForSelector('#run');
  return page;
}

const nextFrame = (page: Page): Promise<void> =>
  page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0))));

interface Timing {
  /** Do clique até depois do próximo frame: script + estilo + layout + pintura. */
  total: number;
  /** Do clique até o JavaScript (task + microtasks) terminar, antes do estilo/layout. */
  script: number;
}

function clickAndTime(page: Page, id: string): Promise<Timing> {
  return page.evaluate(
    (buttonId) =>
      new Promise<Timing>((resolve) => {
        // JS termina no que vier primeiro: a próxima task (MessageChannel, roda depois das
        // microtasks) ou o início do rAF (que o Chrome antecipa quando a task foi longa).
        // Os dois acontecem antes de estilo/layout/pintura.
        let script = Infinity;
        const ch = new MessageChannel();
        ch.port1.onmessage = () => (script = Math.min(script, performance.now() - t0));
        const t0 = performance.now();
        document.getElementById(buttonId)!.click();
        ch.port2.postMessage(0);
        requestAnimationFrame(() => {
          script = Math.min(script, performance.now() - t0);
          setTimeout(() => resolve({ total: performance.now() - t0, script }), 0);
        });
      }),
    id,
  );
}

async function runOp(browser: Browser, base: string, app: string, op: Op): Promise<Timing[]> {
  const times: Timing[] = [];
  for (let i = 0; i < iterations; i++) {
    const page = await openApp(browser, base, app);
    for (const id of op.prep) {
      await page.click(`#${id}`);
      await nextFrame(page);
    }
    times.push(await clickAndTime(page, op.measure));
    const rows = await page.locator('#tbody > tr').count();
    await page.close();
    if (rows !== op.expectRows) {
      throw new Error(`${app}/${op.name}: esperava ${op.expectRows} linhas, achou ${rows}`);
    }
  }
  return times;
}

async function heapMB(browser: Browser, base: string, app: string, prep: readonly string[]): Promise<number> {
  const page = await openApp(browser, base, app);
  for (const id of prep) {
    await page.click(`#${id}`);
    await nextFrame(page);
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  await page.close();
  return usedSize / 1024 / 1024;
}

async function bundleKB(app: string): Promise<number> {
  const dir = join(appsDir, app, 'dist', 'assets');
  let total = 0;
  for (const f of await readdir(dir)) {
    if (f.endsWith('.js')) total += gzipSync(await readFile(join(dir, f)), { level: 9 }).length;
  }
  return total / 1024;
}

const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const fmt = (n: number, d = 1): string => n.toFixed(d);

const server = await serve();
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch();
const results: Record<string, Record<string, number>> = {};
const raw: Record<string, Record<string, Timing[]>> = {};

console.log(
  `Boson bench:client | Chromium ${browser.version()} | ${iterations} iterações | CPU throttle ${throttle}x\n`,
);

try {
  for (const app of apps) {
    results[app] = {};
    raw[app] = {};
    for (const op of ops) {
      const times = await runOp(browser, base, app, op);
      raw[app][op.name] = times;
      const total = median(times.map((t) => t.total));
      const script = median(times.map((t) => t.script));
      results[app][op.name] = total;
      results[app][`${op.name}:js`] = script;
      console.log(`  ${app.padEnd(8)} ${op.name.padEnd(11)} ${fmt(total).padStart(7)} ms total  ${fmt(script).padStart(7)} ms JS (medianas)`);
    }
    results[app]['memReady'] = await heapMB(browser, base, app, []);
    results[app]['mem1k'] = await heapMB(browser, base, app, ['run']);
    results[app]['bundle'] = await bundleKB(app);
  }
} finally {
  await browser.close();
  server.close();
}

const header = `| operação | ${apps.join(' | ')} |\n|---|${apps.map(() => '---:').join('|')}|`;
const line = (label: string, key: string, unit: string, d = 1): string => {
  const vals = apps.map((a) => results[a]![key]!);
  const best = Math.min(...vals);
  return `| ${label} | ${vals.map((v) => `${fmt(v, d)} ${unit} (${fmt(v / best, 2)}x)`).join(' | ')} |`;
};
const markdown = [
  '#### Tempo total até o próximo frame (mediana)',
  '',
  header,
  ...ops.map((o) => line(`${o.name}: ${o.description}`, o.name, 'ms')),
  '',
  '#### Só JavaScript (mediana)',
  '',
  header,
  ...ops.map((o) => line(`${o.name}: ${o.description}`, `${o.name}:js`, 'ms')),
  '',
  '#### Memória e tamanho',
  '',
  header,
  line('heap JS após carregar', 'memReady', 'MB', 2),
  line('heap JS com 1.000 linhas', 'mem1k', 'MB', 2),
  line('bundle JS (gzip)', 'bundle', 'KB', 1),
].join('\n');

console.log(`\n${markdown}\n`);

const outDir = fileURLToPath(new URL('../results/', import.meta.url));
await mkdir(outDir, { recursive: true });
const file = `${outDir}client-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
await writeFile(
  file,
  JSON.stringify({ env: { chromium: browser.version(), node: process.version, iterations, throttle }, results, raw }, null, 2),
);
console.log(`Resultados salvos em ${file}`);
