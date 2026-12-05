import Fastify from 'fastify';
import { JSON_BODY, TEXT_BODY } from '../scenarios.ts';
import { port, ready } from './_ipc.ts';

const app = Fastify({ logger: false });
app.get('/', (_req, reply) => {
  reply.type('text/plain; charset=utf-8').send(TEXT_BODY);
});
app.get('/json', () => JSON_BODY);
app.get<{ Params: { id: string } }>('/users/:id', (req) => ({ id: req.params.id }));

await app.listen({ port: port(), host: '0.0.0.0' });
ready(['plaintext', 'json', 'params']);
