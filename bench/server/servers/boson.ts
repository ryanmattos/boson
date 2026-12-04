import { boson } from '@boson/server';
import { JSON_BODY, TEXT_BODY } from '../scenarios.ts';
import { port, ready } from './_ipc.ts';

// 'params' entra quando o roteador com parâmetros existir (passo 2).
await boson()
  .get('/', () => TEXT_BODY)
  .get('/json', () => JSON_BODY)
  .listen(port());
ready(['plaintext', 'json']);
