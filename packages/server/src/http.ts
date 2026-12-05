/** Respostas com status/headers explícitos e erros HTTP. */
import type { Issue } from './schema.ts';

/** Pedaços de um stream: texto ou bytes. */
export type Chunk = string | Uint8Array;
/** Async iterable (async generator, ReadableStream...) vira resposta em streaming. */
export type Body = string | Uint8Array | AsyncIterable<Chunk> | object | undefined | void;

export function isAsyncIterable(v: unknown): v is AsyncIterable<Chunk> {
  return typeof v === 'object' && v !== null && typeof (v as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function';
}

export class Reply {
  readonly status: number;
  readonly body: Body;
  readonly headers: Readonly<Record<string, string>> | undefined;
  constructor(status: number, body?: Body, headers?: Readonly<Record<string, string>>) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

/** `return reply(201, { id }, { location: '/users/1' })` */
export function reply(status: number, body?: Body, headers?: Readonly<Record<string, string>>): Reply {
  return new Reply(status, body, headers);
}

export class HttpError extends Error {
  readonly status: number;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  constructor(status: number, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }

  toJSON(): Record<string, unknown> {
    return { error: this.message, ...this.details };
  }
}

export function validationError(where: string, issues: readonly Issue[]): HttpError {
  return new HttpError(400, 'Requisição inválida', {
    issues: issues.map((i) => ({ in: where, path: i.path, message: i.message })),
  });
}

/** Parser de query string: `a=1&b=x%20y` -> { a: '1', b: 'x y' }. Chave repetida: vale a última. */
export function parseQuery(qs: string): Record<string, string> {
  // Sem protótipo: uma chave "__proto__" na query não consegue poluir Object.prototype.
  const out = Object.create(null) as Record<string, string>;
  if (qs === '') return out;
  let start = 0;
  while (start <= qs.length) {
    let amp = qs.indexOf('&', start);
    if (amp === -1) amp = qs.length;
    if (amp > start) {
      const eq = qs.indexOf('=', start);
      const hasEq = eq !== -1 && eq < amp;
      const k = decodeComponent(qs.slice(start, hasEq ? eq : amp));
      out[k] = hasEq ? decodeComponent(qs.slice(eq + 1, amp)) : '';
    }
    start = amp + 1;
  }
  return out;
}

function decodeComponent(s: string): string {
  if (s.indexOf('+') !== -1) s = s.replaceAll('+', ' ');
  if (s.indexOf('%') === -1) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
