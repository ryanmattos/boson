// Boson com a camada HTTP nativa (Rust no event loop do Node).
import { boson } from '@boson/server';
import { JSON_BODY, TEXT_BODY } from '../scenarios.ts';
import { port, ready } from './_ipc.ts';

// 'params' entra quando o roteador com parâmetros existir (passo 2b).
await boson({ transport: 'native' })
  .get('/', () => TEXT_BODY)
  .get('/json', () => JSON_BODY)
  .listen(port());
ready(['plaintext', 'json']);
