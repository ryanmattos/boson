/**
 * @boson/server: esqueleto mínimo do passo 1.
 *
 * Só existe para que a bancada de benchmark tenha um alvo "Boson" desde o
 * primeiro dia. O roteador de verdade (radix tree, parâmetros), a pipeline de
 * middlewares compilada e a validação/serialização por schema chegam no passo 2.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export interface Context {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
}

/** Um handler devolve uma string (text/plain), um objeto (JSON) ou nada (já respondeu via ctx.res). */
export type Handler = (ctx: Context) => string | object | undefined | void;

export interface App {
  readonly get: (path: string, handler: Handler) => App;
  readonly route: (method: Method, path: string, handler: Handler) => App;
  readonly listen: (port: number, host?: string) => Promise<Server>;
  readonly handle: (req: IncomingMessage, res: ServerResponse) => void;
}

const TEXT_HEADERS = { 'content-type': 'text/plain; charset=utf-8' } as const;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' } as const;

export function boson(): App {
  // Rotas estáticas por método. Um Map por método mantém o lookup monomórfico.
  const routes = new Map<string, Map<string, Handler>>();

  const route = (method: Method, path: string, handler: Handler): App => {
    let table = routes.get(method);
    if (table === undefined) {
      table = new Map();
      routes.set(method, table);
    }
    table.set(path, handler);
    return app;
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = req.url ?? '/';
    const q = url.indexOf('?');
    const path = q === -1 ? url : url.slice(0, q);
    const handler = routes.get(req.method ?? 'GET')?.get(path);

    if (handler === undefined) {
      res.writeHead(404, TEXT_HEADERS).end('Not Found');
      return;
    }

    const out = handler({ req, res });
    if (res.writableEnded) return;
    if (typeof out === 'string') {
      res.writeHead(200, TEXT_HEADERS).end(out);
    } else if (out === undefined) {
      res.writeHead(204).end();
    } else {
      res.writeHead(200, JSON_HEADERS).end(JSON.stringify(out));
    }
  };

  const listen = (port: number, host = '0.0.0.0'): Promise<Server> =>
    new Promise((resolve, reject) => {
      const server = createServer(handle);
      server.once('error', reject);
      server.listen(port, host, () => resolve(server));
    });

  const app: App = {
    get: (path, handler) => route('GET', path, handler),
    route,
    listen,
    handle,
  };
  return app;
}
