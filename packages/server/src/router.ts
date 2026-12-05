/**
 * Roteador: rotas estáticas num Map (um lookup), rotas dinâmicas numa árvore
 * por segmento com prioridade estático > parâmetro > curinga.
 *
 * O match não aloca arrays de segmentos (anda pela string com indexOf) e os
 * valores dos parâmetros vão para um array reutilizado. Cada rota tem uma
 * fábrica de params gerada por código (`{ id: v[0] }`), então o objeto de params
 * de uma rota sempre tem o mesmo formato (hidden class) e o acesso fica
 * monomórfico no handler.
 */

export type ParamsFactory = (values: readonly string[]) => Record<string, string>;

interface Node<R> {
  statics: Map<string, Node<R>> | null;
  param: Node<R> | null;
  paramName: string;
  wildcard: R | null;
  route: R | null;
}

const newNode = <R>(): Node<R> => ({ statics: null, param: null, paramName: '', wildcard: null, route: null });

export interface Match<R> {
  readonly route: R;
  /** Valores dos parâmetros na ordem do caminho. Válido só até o próximo `find`. */
  readonly values: readonly string[];
}

/** Gera `(v) => ({ "id": v[0], "slug": v[1] })` para nomes de parâmetro fixos. */
export function paramsFactory(names: readonly string[]): ParamsFactory {
  if (names.length === 0) {
    const empty = Object.freeze({});
    return () => empty;
  }
  const body = names.map((n, i) => `${JSON.stringify(n)}: v[${i}]`).join(', ');
  return new Function('v', `return { ${body} };`) as ParamsFactory;
}

export function paramNames(path: string): string[] {
  const names: string[] = [];
  for (const seg of path.split('/')) {
    if (seg.startsWith(':')) names.push(seg.slice(1));
    else if (seg === '*') names.push('*');
  }
  return names;
}

function decode(s: string): string {
  if (s.indexOf('%') === -1) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export class Router<R> {
  readonly #static = new Map<string, R>();
  readonly #root: Node<R> = newNode();
  readonly #values: string[] = [];
  readonly #match: { route: R; values: string[] } = { route: null as R, values: this.#values };

  add(path: string, route: R): void {
    if (!path.startsWith('/')) throw new Error(`o caminho precisa começar com "/": ${path}`);
    const segments = path.split('/').slice(1);
    const dynamic = segments.some((s) => s.startsWith(':') || s === '*');
    if (!dynamic) {
      if (this.#static.has(path)) throw new Error(`rota duplicada: ${path}`);
      this.#static.set(path, route);
      return;
    }
    let node = this.#root;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg === '*') {
        if (i !== segments.length - 1) throw new Error(`"*" só pode ser o último segmento: ${path}`);
        if (node.wildcard !== null) throw new Error(`rota duplicada: ${path}`);
        node.wildcard = route;
        return;
      }
      if (seg.startsWith(':')) {
        const name = seg.slice(1);
        if (name === '') throw new Error(`parâmetro sem nome: ${path}`);
        if (node.param === null) {
          node.param = newNode();
          node.param.paramName = name;
        } else if (node.param.paramName !== name) {
          throw new Error(`parâmetros com nomes diferentes na mesma posição (:${node.param.paramName} e :${name}): ${path}`);
        }
        node = node.param;
      } else {
        node.statics ??= new Map();
        let next = node.statics.get(seg);
        if (next === undefined) {
          next = newNode();
          node.statics.set(seg, next);
        }
        node = next;
      }
    }
    if (node.route !== null) throw new Error(`rota duplicada: ${path}`);
    node.route = route;
  }

  find(path: string): Match<R> | null {
    const s = this.#static.get(path);
    this.#values.length = 0;
    if (s !== undefined) {
      this.#match.route = s;
      return this.#match;
    }
    const r = this.#walk(this.#root, path, 1);
    if (r === null) return null;
    this.#match.route = r;
    return this.#match;
  }

  /** `start` aponta para o início do próximo segmento (depois da barra). */
  #walk(node: Node<R>, path: string, start: number): R | null {
    if (start > path.length) return node.route;
    const slash = path.indexOf('/', start);
    const end = slash === -1 ? path.length : slash;
    const values = this.#values;

    if (node.statics !== null) {
      const next = node.statics.get(path.slice(start, end));
      if (next !== undefined) {
        const r = slash === -1 ? next.route : this.#walk(next, path, end + 1);
        if (r !== null) return r;
      }
    }
    if (node.param !== null && end > start) {
      const len = values.length;
      values.push(decode(path.slice(start, end)));
      const r = slash === -1 ? node.param.route : this.#walk(node.param, path, end + 1);
      if (r !== null) return r;
      values.length = len; // backtrack
    }
    if (node.wildcard !== null) {
      values.push(decode(path.slice(start)));
      return node.wildcard;
    }
    return null;
  }
}
