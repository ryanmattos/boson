import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import type { Server } from 'node:http';
import { boson } from '@boson/server';

describe('@boson/server (esqueleto)', () => {
  let server: Server;
  let base: string;

  before(async () => {
    server = await boson()
      .get('/', () => 'Hello, World!')
      .get('/json', () => ({ message: 'Hello, World!' }))
      .listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => new Promise<void>((done) => server.close(() => done())));

  it('responde texto', async () => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/plain/);
    assert.equal(await res.text(), 'Hello, World!');
  });

  it('responde JSON', async () => {
    const res = await fetch(`${base}/json?x=1`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { message: 'Hello, World!' });
  });

  it('devolve 404 para rota desconhecida', async () => {
    const res = await fetch(`${base}/nope`);
    assert.equal(res.status, 404);
    await res.arrayBuffer();
  });
});
