/**
 * @boson/server
 *
 * Por padrão usa a camada HTTP nativa (`@boson/native`, Rust no event loop do
 * Node). `transport: 'node'` usa `node:http`, útil para comparar e como fallback.
 *
 * Tudo que dá para decidir na hora de registrar a rota é decidido uma vez só
 * (na compilação da rota): a cadeia de middlewares vira uma sequência de
 * funções pré-montadas, schemas viram validadores/serializadores gerados por
 * código e headers fixos viram ids no Rust. No caminho quente sobra só o match
 * da rota, a criação do contexto e as chamadas já resolvidas.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadNative, nativeLoadError, type NativeServer } from '@boson/native';
import { once } from 'node:events';
import { HttpError, Reply, isAsyncIterable, parseQuery, validationError, type Body, type Chunk } from './http.ts';
import { Router, paramNames, paramsFactory, type ParamsFactory } from './router.ts';
import {
  compileSerializer,
  compileValidator,
  type Infer,
  type ObjectSchema,
  type Schema,
} from './schema.ts';

export { HttpError, Reply, reply, parseQuery } from './http.ts';
export type { Body, Chunk } from './http.ts';
export { Router, paramsFactory } from './router.ts';
export { t, compileSerializer, compileValidator } from './schema.ts';
export type { Infer, Issue, Schema, ObjectSchema, Serializer, Validator } from './schema.ts';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

/** Nomes dos parâmetros de um caminho: `'/users/:id/posts/:postId'` -> `'id' | 'postId'`. */
type ParamNames<P extends string> = P extends `${string}:${infer Rest}`
  ? Rest extends `${infer Name}/${infer Tail}`
    ? Name | ParamNames<`/${Tail}`>
    : Rest
  : never;
export type PathParams<P extends string> = {
  readonly [K in ParamNames<P> | (P extends `${string}*` ? '*' : never)]: string;
};

export interface Context<
  Params = Readonly<Record<string, string>>,
  Query = Readonly<Record<string, string>>,
  BodyT = unknown,
> {
  readonly method: string;
  /** Alvo do request como veio: caminho + query. */
  readonly url: string;
  /** Só o caminho, sem a query. */
  readonly path: string;
  /** Query bruta, sem o `?`. */
  readonly querystring: string;
  /** Parâmetros do caminho (validados e convertidos, se a rota tiver schema `params`). */
  params: Params;
  /** Query já interpretada (validada e convertida, se a rota tiver schema `query`). */
  query: Query;
  /** Corpo validado, se a rota tiver schema `body`. Senão, undefined: use `rawBody()` ou `json()`. */
  body: BodyT;
  /** Espaço livre para middlewares passarem dados adiante. */
  readonly state: Record<string, unknown>;
  header(name: string): string | undefined;
  headers(): Record<string, string>;
  rawBody(): Promise<Uint8Array>;
  json(): Promise<unknown>;
}

export type HandlerResult = Body | Reply;
export type Next = (ctx: Context) => HandlerResult | Promise<HandlerResult>;
/** Middleware: chama `next(ctx)` para seguir, ou devolve uma resposta para encerrar ali. */
export type Middleware = (ctx: Context, next: Next) => HandlerResult | Promise<HandlerResult>;

export interface RouteOptions {
  readonly params?: ObjectSchema<any>;
  readonly query?: ObjectSchema<any>;
  readonly body?: Schema;
  readonly response?: Schema;
  /** Middlewares só desta rota (rodam depois dos globais). */
  readonly use?: readonly Middleware[];
}

type ParamsOf<P extends string, O extends RouteOptions> = O['params'] extends Schema ? Infer<O['params']> : PathParams<P>;
type QueryOf<O extends RouteOptions> = O['query'] extends Schema ? Infer<O['query']> : Readonly<Record<string, string>>;
type BodyOf<O extends RouteOptions> = O['body'] extends Schema ? Infer<O['body']> : undefined;
type ResultOf<O extends RouteOptions> = O['response'] extends Schema ? Infer<O['response']> | Reply : HandlerResult;

export type Handler<P extends string = string, O extends RouteOptions = {}> = (
  ctx: Context<ParamsOf<P, O>, QueryOf<O>, BodyOf<O>>,
) => ResultOf<O> | Promise<ResultOf<O>>;

export type Transport = 'native' | 'node';

export interface BosonOptions {
  /** Padrão: 'native' se o addon estiver compilado, senão 'node'. */
  readonly transport?: Transport;
  /** Tamanho máximo do corpo do request (padrão 1 MiB). */
  readonly maxBodySize?: number;
  /** Fecha conexões keep-alive ociosas depois disso (ms, padrão 5000, 0 desliga). */
  readonly keepAliveTimeout?: number;
  /** Tempo máximo para um request chegar inteiro, cabeçalho e corpo (ms, padrão 30000). Protege contra slowloris. */
  readonly requestTimeout?: number;
  /** Fecha a conexão se a escrita ficar parada esse tempo, cliente que não lê (ms, padrão 60000). */
  readonly writeTimeout?: number;
}

export interface RunningServer {
  readonly port: number;
  readonly transport: Transport;
  close(): Promise<void>;
}

interface RouteMethod {
  <P extends string>(path: P, handler: Handler<P>): App;
  <P extends string, const O extends RouteOptions>(path: P, options: O, handler: Handler<P, O>): App;
}

export interface App {
  readonly get: RouteMethod;
  readonly post: RouteMethod;
  readonly put: RouteMethod;
  readonly patch: RouteMethod;
  readonly delete: RouteMethod;
  /** Rota para um método qualquer. */
  readonly route: <P extends string, const O extends RouteOptions = {}>(
    method: Method,
    path: P,
    options: O,
    handler: Handler<P, O>,
  ) => App;
  /** Middleware global. Vale para todas as rotas, inclusive as registradas antes. */
  readonly use: (middleware: Middleware) => App;
  readonly listen: (port: number, host?: string) => Promise<RunningServer>;
  /** Executa um request sem rede (útil em testes e para medir só o framework). */
  readonly inject: (method: string, url: string, init?: InjectInit) => Promise<InjectResponse>;
}

export interface InjectInit {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}
export interface InjectResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

// ---------------------------------------------------------------------------
// Contextos

abstract class BaseContext {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly querystring: string;
  params: Record<string, string>;
  body: unknown = undefined;
  #query: Record<string, string> | undefined = undefined;
  #state: Record<string, unknown> | undefined = undefined;

  constructor(method: string, url: string, path: string, q: number, params: Record<string, string>) {
    this.method = method;
    this.url = url;
    this.path = path;
    this.querystring = q === -1 ? '' : url.slice(q + 1);
    this.params = params;
  }

  get query(): Record<string, string> {
    return (this.#query ??= parseQuery(this.querystring));
  }
  set query(v: Record<string, string>) {
    this.#query = v;
  }
  get state(): Record<string, unknown> {
    return (this.#state ??= {});
  }

  abstract header(name: string): string | undefined;
  abstract headers(): Record<string, string>;
  abstract rawBody(): Promise<Uint8Array>;

  async json(): Promise<unknown> {
    const raw = await this.rawBody();
    if (raw.length === 0) return undefined;
    try {
      return JSON.parse(DECODER.decode(raw));
    } catch {
      throw new HttpError(400, 'JSON inválido no corpo');
    }
  }
}

const DECODER = new TextDecoder();

class NativeContext extends BaseContext {
  readonly #server: NativeServer;
  readonly #conn: number;
  readonly #seq: number;

  constructor(
    server: NativeServer,
    method: string,
    url: string,
    path: string,
    q: number,
    params: Record<string, string>,
    conn: number,
    seq: number,
  ) {
    super(method, url, path, q, params);
    this.#server = server;
    this.#conn = conn;
    this.#seq = seq;
  }

  header(name: string): string | undefined {
    return this.#server.header(this.#conn, this.#seq, name);
  }

  headers(): Record<string, string> {
    const flat = this.#server.headers(this.#conn, this.#seq);
    const out: Record<string, string> = Object.create(null);
    for (let i = 0; i < flat.length; i += 2) out[flat[i]!] = flat[i + 1]!;
    return out;
  }

  rawBody(): Promise<Uint8Array> {
    return Promise.resolve(this.#server.body(this.#conn, this.#seq) ?? new Uint8Array(0));
  }
}

class NodeContext extends BaseContext {
  readonly #req: IncomingMessage;

  constructor(req: IncomingMessage, url: string, path: string, q: number, params: Record<string, string>) {
    super(req.method ?? 'GET', url, path, q, params);
    this.#req = req;
  }

  header(name: string): string | undefined {
    const v = this.#req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v.join(', ') : v;
  }

  headers(): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(this.#req.headers)) {
      if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    return out;
  }

  async rawBody(): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.#req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }
}

class InjectContext extends BaseContext {
  readonly #init: InjectInit;
  constructor(method: string, url: string, path: string, q: number, params: Record<string, string>, init: InjectInit) {
    super(method, url, path, q, params);
    this.#init = init;
  }
  header(name: string): string | undefined {
    const wanted = name.toLowerCase();
    for (const [k, v] of Object.entries(this.#init.headers ?? {})) if (k.toLowerCase() === wanted) return v;
    return undefined;
  }
  headers(): Record<string, string> {
    const out: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(this.#init.headers ?? {})) out[k.toLowerCase()] = v;
    return out;
  }
  rawBody(): Promise<Uint8Array> {
    const b = this.#init.body;
    return Promise.resolve(b === undefined ? new Uint8Array(0) : typeof b === 'string' ? new TextEncoder().encode(b) : b);
  }
}

// ---------------------------------------------------------------------------
// Rotas compiladas

interface RouteDef {
  readonly method: Method;
  readonly path: string;
  readonly options: RouteOptions;
  readonly handler: (ctx: Context) => HandlerResult | Promise<HandlerResult>;
}

interface CompiledRoute {
  readonly makeParams: ParamsFactory;
  readonly run: (ctx: Context) => HandlerResult | Promise<HandlerResult>;
  /** Serializador gerado do schema `response`, ou JSON.stringify. */
  readonly serialize: (value: unknown) => string;
}

function isPromise(v: unknown): v is PromiseLike<HandlerResult> {
  return typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';
}

const stringify = (v: unknown): string => JSON.stringify(v);

function compileRoute(def: RouteDef, globals: readonly Middleware[]): CompiledRoute {
  const o = def.options;
  const handler = def.handler;
  let step: (ctx: Context) => HandlerResult | Promise<HandlerResult> = handler;

  // Validações entram como passos antes do handler, montados de dentro para fora.
  if (o.body !== undefined) {
    const validate = compileValidator(o.body);
    const inner = step;
    step = (ctx) =>
      ctx.json().then((data) => {
        const issues = validate(data);
        if (issues !== null) throw validationError('body', issues);
        ctx.body = data;
        return inner(ctx);
      });
  }
  if (o.query !== undefined) {
    const validate = compileValidator(o.query, { coerce: true });
    const inner = step;
    step = (ctx) => {
      const q = parseQuery(ctx.querystring);
      const issues = validate(q);
      if (issues !== null) throw validationError('query', issues);
      ctx.query = q;
      return inner(ctx);
    };
  }
  if (o.params !== undefined) {
    const validate = compileValidator(o.params, { coerce: true });
    const inner = step;
    step = (ctx) => {
      // O objeto de params é novo a cada request: converter no lugar é seguro.
      const issues = validate(ctx.params);
      if (issues !== null) throw validationError('params', issues);
      return inner(ctx);
    };
  }

  // Middlewares: cada um recebe um `next` já pronto, então nenhuma closure é criada por request.
  const chain = [...globals, ...(o.use ?? [])];
  for (let i = chain.length - 1; i >= 0; i--) {
    const mw = chain[i]!;
    const next = step;
    step = (ctx) => mw(ctx, next);
  }

  return {
    makeParams: paramsFactory(paramNames(def.path)),
    run: step,
    serialize: o.response === undefined ? stringify : compileSerializer(o.response),
  };
}

// ---------------------------------------------------------------------------
// Serialização da resposta (independente do transporte)

const TEXT = 'content-type: text/plain; charset=utf-8\r\n';
const JSON_CT = 'content-type: application/json; charset=utf-8\r\n';
const BINARY = 'content-type: application/octet-stream\r\n';

interface Out {
  status: number;
  /** 0 = texto, 1 = json, 2 = binário, 3 = sem corpo, 4 = stream */
  kind: 0 | 1 | 2 | 3 | 4;
  body: string | Uint8Array | AsyncIterable<Chunk> | undefined;
  extra: Readonly<Record<string, string>> | undefined;
}

const CONTENT_TYPES = ['text/plain; charset=utf-8', 'application/json; charset=utf-8', 'application/octet-stream', '', 'application/octet-stream'] as const;

function toOut(result: HandlerResult, serialize: (v: unknown) => string): Out {
  let status = 200;
  let extra: Readonly<Record<string, string>> | undefined;
  let body: Body = result;
  if (result instanceof Reply) {
    status = result.status;
    extra = result.headers;
    body = result.body;
  }
  if (typeof body === 'string') return { status, kind: 0, body, extra };
  if (body === undefined) return { status: result instanceof Reply ? status : 204, kind: 3, body: undefined, extra };
  if (body instanceof Uint8Array) return { status, kind: 2, body, extra };
  if (isAsyncIterable(body)) return { status, kind: 4, body, extra };
  return { status, kind: 1, body: serialize(body), extra };
}

function errorOut(err: unknown): Out {
  if (err instanceof HttpError) {
    return { status: err.status, kind: 1, body: JSON.stringify(err), extra: undefined };
  }
  console.error('[boson] erro no handler:', err);
  return { status: 500, kind: 1, body: '{"error":"Internal Server Error"}', extra: undefined };
}

function headerBlock(kind: Out['kind'], extra: Readonly<Record<string, string>>): string {
  let s = '';
  let hasType = false;
  for (const [k, v] of Object.entries(extra)) {
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) throw new Error(`header com quebra de linha: ${k}`);
    if (k.toLowerCase() === 'content-type') hasType = true;
    s += `${k}: ${v}\r\n`;
  }
  if (!hasType) s += kind === 0 ? TEXT : kind === 1 ? JSON_CT : kind === 2 || kind === 4 ? BINARY : '';
  return s;
}

// ---------------------------------------------------------------------------

export function boson(options: BosonOptions = {}): App {
  const defs: RouteDef[] = [];
  const globals: Middleware[] = [];
  const maxBody = options.maxBodySize ?? 1024 * 1024;
  let routers: Map<string, Router<CompiledRoute>> | null = null;
  // Árvores só para validar caminhos na hora do registro (rota duplicada, "*" no meio...).
  const checkers = new Map<string, Router<true>>();

  const compile = (): Map<string, Router<CompiledRoute>> => {
    const map = new Map<string, Router<CompiledRoute>>();
    for (const def of defs) {
      let r = map.get(def.method);
      if (r === undefined) map.set(def.method, (r = new Router()));
      r.add(def.path, compileRoute(def, globals));
    }
    return map;
  };

  /** Encontra a rota. HEAD cai para GET se não houver HEAD explícito. */
  const find = (method: string, path: string): { route: CompiledRoute; values: readonly string[] } | null => {
    const map = (routers ??= compile());
    const m = map.get(method)?.find(path) ?? null;
    if (m === null && method === 'HEAD') return map.get('GET')?.find(path) ?? null;
    return m;
  };

  const add = (method: Method, path: string, a: unknown, b?: unknown): App => {
    const [opts, handler] = (b === undefined ? [{}, a] : [a, b]) as [RouteOptions, RouteDef['handler']];
    if (typeof handler !== 'function') throw new TypeError(`handler da rota ${method} ${path} não é uma função`);
    let checker = checkers.get(method);
    if (checker === undefined) checkers.set(method, (checker = new Router()));
    checker.add(path, true); // lança erro já no registro se o caminho for inválido
    const def: RouteDef = { method, path, options: opts, handler };
    defs.push(def);
    if (routers !== null) {
      let r = routers.get(method);
      if (r === undefined) routers.set(method, (r = new Router()));
      r.add(path, compileRoute(def, globals));
    }
    return app;
  };

  const listenNative = (port: number, host: string): RunningServer => {
    const binding = loadNative()!;
    const onRequest = (method: string, url: string, conn: number, seq: number): void => {
      const q = url.indexOf('?');
      const path = q === -1 ? url : url.slice(0, q);
      const m = find(method, path);
      if (m === null) {
        server.end(conn, seq, 404, H_JSON, NOT_FOUND);
        return;
      }
      const route = m.route;
      let out: HandlerResult | Promise<HandlerResult>;
      try {
        out = route.run(new NativeContext(server, method, url, path, q, route.makeParams(m.values), conn, seq));
      } catch (err) {
        write(conn, seq, errorOut(err));
        return;
      }
      if (isPromise(out)) {
        out.then(
          (v) => send(conn, seq, v, route),
          (err: unknown) => write(conn, seq, errorOut(err)),
        );
      } else {
        send(conn, seq, out, route);
      }
    };
    const server: NativeServer = binding.createServer(onRequest);
    const H_TEXT = server.registerHeaders(TEXT);
    const H_JSON = server.registerHeaders(JSON_CT);
    const H_BINARY = server.registerHeaders(BINARY);

    // Caminho rápido: resultado simples, sem Reply.
    const send = (conn: number, seq: number, v: HandlerResult, route: CompiledRoute): void => {
      if (typeof v === 'string') server.end(conn, seq, 200, H_TEXT, v);
      else if (v === undefined) server.end(conn, seq, 204);
      else if (v instanceof Uint8Array) server.end(conn, seq, 200, H_BINARY, v);
      else if (v instanceof Reply || isAsyncIterable(v)) write(conn, seq, toOut(v, route.serialize));
      else server.end(conn, seq, 200, H_JSON, route.serialize(v));
    };
    const write = (conn: number, seq: number, o: Out): void => {
      const headers =
        o.extra !== undefined
          ? headerBlock(o.kind, o.extra)
          : o.kind === 0
            ? H_TEXT
            : o.kind === 1
              ? H_JSON
              : o.kind === 2 || o.kind === 4
                ? H_BINARY
                : undefined;
      if (o.kind === 4) void pipe(conn, seq, o.status, headers, o.body as AsyncIterable<Chunk>);
      else server.end(conn, seq, o.status, headers, o.body as string | Uint8Array | undefined);
    };

    // Streaming com backpressure: quando o Rust responde 0 ("espere"), aguardamos o
    // evento drain da conexão; se ela fechar, paramos o iterador (it.return()).
    const waiting = new Map<number, ((ok: boolean) => void)[]>();
    server.setEventHandler((type, conn) => {
      const list = waiting.get(conn);
      if (list === undefined) return;
      waiting.delete(conn);
      for (const resolve of list) resolve(type === 1);
    });
    const drain = (conn: number): Promise<boolean> =>
      new Promise((resolve) => {
        const list = waiting.get(conn);
        if (list === undefined) waiting.set(conn, [resolve]);
        else list.push(resolve);
      });
    const pipe = async (
      conn: number,
      seq: number,
      status: number,
      headers: number | string | undefined,
      body: AsyncIterable<Chunk>,
    ): Promise<void> => {
      if (!server.writeHead(conn, seq, status, headers)) return;
      const it = body[Symbol.asyncIterator]();
      let finished = false;
      try {
        for (;;) {
          const r = await it.next();
          if (r.done === true) {
            finished = true;
            break;
          }
          const w = server.write(conn, seq, toChunk(r.value));
          if (w === -1) break; // cliente foi embora
          if (w === 0 && !(await drain(conn))) break;
        }
        if (finished) server.end(conn, seq, 0);
      } catch (err) {
        // O status já saiu: a única forma honesta de sinalizar o erro é cortar a conexão.
        console.error('[boson] erro no meio do stream:', err);
        server.abort(conn);
      } finally {
        if (!finished) await it.return?.();
      }
    };

    server.setMaxBody(maxBody);
    server.setTimeouts(options.keepAliveTimeout ?? 5_000, options.requestTimeout ?? 30_000, options.writeTimeout ?? 60_000);
    const bound = server.listen(port, host);
    return {
      port: bound,
      transport: 'native',
      close: () => {
        server.close();
        return Promise.resolve();
      },
    };
  };

  const listenNode = (port: number, host: string): Promise<RunningServer> => {
    const write = (res: ServerResponse, o: Out): void => {
      res.writeHead(o.status, plainHeaders(o));
      if (o.kind === 4) void pipeNode(res, o.body as AsyncIterable<Chunk>);
      else res.end(o.body);
    };
    const pipeNode = async (res: ServerResponse, body: AsyncIterable<Chunk>): Promise<void> => {
      const it = body[Symbol.asyncIterator]();
      let finished = false;
      try {
        for (;;) {
          const r = await it.next();
          if (r.done === true) {
            finished = true;
            break;
          }
          if (res.destroyed) break;
          if (!res.write(toChunk(r.value))) {
            await Promise.race([once(res, 'drain'), once(res, 'close')]);
            if (res.destroyed) break;
          }
        }
        if (finished) res.end();
      } catch (err) {
        console.error('[boson] erro no meio do stream:', err);
        res.destroy();
      } finally {
        if (!finished) await it.return?.();
      }
    };
    const handle = (req: IncomingMessage, res: ServerResponse): void => {
      const url = req.url ?? '/';
      const q = url.indexOf('?');
      const path = q === -1 ? url : url.slice(0, q);
      const m = find(req.method ?? 'GET', path);
      if (m === null) {
        write(res, { status: 404, kind: 1, body: NOT_FOUND, extra: undefined });
        return;
      }
      const route = m.route;
      const fail = (err: unknown): void => {
        if (!res.headersSent) write(res, errorOut(err));
      };
      try {
        const out = route.run(new NodeContext(req, url, path, q, route.makeParams(m.values)));
        if (isPromise(out)) out.then((v) => write(res, toOut(v, route.serialize)), fail);
        else write(res, toOut(out, route.serialize));
      } catch (err) {
        fail(err);
      }
    };

    return new Promise((resolve, reject) => {
      const server = createServer(
        {
          maxHeaderSize: 16 * 1024,
          keepAliveTimeout: options.keepAliveTimeout ?? 5_000,
          requestTimeout: options.requestTimeout ?? 30_000,
          headersTimeout: options.requestTimeout ?? 30_000,
        },
        handle,
      );
      server.once('error', reject);
      server.listen(port, host, () =>
        resolve({
          port: (server.address() as AddressInfo).port,
          transport: 'node',
          close: () =>
            new Promise<void>((done) => {
              server.close(() => done());
              server.closeAllConnections();
            }),
        }),
      );
    });
  };

  const listen = async (port: number, host = '0.0.0.0'): Promise<RunningServer> => {
    routers ??= compile();
    const transport = options.transport ?? (loadNative() === undefined ? 'node' : 'native');
    if (transport === 'native') {
      if (loadNative() === undefined) {
        throw new Error(
          `addon nativo não encontrado; rode "pnpm --filter @boson/native build" ou use transport: 'node'.\n${nativeLoadError()?.message ?? ''}`,
        );
      }
      return listenNative(port, host);
    }
    return listenNode(port, host);
  };

  const inject = async (method: string, url: string, init: InjectInit = {}): Promise<InjectResponse> => {
    const q = url.indexOf('?');
    const path = q === -1 ? url : url.slice(0, q);
    const m = find(method, path);
    let o: Out;
    if (m === null) {
      o = { status: 404, kind: 1, body: NOT_FOUND, extra: undefined };
    } else {
      const route = m.route;
      const ctx = new InjectContext(method, url, path, q, route.makeParams(m.values), init);
      try {
        o = toOut(await route.run(ctx), route.serialize);
      } catch (err) {
        o = errorOut(err);
      }
    }
    let body = '';
    if (o.kind === 4) {
      for await (const c of o.body as AsyncIterable<Chunk>) body += typeof c === 'string' ? c : DECODER.decode(c);
    } else if (o.body !== undefined) {
      body = typeof o.body === 'string' ? o.body : DECODER.decode(o.body as Uint8Array);
    }
    return { status: o.status, headers: plainHeaders(o), body };
  };

  const method =
    (m: Method): RouteMethod =>
    (path: string, a: unknown, b?: unknown) =>
      add(m, path, a, b);

  const app: App = {
    get: method('GET'),
    post: method('POST'),
    put: method('PUT'),
    patch: method('PATCH'),
    delete: method('DELETE'),
    route: (m, path, opts, handler) => add(m, path, opts, handler),
    use: (mw) => {
      globals.push(mw);
      routers = null;
      return app;
    },
    listen,
    inject,
  };
  return app;
}

const NOT_FOUND = '{"error":"Not Found"}';

function plainHeaders(o: Out): Record<string, string> {
  const headers: Record<string, string> = {};
  if (o.kind !== 3) headers['content-type'] = CONTENT_TYPES[o.kind];
  if (o.extra !== undefined) for (const [k, v] of Object.entries(o.extra)) headers[k.toLowerCase()] = v;
  return headers;
}

function toChunk(v: unknown): Chunk {
  if (typeof v === 'string' || v instanceof Uint8Array) return v;
  throw new TypeError(`stream só aceita string ou Uint8Array, recebeu ${typeof v}`);
}
