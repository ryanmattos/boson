/**
 * @boson/server
 *
 * Por padrão usa a camada HTTP nativa (`@boson/native`, Rust no event loop do
 * Node). `transport: 'node'` usa `node:http`, útil para comparar e como
 * fallback quando o addon não foi compilado.
 *
 * O roteador de verdade (radix tree, parâmetros), a pipeline de middlewares
 * compilada e a validação/serialização por schema chegam no passo 2b.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadNative, nativeLoadError, type NativeServer } from '@boson/native';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export interface Context {
  readonly method: string;
  /** Alvo do request como veio: caminho + query. */
  readonly url: string;
  /** Só o caminho, sem a query. */
  readonly path: string;
  /** Query sem o `?` (string vazia se não houver). */
  readonly query: string;
  /** Header pelo nome, sem diferenciar maiúsculas. */
  header(name: string): string | undefined;
  /** Todos os headers, nomes em minúsculas. */
  headers(): Record<string, string>;
  /** Corpo bruto do request. */
  body(): Promise<Uint8Array>;
}

/**
 * O que o handler devolve vira a resposta:
 * string -> text/plain, Uint8Array -> application/octet-stream,
 * objeto -> JSON, undefined -> 204. Pode ser uma Promise de qualquer um deles.
 */
export type HandlerResult = string | Uint8Array | object | undefined | void;
export type Handler = (ctx: Context) => HandlerResult | Promise<HandlerResult>;

export type Transport = 'native' | 'node';

export interface BosonOptions {
  /** Padrão: 'native' se o addon estiver compilado, senão 'node'. */
  readonly transport?: Transport;
  /** Tamanho máximo do corpo do request (padrão 1 MiB). */
  readonly maxBodySize?: number;
}

export interface RunningServer {
  readonly port: number;
  readonly transport: Transport;
  close(): Promise<void>;
}

export interface App {
  readonly get: (path: string, handler: Handler) => App;
  readonly post: (path: string, handler: Handler) => App;
  readonly route: (method: Method, path: string, handler: Handler) => App;
  readonly listen: (port: number, host?: string) => Promise<RunningServer>;
}

// Headers fixos montados uma vez, fora do caminho quente.
const TEXT = 'content-type: text/plain; charset=utf-8\r\n';
const JSON_CT = 'content-type: application/json; charset=utf-8\r\n';
const BINARY = 'content-type: application/octet-stream\r\n';
const TEXT_HEADERS = { 'content-type': 'text/plain; charset=utf-8' } as const;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' } as const;
const BINARY_HEADERS = { 'content-type': 'application/octet-stream' } as const;

function isPromise(v: unknown): v is PromiseLike<HandlerResult> {
  return typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';
}

function splitUrl(url: string): [path: string, query: string] {
  const q = url.indexOf('?');
  return q === -1 ? [url, ''] : [url.slice(0, q), url.slice(q + 1)];
}

class NativeContext implements Context {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: string;
  readonly #server: NativeServer;
  readonly #conn: number;
  readonly #seq: number;

  constructor(server: NativeServer, method: string, url: string, conn: number, seq: number) {
    this.method = method;
    this.url = url;
    const q = url.indexOf('?');
    this.path = q === -1 ? url : url.slice(0, q);
    this.query = q === -1 ? '' : url.slice(q + 1);
    this.#server = server;
    this.#conn = conn;
    this.#seq = seq;
  }

  header(name: string): string | undefined {
    return this.#server.header(this.#conn, this.#seq, name);
  }

  headers(): Record<string, string> {
    const flat = this.#server.headers(this.#conn, this.#seq);
    const out: Record<string, string> = {};
    for (let i = 0; i < flat.length; i += 2) out[flat[i]!] = flat[i + 1]!;
    return out;
  }

  body(): Promise<Uint8Array> {
    return Promise.resolve(this.#server.body(this.#conn, this.#seq) ?? new Uint8Array(0));
  }
}

class NodeContext implements Context {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: string;
  readonly #req: IncomingMessage;

  constructor(req: IncomingMessage) {
    this.method = req.method ?? 'GET';
    this.url = req.url ?? '/';
    [this.path, this.query] = splitUrl(this.url);
    this.#req = req;
  }

  header(name: string): string | undefined {
    const v = this.#req.headers[name.toLowerCase()];
    return Array.isArray(v) ? v.join(', ') : v;
  }

  headers(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.#req.headers)) {
      if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    return out;
  }

  async body(): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    for await (const chunk of this.#req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }
}

function logError(err: unknown): void {
  console.error('[boson] erro no handler:', err);
}

export function boson(options: BosonOptions = {}): App {
  // Rotas estáticas por método. Um Map por método mantém o lookup monomórfico.
  const routes = new Map<string, Map<string, Handler>>();
  const maxBody = options.maxBodySize ?? 1024 * 1024;

  const route = (method: Method, path: string, handler: Handler): App => {
    let table = routes.get(method);
    if (table === undefined) {
      table = new Map();
      routes.set(method, table);
    }
    table.set(path, handler);
    return app;
  };

  const find = (method: string, path: string): Handler | undefined =>
    routes.get(method)?.get(path) ?? (method === 'HEAD' ? routes.get('GET')?.get(path) : undefined);

  const listenNative = (port: number, host: string): RunningServer => {
    const binding = loadNative()!;
    // Caminho quente sem closures por request: send/fail recebem (conn, seq) e só o
    // caminho async cria funções. Os headers fixos viram ids registrados no Rust.
    const onRequest = (method: string, url: string, conn: number, seq: number): void => {
      const q = url.indexOf('?');
      const handler = find(method, q === -1 ? url : url.slice(0, q));
      if (handler === undefined) {
        server.end(conn, seq, 404, H_TEXT, 'Not Found');
        return;
      }
      let out: HandlerResult | Promise<HandlerResult>;
      try {
        out = handler(new NativeContext(server, method, url, conn, seq));
      } catch (err) {
        fail(conn, seq, err);
        return;
      }
      if (isPromise(out)) {
        out.then(
          (v) => send(conn, seq, v),
          (err: unknown) => fail(conn, seq, err),
        );
      } else {
        send(conn, seq, out);
      }
    };
    const server: NativeServer = binding.createServer(onRequest);
    const H_TEXT = server.registerHeaders(TEXT);
    const H_JSON = server.registerHeaders(JSON_CT);
    const H_BINARY = server.registerHeaders(BINARY);

    const send = (conn: number, seq: number, out: HandlerResult): void => {
      if (typeof out === 'string') server.end(conn, seq, 200, H_TEXT, out);
      else if (out === undefined) server.end(conn, seq, 204);
      else if (out instanceof Uint8Array) server.end(conn, seq, 200, H_BINARY, out);
      else server.end(conn, seq, 200, H_JSON, JSON.stringify(out));
    };
    const fail = (conn: number, seq: number, err: unknown): void => {
      logError(err);
      server.end(conn, seq, 500, H_TEXT, 'Internal Server Error');
    };
    server.setMaxBody(maxBody);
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
    const handle = (req: IncomingMessage, res: ServerResponse): void => {
      const send = (out: HandlerResult): void => {
        if (typeof out === 'string') res.writeHead(200, TEXT_HEADERS).end(out);
        else if (out === undefined) res.writeHead(204).end();
        else if (out instanceof Uint8Array) res.writeHead(200, BINARY_HEADERS).end(out);
        else res.writeHead(200, JSON_HEADERS).end(JSON.stringify(out));
      };
      const fail = (err: unknown): void => {
        logError(err);
        if (!res.headersSent) res.writeHead(500, TEXT_HEADERS).end('Internal Server Error');
      };
      const ctx = new NodeContext(req);
      const handler = find(ctx.method, ctx.path);
      if (handler === undefined) {
        res.writeHead(404, TEXT_HEADERS).end('Not Found');
        return;
      }
      try {
        const out = handler(ctx);
        if (isPromise(out)) out.then(send, fail);
        else send(out);
      } catch (err) {
        fail(err);
      }
    };

    return new Promise((resolve, reject) => {
      const server = createServer(handle);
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

  const app: App = {
    get: (path, handler) => route('GET', path, handler),
    post: (path, handler) => route('POST', path, handler),
    route,
    listen,
  };
  return app;
}
