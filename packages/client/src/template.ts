/**
 * Templates com tagged template literals, compilados uma vez por ponto de uso.
 *
 *   html`<tr class=${() => sel() === id ? 'ativo' : ''}><td>${() => row.label()}</td></tr>`
 *
 * Na primeira execução de cada `html\`...\`` (identificado pelo objeto
 * TemplateStringsArray, que o JS garante ser o mesmo a cada chamada daquele
 * trecho de código) o template é:
 *   1. transformado em HTML com marcadores no lugar dos buracos;
 *   2. parseado UMA vez num <template>;
 *   3. percorrido para achar o caminho de cada buraco (índices de filhos);
 *   4. convertido numa função gerada (`new Function`) que, dado um clone, chega
 *      em cada nó com uma cadeia fixa de firstChild/nextSibling.
 * Depois disso, cada uso é só `cloneNode(true)` + essa função + ligar os
 * valores: nada de parse, nada de querySelector, nada de virtual DOM.
 *
 * Valores que são funções viram effects que atualizam só aquele nó.
 */
import { effect, root, untrack } from './reactive.ts';

const DIRECTIVE: unique symbol = Symbol('boson.directive');

/** Algo que sabe se instalar num ponto do DOM (ex.: listas com `each`). */
export interface Directive {
  readonly [DIRECTIVE]: (marker: Comment) => void;
}

export function directive(install: (marker: Comment) => void): Directive {
  return { [DIRECTIVE]: install };
}

export type Child = Node | string | number | boolean | null | undefined | Directive | readonly Child[] | (() => Child);

type Hole =
  | { readonly kind: 'node' }
  | { readonly kind: 'attr'; readonly name: string }
  | { readonly kind: 'prop'; readonly name: string }
  | { readonly kind: 'event'; readonly name: string };

interface Compiled {
  readonly template: HTMLTemplateElement;
  readonly holes: readonly Hole[];
  readonly walk: (root: Node) => Node[];
  readonly single: boolean;
}

const cache = new WeakMap<TemplateStringsArray, Compiled>();
const ATTR_RE = /([.@]?[\w:-]+)\s*=\s*(["']?)$/;

function holeFor(raw: string): Hole {
  if (raw.startsWith('@')) return { kind: 'event', name: raw.slice(1) };
  if (raw.startsWith('.')) return { kind: 'prop', name: raw.slice(1) };
  if (raw.startsWith('on') && raw.length > 2) return { kind: 'event', name: raw.slice(2).toLowerCase() };
  return { kind: 'attr', name: raw };
}

function compileTemplate(strings: TemplateStringsArray): Compiled {
  let html = '';
  const holes: Hole[] = [];
  let inTag = false;
  let quote = '';
  let skip = ''; // aspa de fechamento a remover do começo do próximo pedaço
  for (let i = 0; i < strings.length; i++) {
    let s = strings[i]!;
    if (skip !== '') {
      // Valores parciais (`title="a ${x} b"`) não são suportados: use `title=${() => `a ${x()} b`}`.
      if (!s.startsWith(skip)) throw new Error(`atributo com buraco precisa conter só o buraco: ...${strings[i - 1]!.slice(-30)}\${...}${s.slice(0, 10)}`);
      s = s.slice(1);
      skip = '';
    }
    // Acompanha se estamos dentro de uma tag, para saber se o buraco é atributo ou conteúdo.
    for (let j = 0; j < s.length; j++) {
      const c = s[j];
      if (quote !== '') {
        if (c === quote) quote = '';
      } else if (inTag && (c === '"' || c === "'")) {
        quote = c;
      } else if (c === '<') {
        inTag = true;
      } else if (c === '>') {
        inTag = false;
      }
    }
    if (i === strings.length - 1) {
      html += s;
      break;
    }
    if (inTag) {
      const m = ATTR_RE.exec(s);
      if (m === null) throw new Error(`buraco dentro de tag sem "nome=": ...${s.slice(-30)}`);
      holes.push(holeFor(m[1]!));
      // `nome=${...}` vira o atributo marcador `data-bN` (sem valor).
      html += `${s.slice(0, m.index)}data-b${holes.length - 1}`;
      if (m[2] !== '') {
        quote = ''; // a aspa aberta antes do buraco é fechada pelo próximo pedaço
        skip = m[2]!;
      }
    } else {
      html += `${s}<!--b${holes.length}-->`;
      holes.push({ kind: 'node' });
    }
  }
  return finish(html, holes);
}

function finish(html: string, holes: Hole[]): Compiled {
  const template = document.createElement('template');
  template.innerHTML = html.trim();
  const paths: number[][] = new Array(holes.length);

  // Acha cada marcador e guarda o caminho (índices de filhos a partir da raiz).
  const visit = (node: Node, path: number[]): void => {
    if (node.nodeType === 8) {
      const m = /^b(\d+)$/.exec((node as Comment).data);
      if (m !== null) paths[Number(m[1])] = path;
    } else if (node.nodeType === 1) {
      const el = node as Element;
      for (const attr of [...el.attributes]) {
        const m = /^data-b(\d+)$/.exec(attr.name);
        if (m !== null) {
          paths[Number(m[1])] = path;
          el.removeAttribute(attr.name);
        }
      }
    }
    let i = 0;
    for (let c = node.firstChild; c !== null; c = c.nextSibling, i++) visit(c, [...path, i]);
  };
  visit(template.content, []);
  for (let i = 0; i < holes.length; i++) {
    if (paths[i] === undefined) throw new Error(`buraco ${i} do template não foi encontrado (HTML inválido?)`);
  }

  // Gera `r => { const n0 = r.firstChild; const n1 = n0.nextSibling.firstChild; ...; return [..] }`,
  // reaproveitando prefixos de caminho já percorridos.
  const lines: string[] = [];
  const known = new Map<string, string>([['', 'r']]);
  let v = 0;
  const ensure = (path: number[]): string => {
    const key = path.join(',');
    const hit = known.get(key);
    if (hit !== undefined) return hit;
    const parent = ensure(path.slice(0, -1));
    const idx = path[path.length - 1]!;
    // Tenta partir de um irmão anterior já conhecido (nextSibling a partir dele).
    let from = `${parent}.firstChild`;
    let steps = idx;
    for (let k = idx - 1; k >= 0; k--) {
      const sib = known.get([...path.slice(0, -1), k].join(','));
      if (sib !== undefined) {
        from = sib;
        steps = idx - k;
        break;
      }
    }
    const name = `n${v++}`;
    lines.push(`const ${name} = ${from}${'.nextSibling'.repeat(steps)};`);
    known.set(key, name);
    return name;
  };
  const order = paths.map((p) => ensure(p));
  const walk = new Function('r', `${lines.join('\n')}\nreturn [${order.join(', ')}];`) as (root: Node) => Node[];
  const single = template.content.childNodes.length === 1;
  return { template, holes, walk, single };
}

// ---------------------------------------------------------------------------
// Inserção de conteúdo dinâmico

/** Nós atualmente renderizados por um buraco de conteúdo. */
type Current = Node | Node[] | null;

function remove(current: Current): void {
  if (current === null) return;
  if (Array.isArray(current)) for (const n of current) n.parentNode?.removeChild(n);
  else current.parentNode?.removeChild(current);
}

function toNodes(value: Child, out: Node[]): void {
  if (value === null || value === undefined || value === false || value === true) return;
  if (Array.isArray(value)) {
    for (const v of value) toNodes(v, out);
  } else if (typeof value === 'object' && 'nodeType' in value) {
    if ((value as Node).nodeType === 11) out.push(...(value as DocumentFragment).childNodes);
    else out.push(value as Node);
  } else if (typeof value === 'function') {
    out.push(document.createTextNode(String(untrack(value as () => Child) ?? '')));
  } else {
    out.push(document.createTextNode(String(value)));
  }
}

/** Atualiza o conteúdo antes de `marker`, reaproveitando o nó de texto quando dá. */
function insert(marker: Comment, value: Child, current: Current): Current {
  const parent = marker.parentNode!;
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value);
    if (current !== null && !Array.isArray(current) && current.nodeType === 3) {
      if ((current as Text).data !== text) (current as Text).data = text;
      return current;
    }
    remove(current);
    const node = document.createTextNode(text);
    parent.insertBefore(node, marker);
    return node;
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    remove(current);
    return null;
  }
  if (typeof value === 'object' && DIRECTIVE in value) {
    remove(current);
    (value as Directive)[DIRECTIVE](marker);
    return null;
  }
  const nodes: Node[] = [];
  toNodes(value, nodes);
  remove(current);
  for (const n of nodes) parent.insertBefore(n, marker);
  return nodes.length === 1 ? nodes[0]! : nodes;
}

// ---------------------------------------------------------------------------
// Eventos delegados: um listener por tipo no document, em vez de um por elemento.

const DELEGATED = new Set(['click', 'dblclick', 'input', 'change', 'keydown', 'keyup', 'submit', 'pointerdown', 'pointerup']);
const installed = new Set<string>();

function delegate(type: string): void {
  if (installed.has(type)) return;
  installed.add(type);
  document.addEventListener(type, (e) => {
    const key = `__b_${type}`;
    let node = e.target as (Node & Record<string, unknown>) | null;
    // Sobe a árvore procurando handlers, respeitando stopPropagation.
    while (node !== null) {
      const h = node[key] as ((e: Event) => void) | undefined;
      if (h !== undefined) {
        Object.defineProperty(e, 'currentTarget', { configurable: true, value: node });
        h.call(node, e);
        if (e.cancelBubble) return;
      }
      node = node.parentNode as (Node & Record<string, unknown>) | null;
    }
  });
}

function bindEvent(el: Element, name: string, handler: unknown): void {
  if (typeof handler !== 'function') return;
  if (DELEGATED.has(name)) {
    delegate(name);
    (el as unknown as Record<string, unknown>)[`__b_${name}`] = handler;
  } else {
    el.addEventListener(name, handler as EventListener);
  }
}

function setAttr(el: Element, name: string, value: unknown): void {
  if (value === null || value === undefined || value === false) el.removeAttribute(name);
  else el.setAttribute(name, value === true ? '' : String(value));
}

// ---------------------------------------------------------------------------

/**
 * Cria DOM a partir do template. Devolve o elemento (se o template tem uma raiz só)
 * ou um DocumentFragment.
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Node {
  let c = cache.get(strings);
  if (c === undefined) {
    c = compileTemplate(strings);
    cache.set(strings, c);
  }
  const frag = c.template.content.cloneNode(true);
  const nodes = c.walk(frag);
  const holes = c.holes;
  for (let i = 0; i < holes.length; i++) {
    const hole = holes[i]!;
    const node = nodes[i]!;
    const value = values[i];
    switch (hole.kind) {
      case 'node': {
        const marker = node as Comment;
        if (typeof value === 'function') {
          let current: Current = null;
          effect(() => {
            current = insert(marker, (value as () => Child)(), current);
          });
        } else {
          insert(marker, value as Child, null);
        }
        break;
      }
      case 'event':
        bindEvent(node as Element, hole.name, value);
        break;
      case 'prop':
        if (typeof value === 'function' && !hole.name.startsWith('on')) {
          effect(() => {
            (node as unknown as Record<string, unknown>)[hole.name] = (value as () => unknown)();
          });
        } else {
          (node as unknown as Record<string, unknown>)[hole.name] = value;
        }
        break;
      case 'attr':
        if (typeof value === 'function') {
          effect(() => setAttr(node as Element, hole.name, (value as () => unknown)()));
        } else {
          setAttr(node as Element, hole.name, value);
        }
        break;
    }
  }
  return c.single ? frag.firstChild! : frag;
}

/** Monta `view()` dentro de `container`. Devolve uma função que desmonta tudo. */
export function mount(view: () => Child, container: Element): () => void {
  return root((dispose) => {
    const marker = document.createComment('');
    container.appendChild(marker);
    insert(marker, view(), null);
    return () => {
      dispose();
      container.textContent = '';
    };
  });
}

export { insert as _insert };
