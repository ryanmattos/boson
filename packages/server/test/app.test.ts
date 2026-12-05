import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HttpError, boson, reply, t, type Middleware } from '@boson/server';

describe('app: rotas, middlewares e validação (inject)', () => {
  const order: string[] = [];
  const timing: Middleware = async (ctx, next) => {
    order.push('global:antes');
    const out = await next(ctx);
    order.push('global:depois');
    return out;
  };
  const auth: Middleware = (ctx, next) => (ctx.header('authorization') === 'ok' ? next(ctx) : reply(401, { error: 'não autorizado' }));

  const app = boson()
    .use(timing)
    .get('/users/:id', (ctx) => ({ id: ctx.params.id }))
    .get(
      '/typed/:id',
      { params: t.object({ id: t.integer({ min: 1 }) }), query: t.object({ full: t.optional(t.boolean()) }) },
      (ctx) => {
        const id: number = ctx.params.id; // tipado como number pelo schema
        return { id, full: ctx.query.full ?? false };
      },
    )
    .post(
      '/users',
      {
        body: t.object({ name: t.string({ minLength: 2 }), age: t.integer({ min: 0 }) }),
        response: t.object({ name: t.string(), age: t.integer() }),
      },
      (ctx) => reply(201, { ...ctx.body, secret: 'não sai' }, { location: '/users/1' }),
    )
    .get('/private', { use: [auth] }, () => 'segredo')
    .get('/teapot', () => {
      throw new HttpError(418, 'sou um bule');
    })
    .get('/files/*', (ctx) => ctx.params['*']);

  it('parâmetros do caminho', async () => {
    const res = await app.inject('GET', '/users/abc');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { id: 'abc' });
  });

  it('valida e converte params e query', async () => {
    assert.deepEqual(JSON.parse((await app.inject('GET', '/typed/5?full=true')).body), { id: 5, full: true });
    const bad = await app.inject('GET', '/typed/0?full=talvez');
    assert.equal(bad.status, 400);
    assert.deepEqual(
      JSON.parse(bad.body).issues.map((i: { in: string; path: string }) => `${i.in}:${i.path}`),
      ['params:id'],
    );
    const badQuery = await app.inject('GET', '/typed/5?full=talvez');
    assert.equal(JSON.parse(badQuery.body).issues[0].in, 'query');
  });

  it('valida o corpo, aplica status/headers e o schema de resposta', async () => {
    const ok = await app.inject('POST', '/users', { body: JSON.stringify({ name: 'Ana', age: 30 }) });
    assert.equal(ok.status, 201);
    assert.equal(ok.headers['location'], '/users/1');
    assert.deepEqual(JSON.parse(ok.body), { name: 'Ana', age: 30 });

    const bad = await app.inject('POST', '/users', { body: JSON.stringify({ name: 'A' }) });
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.body).issues.length, 2);

    const notJson = await app.inject('POST', '/users', { body: '{oops' });
    assert.equal(notJson.status, 400);
  });

  it('middleware de rota pode encerrar a requisição', async () => {
    assert.equal((await app.inject('GET', '/private')).status, 401);
    const ok = await app.inject('GET', '/private', { headers: { Authorization: 'ok' } });
    assert.equal(ok.body, 'segredo');
  });

  it('middlewares globais rodam em volta do handler, na ordem', async () => {
    order.length = 0;
    await app.inject('GET', '/users/1');
    assert.deepEqual(order, ['global:antes', 'global:depois']);
  });

  it('HttpError vira resposta com status', async () => {
    const res = await app.inject('GET', '/teapot');
    assert.equal(res.status, 418);
    assert.deepEqual(JSON.parse(res.body), { error: 'sou um bule' });
  });

  it('curinga e 404', async () => {
    assert.equal((await app.inject('GET', '/files/a/b.txt')).body, 'a/b.txt');
    assert.equal((await app.inject('GET', '/nada')).status, 404);
  });

  it('use() depois das rotas vale para todas', async () => {
    const a = boson().get('/x', () => 'x');
    a.use((ctx, next) => (ctx.path === '/x' ? 'interceptado' : next(ctx)));
    assert.equal((await a.inject('GET', '/x')).body, 'interceptado');
  });

  it('recusa rota duplicada no registro', () => {
    assert.throws(() => boson().get('/a/:id', () => '1').get('/a/:id', () => '2'), /duplicada/);
  });
});
