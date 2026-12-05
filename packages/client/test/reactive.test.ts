import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { batch, computed, effect, onCleanup, root, signal, untrack } from '@boson/client';

describe('reatividade', () => {
  it('effect roda de novo quando o signal muda', () => {
    const [n, setN] = signal(1);
    const seen: number[] = [];
    root(() => effect(() => void seen.push(n())));
    setN(2);
    setN(2); // mesmo valor: não propaga
    setN((v) => v + 1);
    assert.deepEqual(seen, [1, 2, 3]);
  });

  it('computed é preguiçoso, tem cache e evita o diamante', () => {
    const [a, setA] = signal(1);
    let runs = 0;
    const b = computed(() => a() * 2);
    const c = computed(() => a() + 1);
    const d = computed(() => {
      runs++;
      return b() + c();
    });
    assert.equal(runs, 0); // ninguém leu ainda
    const seen: number[] = [];
    root(() => effect(() => void seen.push(d())));
    setA(2);
    assert.deepEqual(seen, [4, 7]);
    assert.equal(runs, 2); // uma vez por mudança, não duas
  });

  it('não propaga quando o computed recalcula para o mesmo valor', () => {
    const [n, setN] = signal(1);
    const parity = computed(() => n() % 2);
    let runs = 0;
    root(() =>
      effect(() => {
        parity();
        runs++;
      }),
    );
    setN(3);
    assert.equal(runs, 1);
    setN(4);
    assert.equal(runs, 2);
  });

  it('batch junta escritas', () => {
    const [a, setA] = signal(0);
    const [b, setB] = signal(0);
    const seen: number[] = [];
    root(() => effect(() => void seen.push(a() + b())));
    batch(() => {
      setA(1);
      setB(2);
    });
    assert.deepEqual(seen, [0, 3]);
  });

  it('dependências dinâmicas: deixa de ouvir o ramo que não é mais lido', () => {
    const [flag, setFlag] = signal(true);
    const [x, setX] = signal(0);
    let runs = 0;
    root(() =>
      effect(() => {
        runs++;
        if (flag()) x();
      }),
    );
    setFlag(false);
    const before = runs;
    setX(1);
    assert.equal(runs, before);
  });

  it('untrack não cria dependência', () => {
    const [a, setA] = signal(0);
    let runs = 0;
    root(() =>
      effect(() => {
        runs++;
        untrack(a);
      }),
    );
    setA(1);
    assert.equal(runs, 1);
  });

  it('cleanup e descarte de filhos quando o pai roda de novo', () => {
    const [outer, setOuter] = signal(0);
    const [inner, setInner] = signal(0);
    const log: string[] = [];
    const dispose = root((d) => {
      effect(() => {
        const o = outer();
        effect(() => {
          log.push(`inner ${o}:${inner()}`);
          onCleanup(() => log.push(`cleanup ${o}`));
        });
      });
      return d;
    });
    setOuter(1); // descarta o effect interno antigo
    setInner(1); // só o interno novo roda
    dispose();
    assert.deepEqual(log, ['inner 0:0', 'cleanup 0', 'inner 1:0', 'cleanup 1', 'inner 1:1', 'cleanup 1']);
    setInner(2);
    assert.equal(log.length, 6); // descartado: nada mais roda
  });

  it('effect pode escrever em outro signal', () => {
    const [a, setA] = signal(1);
    const [b, setB] = signal(0);
    const seen: number[] = [];
    root(() => {
      effect(() => setB(a() * 10));
      effect(() => void seen.push(b()));
    });
    setA(2);
    assert.deepEqual(seen, [10, 20]);
  });
});
