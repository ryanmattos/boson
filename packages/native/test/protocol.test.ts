/**
 * Testes de protocolo da camada nativa, com sockets crus: pipelining, keep-alive,
 * Connection: close, corpo fatiado em vários pacotes e erros de parse.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { loadNative, type NativeServer } from '@boson/native';

const native = loadNative();

/** Envia `chunks` (com pausas entre eles) e devolve tudo o que o servidor mandou até fechar. */
function raw(port: number, chunks: readonly string[], { waitClose = true } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    sock.setEncoding('latin1');
    sock.on('data', (d: string) => (data += d));
    sock.on('error', reject);
    sock.on('end', () => resolve(data));
    sock.on('connect', async () => {
      for (const c of chunks) {
        sock.write(Buffer.from(c, 'latin1'));
        await new Promise((r) => setTimeout(r, 10));
      }
      if (!waitClose) {
        await new Promise((r) => setTimeout(r, 50));
        sock.destroy();
        resolve(data);
      }
    });
  });
}

const bodies = (resp: string): string[] =>
  resp
    .split('HTTP/1.1 ')
    .slice(1)
    .map((r) => r.slice(r.indexOf('\r\n\r\n') + 4));

describe('@boson/native: protocolo', { skip: native === undefined ? 'addon não compilado' : false }, () => {
  let server: NativeServer;
  let port: number;

  before(() => {
    server = native!.createServer((method, url, conn, seq) => {
      if (url.startsWith('/slow/')) {
        const ms = Number(url.slice(6));
        setTimeout(() => server.end(conn, seq, 200, '', `slow${ms}`), ms);
        return;
      }
      if (method === 'POST') {
        server.end(conn, seq, 200, '', server.body(conn, seq));
        return;
      }
      server.end(conn, seq, 200, 'x-boson: 1\r\n', `${method} ${url}`);
    });
    port = server.listen(0, '127.0.0.1');
  });

  after(() => server.close());

  it('responde requests em pipeline na ordem, mesmo com handlers async fora de ordem', async () => {
    const resp = await raw(port, [
      'GET /slow/40 HTTP/1.1\r\n\r\nGET /slow/5 HTTP/1.1\r\n\r\nGET /a HTTP/1.1\r\nConnection: close\r\n\r\n',
    ]);
    assert.deepEqual(bodies(resp), ['slow40', 'slow5', 'GET /a']);
    assert.match(resp, /connection: close\r\n/);
  });

  it('mantém a conexão viva entre requests (keep-alive)', async () => {
    const resp = await raw(port, ['GET /1 HTTP/1.1\r\n\r\n', 'GET /2 HTTP/1.1\r\n\r\n'], { waitClose: false });
    assert.deepEqual(bodies(resp), ['GET /1', 'GET /2']);
  });

  it('HTTP/1.0 fecha a conexão por padrão', async () => {
    const resp = await raw(port, ['GET /old HTTP/1.0\r\n\r\n']);
    assert.deepEqual(bodies(resp), ['GET /old']);
  });

  it('junta cabeçalho e corpo que chegam em pedaços', async () => {
    const resp = await raw(port, [
      'POST /e HTTP/1.1\r\nContent-Le',
      'ngth: 11\r\nConnection: close\r\n\r\nhello',
      ' world',
    ]);
    assert.deepEqual(bodies(resp), ['hello world']);
  });

  it('responde HEAD sem corpo, mas com content-length', async () => {
    const resp = await raw(port, ['HEAD /h HTTP/1.1\r\nConnection: close\r\n\r\n']);
    assert.match(resp, /content-length: 7\r\n/);
    assert.equal(bodies(resp)[0], '');
  });

  it('400 para request malformado', async () => {
    assert.match(await raw(port, ['NADA DISSO\r\n\r\n']), /^HTTP\/1\.1 400 /);
  });

  it('501 para corpo chunked (ainda não suportado)', async () => {
    const resp = await raw(port, ['POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n']);
    assert.match(resp, /^HTTP\/1\.1 501 /);
  });

  it('413 para corpo acima do limite', async () => {
    server.setMaxBody(4);
    try {
      const resp = await raw(port, ['POST / HTTP/1.1\r\nContent-Length: 5\r\n\r\n12345']);
      assert.match(resp, /^HTTP\/1\.1 413 /);
    } finally {
      server.setMaxBody(1024 * 1024);
    }
  });

  it('431 para cabeçalho grande demais', async () => {
    const resp = await raw(port, [`GET / HTTP/1.1\r\nx-big: ${'a'.repeat(20_000)}\r\n\r\n`]);
    assert.match(resp, /^HTTP\/1\.1 431 /);
  });

  it('end() devolve false para resposta duplicada ou conexão inexistente', () => {
    assert.equal(server.end(123_456, 0, 200), false);
  });
});
