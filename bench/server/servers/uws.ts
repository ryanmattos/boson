// uWebSockets.js: servidor HTTP em C++ exposto para o Node. Referência do que é
// possível saindo do node:http. Dependência opcional: o runner pula se não instalar.
import { createRequire } from 'node:module';
import { JSON_BODY, TEXT_BODY } from '../scenarios.ts';
import { port, ready } from './_ipc.ts';

interface UwsResponse {
  writeHeader(key: string, value: string): UwsResponse;
  end(body?: string): UwsResponse;
}
interface UwsRequest {
  getParameter(index: number): string | undefined;
}
interface UwsApp {
  get(pattern: string, handler: (res: UwsResponse, req: UwsRequest) => void): UwsApp;
  listen(port: number, cb: (token: unknown) => void): UwsApp;
}

const uWS = createRequire(import.meta.url)('uWebSockets.js') as { App(): UwsApp };
const jsonBody = JSON.stringify(JSON_BODY);

uWS
  .App()
  .get('/', (res) => {
    res.writeHeader('content-type', 'text/plain; charset=utf-8').end(TEXT_BODY);
  })
  .get('/json', (res) => {
    res.writeHeader('content-type', 'application/json; charset=utf-8').end(jsonBody);
  })
  .get('/users/:id', (res, req) => {
    res
      .writeHeader('content-type', 'application/json; charset=utf-8')
      .end(JSON.stringify({ id: req.getParameter(0) }));
  })
  .listen(port(), (token) => {
    if (!token) throw new Error(`uWS não conseguiu ouvir na porta ${port()}`);
    ready(['plaintext', 'json', 'params']);
  });
