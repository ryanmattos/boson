import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Router, paramsFactory } from '@boson/server';

function build(paths: string[]): Router<string> {
  const r = new Router<string>();
  for (const p of paths) r.add(p, p);
  return r;
}

const match = (r: Router<string>, path: string): [string, string[]] | null => {
  const m = r.find(path);
  return m === null ? null : [m.route, [...m.values]];
};

describe('Router', () => {
  const r = build(['/', '/users', '/users/me', '/users/:id', '/users/:id/posts/:postId', '/files/*', '/a/:x/c', '/a/b/d']);

  it('rotas estáticas', () => {
    assert.deepEqual(match(r, '/'), ['/', []]);
    assert.deepEqual(match(r, '/users'), ['/users', []]);
  });

  it('estático tem prioridade sobre parâmetro', () => {
    assert.deepEqual(match(r, '/users/me'), ['/users/me', []]);
    assert.deepEqual(match(r, '/users/42'), ['/users/:id', ['42']]);
  });

  it('vários parâmetros', () => {
    assert.deepEqual(match(r, '/users/7/posts/abc'), ['/users/:id/posts/:postId', ['7', 'abc']]);
  });

  it('curinga pega o resto do caminho', () => {
    assert.deepEqual(match(r, '/files/a/b/c.txt'), ['/files/*', ['a/b/c.txt']]);
  });

  it('volta atrás quando o ramo estático não fecha', () => {
    assert.deepEqual(match(r, '/a/b/c'), ['/a/:x/c', ['b']]);
    assert.deepEqual(match(r, '/a/b/d'), ['/a/b/d', []]);
  });

  it('decodifica parâmetros', () => {
    assert.deepEqual(match(r, '/users/jo%C3%A3o'), ['/users/:id', ['joão']]);
  });

  it('não casa segmento vazio nem caminho desconhecido', () => {
    assert.equal(match(r, '/users/'), null);
    assert.equal(match(r, '/nada'), null);
    assert.equal(match(r, '/users/1/posts'), null);
  });

  it('recusa rotas duplicadas e curinga fora do fim', () => {
    assert.throws(() => build(['/x/:a', '/x/:a']), /duplicada/);
    assert.throws(() => build(['/x/:a', '/x/:b']), /nomes diferentes/);
    assert.throws(() => build(['/x/*/y']), /último segmento/);
    assert.throws(() => build(['sem-barra']), /começar com/);
  });

  it('paramsFactory gera objetos com formato fixo', () => {
    const make = paramsFactory(['id', 'slug']);
    assert.deepEqual(make(['1', 'a']), { id: '1', slug: 'a' });
    assert.deepEqual(Object.keys(make(['2', 'b'])), ['id', 'slug']);
  });
});
