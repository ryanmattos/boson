import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boson, type RunningServer, type Transport } from '@boson/server';

for (const transport of ['native', 'node'] as const satisfies readonly Transport[]) {
  describe(`@boson/server (${transport})`, () => {
    let server: RunningServer;
    let base: string;

    before(async () => {
      server = await boson({ transport })
        .get('/', () => 'Hello, World!')
        .get('/json', () => ({ message: 'Hello, World!' }))
        .get('/empty', () => undefined)
        .get('/bytes', () => new Uint8Array([1, 2, 3]))
        .get('/async', async () => {
          await new Promise((r) => setTimeout(r, 5));
          return { async: true };
        })
        .get('/headers', (ctx) => ({ ua: ctx.header('X-Test'), all: ctx.headers()['x-test'], q: ctx.querystring, a: ctx.query['a'] }))
        .get('/late-header', async (ctx) => {
          await new Promise((r) => setTimeout(r, 5));
          return ctx.header('x-test') ?? 'sumiu';
        })
        .get('/throws', () => {
          throw new Error('de propósito');
        })
        .post('/echo', async (ctx) => new TextDecoder().decode(await ctx.rawBody()))
        .listen(0, '127.0.0.1');
      base = `http://127.0.0.1:${server.port}`;
    });

    after(() => server.close());

    it('usa o transporte pedido', () => assert.equal(server.transport, transport));

    it('responde texto', async () => {
      const res = await fetch(`${base}/`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.equal(await res.text(), 'Hello, World!');
    });

    it('responde JSON e ignora a query no roteamento', async () => {
      const res = await fetch(`${base}/json?x=1`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { message: 'Hello, World!' });
    });

    it('responde 204 sem corpo', async () => {
      const res = await fetch(`${base}/empty`);
      assert.equal(res.status, 204);
      assert.equal(await res.text(), '');
    });

    it('responde bytes', async () => {
      const res = await fetch(`${base}/bytes`);
      assert.equal(res.headers.get('content-type'), 'application/octet-stream');
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([1, 2, 3]));
    });

    it('aceita handler async', async () => {
      assert.deepEqual(await (await fetch(`${base}/async`)).json(), { async: true });
    });

    it('lê headers e query', async () => {
      const res = await fetch(`${base}/headers?a=b`, { headers: { 'x-test': 'olá' } });
      assert.deepEqual(await res.json(), { ua: 'olá', all: 'olá', q: 'a=b', a: 'b' });
    });

    it('lê headers depois de um await', async () => {
      const res = await fetch(`${base}/late-header`, { headers: { 'x-test': 'ainda aqui' } });
      assert.equal(await res.text(), 'ainda aqui');
    });

    it('lê o corpo do request', async () => {
      const res = await fetch(`${base}/echo`, { method: 'POST', body: 'corpo ç' });
      assert.equal(await res.text(), 'corpo ç');
    });

    it('devolve 500 quando o handler lança erro', async () => {
      const original = console.error;
      console.error = () => {};
      try {
        const res = await fetch(`${base}/throws`);
        assert.equal(res.status, 500);
        await res.arrayBuffer();
      } finally {
        console.error = original;
      }
    });

    it('devolve 404 para rota desconhecida', async () => {
      const res = await fetch(`${base}/nope`);
      assert.equal(res.status, 404);
      await res.arrayBuffer();
    });
  });
}
