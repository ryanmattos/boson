/**
 * Núcleo reativo: signals, computeds e effects com propagação push-pull.
 *
 * - Escrever num signal só marca: observadores diretos ficam DIRTY e os
 *   indiretos ficam CHECK (talvez sujos). Nada é recalculado ainda.
 * - Ler um computed (ou rodar um effect) resolve as marcas de baixo para cima:
 *   um nó CHECK só recalcula se alguma fonte realmente mudou de valor. Isso
 *   evita o "diamante" (recalcular duas vezes) e trabalho em ramos não lidos.
 * - Dependências ficam em arrays com "slots": cada lado guarda a posição do
 *   outro, então desinscrever é O(1) (troca com o último e encolhe).
 * - Effects rodam de forma síncrona ao fim da escrita (ou do `batch`), então
 *   o DOM já está atualizado quando o handler do clique termina.
 * - Computações criadas dentro de outra pertencem a ela e são descartadas
 *   quando ela roda de novo ou é descartada (é o que limpa um pedaço de UI).
 */

const CLEAN = 0;
const CHECK = 1;
const DIRTY = 2;
type State = typeof CLEAN | typeof CHECK | typeof DIRTY;

export type Accessor<T> = () => T;
export type Setter<T> = (value: T | ((prev: T) => T)) => T;
export type Equals<T> = false | ((a: T, b: T) => boolean);

interface Source {
  observers: Computation<any>[] | null;
  observerSlots: number[] | null;
}

class SignalNode<T> implements Source {
  value: T;
  readonly equals: Equals<T>;
  observers: Computation<any>[] | null = null;
  observerSlots: number[] | null = null;
  constructor(value: T, equals: Equals<T>) {
    this.value = value;
    this.equals = equals;
  }
}

class Owner {
  owned: Computation<any>[] | null = null;
  cleanups: (() => void)[] | null = null;
  owner: Owner | null;
  constructor(owner: Owner | null) {
    this.owner = owner;
  }
}

class Computation<T> extends Owner implements Source {
  fn: (prev: T) => T;
  value: T;
  state: State = DIRTY;
  readonly effect: boolean;
  readonly equals: Equals<T>;
  sources: Source[] | null = null;
  sourceSlots: number[] | null = null;
  observers: Computation<any>[] | null = null;
  observerSlots: number[] | null = null;
  disposed = false;

  constructor(fn: (prev: T) => T, init: T, effect: boolean, equals: Equals<T>, owner: Owner | null) {
    super(owner);
    this.fn = fn;
    this.value = init;
    this.effect = effect;
    this.equals = equals;
  }
}

let Owner_: Owner | null = null;
let Listener: Computation<any> | null = null;
let batchDepth = 0;
let running = false;
const effectQueue: Computation<any>[] = [];

const defaultEquals = <T>(a: T, b: T): boolean => a === b;

function track(source: Source): void {
  const l = Listener;
  if (l === null) return;
  const sIndex = l.sources === null ? 0 : l.sources.length;
  if (l.sources === null) {
    l.sources = [source];
    l.sourceSlots = [source.observers === null ? 0 : source.observers.length];
  } else {
    // Evita duplicata barata: a mesma fonte lida duas vezes seguidas.
    if (l.sources[sIndex - 1] === source) return;
    l.sources.push(source);
    l.sourceSlots!.push(source.observers === null ? 0 : source.observers.length);
  }
  if (source.observers === null) {
    source.observers = [l];
    source.observerSlots = [sIndex];
  } else {
    source.observers.push(l);
    source.observerSlots!.push(sIndex);
  }
}

/** Remove `node` de todas as fontes (O(1) por fonte) e descarta o que ele possui. */
function cleanNode(node: Owner): void {
  if (node instanceof Computation && node.sources !== null) {
    while (node.sources.length > 0) {
      const source: Source = node.sources.pop()!;
      const index = node.sourceSlots!.pop()!;
      const obs = source.observers;
      if (obs !== null && obs.length > 0) {
        const last = obs.pop()!;
        const lastSlot = source.observerSlots!.pop()!;
        if (index < obs.length) {
          // Move o último observador para a vaga e conserta o slot dele.
          last.sourceSlots![lastSlot] = index;
          obs[index] = last;
          source.observerSlots![index] = lastSlot;
        }
      }
    }
  }
  if (node.owned !== null) {
    for (let i = node.owned.length - 1; i >= 0; i--) disposeNode(node.owned[i]!);
    node.owned = null;
  }
  if (node.cleanups !== null) {
    for (let i = node.cleanups.length - 1; i >= 0; i--) node.cleanups[i]!();
    node.cleanups = null;
  }
}

function disposeNode(node: Computation<any>): void {
  node.disposed = true;
  cleanNode(node);
  node.state = CLEAN;
}

function run<T>(node: Computation<T>): void {
  cleanNode(node);
  const prevOwner = Owner_;
  const prevListener = Listener;
  Owner_ = node;
  Listener = node;
  let next: T;
  try {
    next = node.fn(node.value);
  } finally {
    Owner_ = prevOwner;
    Listener = prevListener;
  }
  node.state = CLEAN;
  if (node.equals === false || !node.equals(node.value, next)) {
    node.value = next;
    // Valor mudou de verdade: quem estava em CHECK por nossa causa fica DIRTY.
    const obs = node.observers;
    if (obs !== null) for (let i = 0; i < obs.length; i++) obs[i]!.state = DIRTY;
  }
}

/** Resolve as marcas: recalcula só se alguma fonte mudou. */
function update(node: Computation<any>): void {
  if (node.disposed) return;
  if (node.state === CHECK && node.sources !== null) {
    for (let i = 0; i < node.sources.length; i++) {
      const s = node.sources[i];
      if (s instanceof Computation) {
        update(s);
        if ((node.state as State) === DIRTY) break;
      }
    }
  }
  if (node.state === DIRTY) run(node);
  node.state = CLEAN;
}

function mark(observers: Computation<any>[], state: State): void {
  for (let i = 0; i < observers.length; i++) {
    const o = observers[i]!;
    if (o.state < state) {
      const wasClean = o.state === CLEAN;
      o.state = state;
      if (wasClean) {
        if (o.effect) effectQueue.push(o);
        else if (o.observers !== null) mark(o.observers, CHECK);
      }
    }
  }
}

function flush(): void {
  if (running) return;
  running = true;
  try {
    // Effects podem escrever em signals e enfileirar mais effects: a fila cresce durante o laço.
    for (let i = 0; i < effectQueue.length; i++) update(effectQueue[i]!);
  } finally {
    effectQueue.length = 0;
    running = false;
  }
}

function write<T>(node: SignalNode<T>, value: T): void {
  if (node.equals !== false && node.equals(node.value, value)) return;
  node.value = value;
  if (node.observers !== null && node.observers.length > 0) {
    mark(node.observers, DIRTY);
    if (batchDepth === 0) flush();
  }
}

// ---------------------------------------------------------------------------
// API pública

export interface SignalOptions<T> {
  /** Comparação para evitar propagação; `false` sempre propaga. Padrão: `===`. */
  readonly equals?: Equals<T>;
}

/** `const [count, setCount] = signal(0)`. Leitura rastreia; escrita propaga. */
export function signal<T>(value: T, options: SignalOptions<T> = {}): [Accessor<T>, Setter<T>] {
  const node = new SignalNode(value, options.equals ?? defaultEquals);
  const read: Accessor<T> = () => {
    if (Listener !== null) track(node);
    return node.value;
  };
  const set: Setter<T> = (v) => {
    const next = typeof v === 'function' ? (v as (prev: T) => T)(node.value) : v;
    write(node, next);
    return next;
  };
  return [read, set];
}

/** Valor derivado, preguiçoso e com cache. Só recalcula quando lido e alguma fonte mudou. */
export function computed<T>(fn: (prev: T | undefined) => T, options: SignalOptions<T> = {}): Accessor<T> {
  const node = new Computation<T>(fn as (prev: T) => T, undefined as T, false, options.equals ?? defaultEquals, Owner_);
  if (Owner_ !== null) (Owner_.owned ??= []).push(node);
  return () => {
    if (node.state !== CLEAN) update(node);
    if (Listener !== null) track(node);
    return node.value;
  };
}

/** Roda `fn` agora e de novo sempre que algo lido nela mudar. */
export function effect<T>(fn: (prev: T | undefined) => T, init?: T): void {
  const node = new Computation<T>(fn as (prev: T) => T, init as T, true, false, Owner_);
  if (Owner_ !== null) (Owner_.owned ??= []).push(node);
  run(node);
}

/** Agrupa escritas: effects rodam uma vez só, no fim. */
export function batch<T>(fn: () => T): T {
  batchDepth++;
  try {
    return fn();
  } finally {
    if (--batchDepth === 0) flush();
  }
}

/** Lê sem rastrear. */
export function untrack<T>(fn: () => T): T {
  const prev = Listener;
  Listener = null;
  try {
    return fn();
  } finally {
    Listener = prev;
  }
}

/** Registra uma limpeza para quando a computação atual rodar de novo ou for descartada. */
export function onCleanup(fn: () => void): void {
  if (Owner_ !== null) (Owner_.cleanups ??= []).push(fn);
}

/** Cria um escopo dono, sem rastreamento. `dispose()` descarta tudo o que foi criado dentro. */
export function root<T>(fn: (dispose: () => void) => T): T {
  const owner = new Owner(null);
  const prevOwner = Owner_;
  const prevListener = Listener;
  Owner_ = owner;
  Listener = null;
  try {
    return fn(() => cleanNode(owner));
  } finally {
    Owner_ = prevOwner;
    Listener = prevListener;
  }
}
