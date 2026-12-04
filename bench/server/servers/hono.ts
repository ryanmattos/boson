import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { JSON_BODY, TEXT_BODY } from '../scenarios.ts';
import { port, ready } from './_ipc.ts';

const app = new Hono();
app.get('/', (c) => c.text(TEXT_BODY));
app.get('/json', (c) => c.json(JSON_BODY));
app.get('/users/:id', (c) => c.json({ id: c.req.param('id') }));

serve({ fetch: app.fetch, port: port() }, () => ready(['plaintext', 'json', 'params']));
