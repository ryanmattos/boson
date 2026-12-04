/**
 * Linha de base: DOM "na mão", sem framework. É o teto que o client do Boson
 * deve tentar alcançar. Cada linha é um clone de <template> e guardamos as
 * referências dos nós de texto para atualizar sem consultar o DOM.
 */
import { buildData, type RowData } from '../../../shared/data.ts';

const app = document.getElementById('app')!;
app.innerHTML = `
  <button id="run">Criar 1.000 linhas</button>
  <button id="runlots">Criar 10.000 linhas</button>
  <button id="update">Atualizar cada 10ª linha</button>
  <button id="swaprows">Trocar linhas 2 e 999</button>
  <button id="clear">Limpar</button>
  <table><tbody id="tbody"></tbody></table>`;

const tbody = document.getElementById('tbody') as HTMLTableSectionElement;
const tpl = document.createElement('template');
tpl.innerHTML = '<tr><td> </td><td> </td></tr>';
const rowTpl = tpl.content.firstChild as HTMLTableRowElement;

interface Row {
  data: RowData;
  el: HTMLTableRowElement;
  label: Text;
}
let rows: Row[] = [];

function createRow(data: RowData): Row {
  const el = rowTpl.cloneNode(true) as HTMLTableRowElement;
  const idText = el.firstChild!.firstChild as Text;
  const label = el.lastChild!.firstChild as Text;
  idText.data = String(data.id);
  label.data = data.label;
  return { data, el, label };
}

function create(count: number): void {
  clear();
  const frag = document.createDocumentFragment();
  const next = new Array<Row>(count);
  for (const [i, d] of buildData(count).entries()) {
    const r = createRow(d);
    next[i] = r;
    frag.appendChild(r.el);
  }
  rows = next;
  tbody.appendChild(frag);
}

function clear(): void {
  tbody.textContent = '';
  rows = [];
}

function update(): void {
  for (let i = 0; i < rows.length; i += 10) {
    const r = rows[i]!;
    r.data.label += ' !!!';
    r.label.data = r.data.label;
  }
}

function swap(): void {
  if (rows.length < 999) return;
  const a = rows[1]!;
  const b = rows[998]!;
  const afterB = b.el.nextSibling;
  tbody.insertBefore(b.el, a.el);
  tbody.insertBefore(a.el, afterB);
  rows[1] = b;
  rows[998] = a;
}

document.getElementById('run')!.addEventListener('click', () => create(1_000));
document.getElementById('runlots')!.addEventListener('click', () => create(10_000));
document.getElementById('update')!.addEventListener('click', update);
document.getElementById('swaprows')!.addEventListener('click', swap);
document.getElementById('clear')!.addEventListener('click', clear);
