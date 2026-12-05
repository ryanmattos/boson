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
      if (url === '/stream') {
        server.writeHead(conn, seq, 200, 'content-type: text/plain\r\n');
        let i = 0;
        const tick = (): void => {
          if (i < 3) {
            server.write(conn, seq, `parte${i++};`);
            setTimeout(tick, 5);
          } else {
            server.end(conn, seq, 0);
          }
        };
        tick();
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

  it('decodifica corpo chunked, mesmo chegando em pedaços, e segue com o pipeline', async () => {
    const resp = await raw(port, [
      'POST /c HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel',
      'lo\r\n6;ext=1\r\n world\r\n0\r\n',
      'x-trailer: 1\r\n\r\nGET /depois HTTP/1.1\r\nConnection: close\r\n\r\n',
    ]);
    assert.deepEqual(bodies(resp), ['hello world', 'GET /depois']);
  });

  it('recusa Content-Length junto com Transfer-Encoding (request smuggling)', async () => {
    const resp = await raw(port, ['POST / HTTP/1.1\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n']);
    assert.match(resp, /^HTTP\/1\.1 400 /);
  });

  it('501 para Transfer-Encoding que não termina em chunked', async () => {
    assert.match(await raw(port, ['POST / HTTP/1.1\r\nTransfer-Encoding: gzip\r\n\r\n']), /^HTTP\/1\.1 501 /);
  });

  it('400 para chunked malformado', async () => {
    assert.match(await raw(port, ['POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n']), /^HTTP\/1\.1 400 /);
  });

  it('responde 100 Continue antes do corpo quando o cliente pede', async () => {
    const resp = await raw(port, [
      'POST /e HTTP/1.1\r\nContent-Length: 2\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n',
      'ok',
    ]);
    assert.match(resp, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 OK/);
    assert.ok(resp.endsWith('\r\n\r\nok'));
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

  it('streaming com transfer-encoding chunked, em ordem no pipeline', async () => {
    const resp = await raw(port, ['GET /stream HTTP/1.1\r\n\r\nGET /fim HTTP/1.1\r\nConnection: close\r\n\r\n']);
    assert.match(resp, /transfer-encoding: chunked\r\n/);
    assert.ok(resp.includes('7\r\nparte0;\r\n7\r\nparte1;\r\n7\r\nparte2;\r\n0\r\n\r\nHTTP/1.1 200 OK'));
    assert.ok(resp.endsWith('GET /fim'));
  });

  it('timeouts: fecha keep-alive ocioso e responde 408 para request lento', async () => {
    server.setTimeouts(300, 600, 1000);
    try {
      const t0 = performance.now();
      const idle = await raw(port, ['GET /1 HTTP/1.1\r\n\r\n']); // espera o servidor fechar
      assert.deepEqual(bodies(idle), ['GET /1']);
      assert.ok(performance.now() - t0 < 2_000);

      const slow = await raw(port, ['GET /lento HTTP/1.1\r\nx-a: 1\r\n']); // nunca termina o cabeçalho
      assert.match(slow, /^HTTP\/1\.1 408 /);
    } finally {
      server.setTimeouts(5_000, 30_000, 60_000);
    }
  });

  it('end() devolve false para resposta duplicada ou conexão inexistente', () => {
    assert.equal(server.end(123_456, 0, 200), false);
  });
});
