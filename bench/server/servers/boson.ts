// Boson com a camada HTTP nativa (Rust no event loop do Node).
import { boson } from '@boson/server';
import { JSON_BODY, TEXT_BODY } from '../scenarios.ts';
import { port, ready } from './_ipc.ts';

await boson({ transport: 'native' })
  .get('/', () => TEXT_BODY)
  .get('/json', () => JSON_BODY)
  .get('/users/:id', (ctx) => ({ id: ctx.params.id }))
  .listen(port());
ready(['plaintext', 'json', 'params']);
