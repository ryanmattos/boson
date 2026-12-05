import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

before(() => GlobalRegistrator.register({ url: 'http://localhost/' }));
after(() => GlobalRegistrator.unregister());

// Importa depois de registrar o DOM global.
const load = () => import('@boson/client');

describe('templates', () => {
  it('cria DOM, liga texto, atributos e eventos', async () => {
    const { html, signal, root } = await load();
    const [count, setCount] = signal(0);
    const clicks: string[] = [];
    const el = root(() =>
      html`<div class="box" data-n=${() => count()}>
        <span>${() => `contagem ${count()}`}</span>
        <button onclick=${(e: Event) => clicks.push((e.currentTarget as Element).tagName)}>+</button>
      </div>`,
    ) as HTMLElement;
    document.body.appendChild(el);
    assert.equal(el.querySelector('span')!.textContent, 'contagem 0');
    assert.equal(el.getAttribute('data-n'), '0');
    const text = el.querySelector('span')!.firstChild;
    setCount(5);
    assert.equal(el.querySelector('span')!.textContent, 'contagem 5');
    assert.equal(el.querySelector('span')!.firstChild, text); // mesmo nó de texto, só .data mudou
    assert.equal(el.getAttribute('data-n'), '5');
    (el.querySelector('button') as HTMLButtonElement).click();
    assert.deepEqual(clicks, ['BUTTON']);
    el.remove();
  });

  it('reaproveita a compilação por ponto de uso e aceita atributos entre aspas', async () => {
    const { html } = await load();
    const make = (v: string) => html`<a href="${v}" title='${v}'>${v}</a>` as HTMLAnchorElement;
    const a = make('x');
    const b = make('y');
    assert.equal(a.getAttribute('href'), 'x');
    assert.equal(b.getAttribute('title'), 'y');
    assert.equal(b.textContent, 'y');
    assert.throws(() => html`<a title="${"z"}!">x</a>`, /só o buraco/);
  });

  it('conteúdo condicional troca nós e descarta effects antigos', async () => {
    const { html, signal, mount } = await load();
    const [on, setOn] = signal(true);
    const host = document.createElement('div');
    const unmount = mount(() => html`<p>${() => (on() ? html`<b>sim</b>` : 'não')}</p>`, host);
    assert.equal(host.innerHTML.replace(/<!--.*?-->/g, ''), '<p><b>sim</b></p>');
    setOn(false);
    assert.equal(host.textContent, 'não');
    unmount();
    assert.equal(host.innerHTML, '');
  });
});

describe('each', () => {
  it('cria, atualiza, troca e remove linhas mexendo no mínimo de nós', async () => {
    const { html, signal, each, mount } = await load();
    type R = { id: number; label: string };
    const mk = (id: number): R => ({ id, label: `r${id}` });
    const [rows, setRows] = signal<R[]>([1, 2, 3, 4, 5].map(mk));
    const host = document.createElement('tbody');
    mount(() => each(rows, (r) => html`<tr><td>${r.label}</td></tr>`, { key: (r) => r.id }), host);
    const labels = () => [...host.querySelectorAll('td')].map((td) => td.textContent).join(',');
    assert.equal(labels(), 'r1,r2,r3,r4,r5');
    const trs = [...host.querySelectorAll('tr')];

    const r = rows();
    setRows([r[0]!, r[3]!, r[2]!, r[1]!, r[4]!]); // troca 2 e 4
    assert.equal(labels(), 'r1,r4,r3,r2,r5');
    const after = [...host.querySelectorAll('tr')];
    assert.equal(after[0], trs[0]); // nós reaproveitados
    assert.equal(after[1], trs[3]);

    setRows([mk(9), ...rows().slice(1, 4), mk(10)]);
    assert.equal(labels(), 'r9,r4,r3,r2,r10');

    setRows([]);
    assert.equal(host.querySelectorAll('tr').length, 0);
    setRows([1, 2].map(mk));
    assert.equal(labels(), 'r1,r2');
  });

  it('LIS: só move o que está fora da maior subsequência crescente', async () => {
    const { _lis } = await import('../src/list.ts');
    assert.deepEqual(_lis(Int32Array.from([2, 0, 1, -1, 3])), [1, 2, 4]);
    assert.deepEqual(_lis(Int32Array.from([])), []);
  });

  it('índice reativo quando o render pede', async () => {
    const { html, signal, each, mount } = await load();
    const a = { n: 'a' };
    const b = { n: 'b' };
    const [items, setItems] = signal([a, b]);
    const host = document.createElement('ul');
    mount(() => each(items, (it, i) => html`<li>${() => `${i()}:${it.n}`}</li>`), host);
    setItems([b, a]);
    assert.equal(host.textContent, '0:b1:a');
  });
});

describe('router', () => {
  it('casa rotas, parâmetros e intercepta links', async () => {
    const { html, createRouter, mount } = await load();
    const router = createRouter(
      {
        '/': () => html`<h1>início</h1>`,
        '/users/:id': (p) => html`<h1>usuário ${p['id']!}</h1>`,
        '/users/me': () => html`<h1>eu</h1>`,
      },
      { notFound: () => html`<h1>404</h1>` },
    );
    const host = document.createElement('div');
    document.body.appendChild(host);
    mount(() => html`<main><a href="/users/42">ir</a>${router.view}</main>`, host);
    assert.equal(host.querySelector('h1')!.textContent, 'início');
    (host.querySelector('a') as HTMLAnchorElement).click();
    assert.equal(location.pathname, '/users/42');
    assert.equal(host.querySelector('h1')!.textContent, 'usuário 42');
    router.navigate('/users/me');
    assert.equal(host.querySelector('h1')!.textContent, 'eu');
    router.navigate('/nada');
    assert.equal(host.querySelector('h1')!.textContent, '404');
    router.dispose();
    host.remove();
  });
});
