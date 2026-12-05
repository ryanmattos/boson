import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compileSerializer, compileValidator, t, type Infer } from '@boson/server';

const user = t.object({
  id: t.integer({ min: 1 }),
  name: t.string({ minLength: 2, maxLength: 20 }),
  email: t.string({ format: 'email' }),
  role: t.literal('admin', 'user'),
  tags: t.array(t.string(), { maxItems: 3 }),
  bio: t.optional(t.string()),
  manager: t.nullable(t.object({ id: t.integer() })),
});
type User = Infer<typeof user>;

// Checagem de tipo em tempo de compilação (falha no typecheck se Infer errar).
const sample: User = { id: 1, name: 'Ana', email: 'ana@x.io', role: 'admin', tags: ['a'], manager: null };
// @ts-expect-error role só aceita 'admin' | 'user'
const wrong: User = { ...sample, role: 'root' };
void wrong;

describe('compileValidator', () => {
  const validate = compileValidator(user);

  it('aceita valor válido', () => {
    assert.equal(validate(sample), null);
    assert.equal(validate({ ...sample, bio: 'oi', manager: { id: 2 } }), null);
  });

  it('lista todos os problemas com o caminho', () => {
    const issues = validate({ id: 0, name: 'A', email: 'nope', role: 'root', tags: ['a', 'b', 'c', 4], manager: { id: 'x' } });
    assert.deepEqual(
      issues?.map((i) => i.path),
      ['id', 'name', 'email', 'role', 'tags', 'tags[3]', 'manager.id'],
    );
  });

  it('acusa obrigatório ausente e tipo errado na raiz', () => {
    assert.deepEqual(validate({})?.slice(0, 2), [
      { path: 'id', message: 'obrigatório' },
      { path: 'name', message: 'obrigatório' },
    ]);
    assert.deepEqual(validate([]), [{ path: '', message: 'esperava objeto' }]);
  });

  it('converte texto em número e booleano com coerce', () => {
    const v = compileValidator(t.object({ n: t.integer(), b: t.boolean(), l: t.literal(1, 2) }), { coerce: true });
    const params: Record<string, unknown> = { n: '42', b: 'true', l: '2' };
    assert.equal(v(params), null);
    assert.deepEqual(params, { n: 42, b: true, l: 2 });
    assert.equal(v({ n: '4.5', b: 'x', l: '3' })?.length, 3);
  });
});

describe('compileSerializer', () => {
  const serialize = compileSerializer(user);

  it('gera o mesmo JSON que JSON.stringify para valores válidos', () => {
    const full = { ...sample, bio: 'aspas " e \\ e \n', manager: { id: 2 } };
    assert.deepEqual(JSON.parse(serialize(full)), full);
    assert.deepEqual(JSON.parse(serialize(sample)), sample);
  });

  it('não deixa vazar campos fora do schema', () => {
    const out = JSON.parse(serialize({ ...sample, password: 'segredo' }));
    assert.equal('password' in out, false);
  });

  it('arrays, nulos e números não finitos', () => {
    const s = compileSerializer(t.array(t.object({ x: t.nullable(t.number()) })));
    assert.equal(s([{ x: 1 }, { x: null }, { x: Number.NaN }]), '[{"x":1},{"x":null},{"x":null}]');
    assert.equal(s([]), '[]');
  });
});
