/**
 * Protocolo mínimo entre o runner e o processo do servidor:
 * - o servidor envia { type: 'ready', scenarios } quando está ouvindo;
 * - o runner envia { type: 'exit' } para encerrar limpo (os perfis do V8 só são gravados assim);
 * - o runner envia { type: 'stats' } e recebe { type: 'stats', rss, heapUsed, cpuUser, cpuSystem, time }.
 * Assim memória e CPU são medidos de dentro do processo, igual no Linux e no macOS.
 */
export interface StatsMessage {
  readonly type: 'stats';
  readonly rss: number;
  readonly heapUsed: number;
  readonly cpuUser: number;
  readonly cpuSystem: number;
  readonly time: number;
}

export interface ReadyMessage {
  readonly type: 'ready';
  readonly scenarios: readonly string[];
}

export function port(): number {
  return Number(process.env['PORT'] ?? 3000);
}

export function ready(scenarios: readonly string[]): void {
  process.on('message', (msg: { type?: string }) => {
    // Saída limpa: necessária para --cpu-prof / --heap-prof gravarem o arquivo.
    if (msg.type === 'exit') process.exit(0);
    if (msg.type !== 'stats') return;
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const stats: StatsMessage = {
      type: 'stats',
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      cpuUser: cpu.user,
      cpuSystem: cpu.system,
      time: performance.now(),
    };
    process.send?.(stats);
  });
  const msg: ReadyMessage = { type: 'ready', scenarios };
  if (process.send) process.send(msg);
  else console.log(`ouvindo na porta ${port()} (${scenarios.join(', ')})`);
}
