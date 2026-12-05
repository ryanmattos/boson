import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boson, type RunningServer, type Transport } from '@boson/server';

for (const transport of ['native', 'node'] as const satisfies readonly Transport[]) {
  describe(`@boson/server (${transport})`, () => {
    let server: RunningServer;
    let base: string;
    const stopped = Promise.withResolvers<void>();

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
        .get('/stream', () =>
          (async function* () {
            for (let i = 0; i < 3; i++) {
              await new Promise((r) => setTimeout(r, 2));
              yield `linha ${i}\n`;
            }
          })(),
        )
        .get('/big', () => {
          const chunk = new Uint8Array(64 * 1024).fill(97);
          return (async function* () {
            for (let i = 0; i < 128; i++) yield chunk; // 8 MiB: passa pelo backpressure
          })();
        })
        .get('/endless', () =>
          (async function* () {
            try {
              for (let i = 0; ; i++) {
                yield 'x'.repeat(16 * 1024);
                await new Promise((r) => setTimeout(r, 1));
              }
            } finally {
              stopped.resolve();
            }
          })(),
        )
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

    it('faz streaming de async generator', async () => {
      const res = await fetch(`${base}/stream`);
      assert.equal(res.headers.get('content-type'), 'application/octet-stream');
      assert.equal(await res.text(), 'linha 0\nlinha 1\nlinha 2\n');
    });

    it('stream grande com backpressure chega inteiro', async () => {
      const buf = new Uint8Array(await (await fetch(`${base}/big`)).arrayBuffer());
      assert.equal(buf.length, 8 * 1024 * 1024);
      assert.equal(buf[buf.length - 1], 97);
    });

    it('para o generator quando o cliente desconecta', async () => {
      const ac = new AbortController();
      const res = await fetch(`${base}/endless`, { signal: ac.signal });
      const reader = res.body!.getReader();
      await reader.read();
      ac.abort();
      await Promise.race([
        stopped.promise,
        new Promise((_, rej) => setTimeout(() => rej(new Error('generator não parou')), 3_000)),
      ]);
    });

    it('devolve 404 para rota desconhecida', async () => {
      const res = await fetch(`${base}/nope`);
      assert.equal(res.status, 404);
      await res.arrayBuffer();
    });
  });
}
