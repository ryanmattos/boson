import { batch, each, html, mount, signal, type Accessor, type Setter } from '@boson/client';
import { buildData } from '../../../shared/data.ts';

interface Row {
  readonly id: number;
  readonly label: Accessor<string>;
  readonly setLabel: Setter<string>;
}

const toRows = (n: number): Row[] =>
  buildData(n).map((d) => {
    const [label, setLabel] = signal(d.label);
    return { id: d.id, label, setLabel };
  });

const [rows, setRows] = signal<Row[]>([]);

const create = (n: number) => setRows(toRows(n));
const update = () =>
  batch(() => {
    const list = rows();
    for (let i = 0; i < list.length; i += 10) {
      const r = list[i]!;
      r.setLabel(r.label() + ' !!!');
    }
  });
const swap = () => {
  const list = rows();
  if (list.length < 999) return;
  const next = list.slice();
  const a = next[1]!;
  next[1] = next[998]!;
  next[998] = a;
  setRows(next);
};
const clear = () => setRows([]);

const App = () => html`
  <button id="run" @click=${() => create(1_000)}>Criar 1.000 linhas</button>
  <button id="runlots" @click=${() => create(10_000)}>Criar 10.000 linhas</button>
  <button id="update" @click=${update}>Atualizar cada 10ª linha</button>
  <button id="swaprows" @click=${swap}>Trocar linhas 2 e 999</button>
  <button id="clear" @click=${clear}>Limpar</button>
  <table>
    <tbody id="tbody">
      ${each(rows, (row) => html`<tr><td>${row.id}</td><td>${row.label}</td></tr>`, { key: (r) => r.id })}
    </tbody>
  </table>
`;

mount(App, document.getElementById('app')!);
