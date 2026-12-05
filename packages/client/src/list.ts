/**
 * Listas com chave: `each(() => rows(), (row) => html\`<tr>...</tr>\`)`.
 *
 * Cada item é renderizado uma vez, dentro do seu próprio escopo reativo (os
 * effects da linha morrem junto com ela). Quando a lista muda, a reconciliação:
 *   - trata os casos comuns sem diff: lista vazia (limpa tudo de uma vez),
 *     lista nova sobre vazia (cria tudo num fragment) e substituição total;
 *   - no caso geral, mapeia chaves antigas -> posição, calcula a maior
 *     subsequência crescente (LIS) das posições reaproveitadas e só move os
 *     nós que estão fora dela. Trocar duas linhas = 2 inserções no DOM.
 */
import { effect, root, signal, untrack, type Accessor, type Setter } from './reactive.ts';
import { directive, type Directive } from './template.ts';

interface Row<T> {
  item: T;
  key: unknown;
  node: Node;
  dispose: () => void;
  setIndex: Setter<number> | null;
}

export interface EachOptions<T> {
  /** Chave do item. Padrão: o próprio item (identidade do objeto). */
  readonly key?: (item: T) => unknown;
}

export function each<T>(
  list: Accessor<readonly T[]>,
  render: (item: T, index: Accessor<number>) => Node,
  options: EachOptions<T> = {},
): Directive {
  const keyOf = options.key ?? ((item: T) => item);
  const wantsIndex = render.length > 1;

  return directive((end) => {
    let rows: Row<T>[] = [];

    const create = (item: T, i: number): Row<T> =>
      root((dispose) => {
        let setIndex: Setter<number> | null = null;
        let index: Accessor<number> = () => i;
        if (wantsIndex) [index, setIndex] = signal(i);
        const node = render(item, index);
        return { item, key: keyOf(item), node, dispose, setIndex };
      });

    effect(() => {
      const items = list();
      untrack(() => {
        rows = reconcile(end, rows, items, keyOf, create);
      });
    });
  });
}

function reconcile<T>(
  end: Comment,
  old: Row<T>[],
  items: readonly T[],
  keyOf: (item: T) => unknown,
  create: (item: T, i: number) => Row<T>,
): Row<T>[] {
  const parent = end.parentNode!;
  const n = items.length;

  // Caso 1: esvaziou. Se a lista é tudo o que o pai tem, limpa com uma operação só.
  if (n === 0) {
    if (old.length === 0) return old;
    if (old.length > 0 && parent.firstChild === old[0]!.node && end.nextSibling === null && old[old.length - 1]!.node.nextSibling === end) {
      (parent as Element).textContent = '';
      parent.appendChild(end);
    } else {
      for (const r of old) parent.removeChild(r.node);
    }
    for (const r of old) r.dispose();
    return [];
  }

  // Caso 2: lista nova sobre vazia: cria tudo num fragment e insere de uma vez.
  if (old.length === 0) {
    const rows = new Array<Row<T>>(n);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < n; i++) {
      const r = create(items[i]!, i);
      rows[i] = r;
      frag.appendChild(r.node);
    }
    parent.insertBefore(frag, end);
    return rows;
  }

  // Prefixo e sufixo iguais não precisam de nada (caso comum: atualizar ou adicionar no fim).
  let start = 0;
  let oldEnd = old.length - 1;
  let newEnd = n - 1;
  while (start <= oldEnd && start <= newEnd && old[start]!.key === keyOf(items[start]!)) start++;
  while (oldEnd >= start && newEnd >= start && old[oldEnd]!.key === keyOf(items[newEnd]!)) {
    oldEnd--;
    newEnd--;
  }

  const rows = new Array<Row<T>>(n);
  for (let i = 0; i < start; i++) rows[i] = old[i]!;
  for (let i = newEnd + 1, j = oldEnd + 1; i < n; i++, j++) rows[i] = old[j]!;

  if (start > newEnd) {
    // Só remoções no meio.
    for (let j = start; j <= oldEnd; j++) {
      parent.removeChild(old[j]!.node);
      old[j]!.dispose();
    }
    updateIndexes(rows, start);
    return rows;
  }

  // Mapa chave -> posição antiga, só do trecho do meio.
  const oldIndex = new Map<unknown, number>();
  for (let j = start; j <= oldEnd; j++) oldIndex.set(old[j]!.key, j);

  const count = newEnd - start + 1;
  const sources = new Int32Array(count).fill(-1); // posição antiga de cada novo (ou -1)
  let reused = 0;
  for (let i = start; i <= newEnd; i++) {
    const j = oldIndex.get(keyOf(items[i]!));
    if (j !== undefined) {
      sources[i - start] = j;
      rows[i] = old[j]!;
      oldIndex.delete(old[j]!.key);
      reused++;
    }
  }

  // O que sobrou no mapa não existe mais.
  for (const j of oldIndex.values()) {
    parent.removeChild(old[j]!.node);
    old[j]!.dispose();
  }

  // Substituição total (nenhuma chave reaproveitada): cria tudo num fragment.
  if (reused === 0) {
    const frag = document.createDocumentFragment();
    for (let i = start; i <= newEnd; i++) {
      const r = create(items[i]!, i);
      rows[i] = r;
      frag.appendChild(r.node);
    }
    const anchor = newEnd + 1 < n ? rows[newEnd + 1]!.node : end;
    parent.insertBefore(frag, anchor);
    updateIndexes(rows, start);
    return rows;
  }

  // Quem está na LIS fica parado; o resto é movido ou criado, de trás para frente.
  const keep = lis(sources);
  let k = keep.length - 1;
  for (let i = count - 1; i >= 0; i--) {
    const pos = start + i;
    const anchor = pos + 1 < n ? rows[pos + 1]!.node : end;
    if (sources[i] === -1) {
      const r = create(items[pos]!, pos);
      rows[pos] = r;
      parent.insertBefore(r.node, anchor);
    } else if (k >= 0 && keep[k] === i) {
      k--;
    } else {
      parent.insertBefore(rows[pos]!.node, anchor);
    }
  }
  updateIndexes(rows, start);
  return rows;
}

function updateIndexes<T>(rows: Row<T>[], from: number): void {
  for (let i = from; i < rows.length; i++) rows[i]!.setIndex?.(i);
}

/** Índices (em `a`) da maior subsequência crescente, ignorando -1. O(n log n). */
function lis(a: Int32Array): number[] {
  const tails: number[] = []; // índice em `a` do menor final de subsequência de cada tamanho
  const prev = new Int32Array(a.length).fill(-1);
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!;
    if (v === -1) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (a[tails[mid]!]! < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const out = new Array<number>(tails.length);
  let i = tails.length === 0 ? -1 : tails[tails.length - 1]!;
  for (let k = tails.length - 1; k >= 0; k--) {
    out[k] = i;
    i = prev[i]!;
  }
  return out;
}

export { lis as _lis };
