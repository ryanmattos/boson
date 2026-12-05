/**
 * Dados compartilhados por todas as implementações do benchmark de client.
 * Gerador determinístico (mulberry32), para que todo framework renderize as mesmas linhas.
 */
export interface RowData {
  id: number;
  label: string;
}

const A = ['rápido', 'leve', 'enxuto', 'quente', 'frio', 'veloz', 'preciso', 'novo', 'antigo', 'estável', 'raro', 'puro'];
const C = ['vermelho', 'azul', 'verde', 'amarelo', 'roxo', 'branco', 'preto', 'laranja', 'cinza', 'dourado', 'prata'];
const N = ['bóson', 'fóton', 'elétron', 'quark', 'glúon', 'múon', 'neutrino', 'píon', 'káon', 'próton', 'nêutron', 'táon'];

let seed = 0x5eed;
function random(max: number): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (((t ^ (t >>> 14)) >>> 0) % max) | 0;
}

let nextId = 1;
export function buildData(count: number): RowData[] {
  const data = new Array<RowData>(count);
  for (let i = 0; i < count; i++) {
    data[i] = { id: nextId++, label: `${A[random(A.length)]} ${C[random(C.length)]} ${N[random(N.length)]}` };
  }
  return data;
}
