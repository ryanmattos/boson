import { For, createStore } from 'solid-js';
import { render } from '@solidjs/web';
import { buildData, type RowData } from '../../../shared/data.ts';

function App() {
  const [state, setState] = createStore<{ rows: RowData[] }>({ rows: [] });

  const create = (n: number) => setState((s) => { s.rows = buildData(n); });
  const update = () =>
    setState((s) => {
      for (let i = 0; i < s.rows.length; i += 10) s.rows[i]!.label += ' !!!';
    });
  const swap = () =>
    setState((s) => {
      if (s.rows.length < 999) return;
      const a = s.rows[1]!;
      s.rows[1] = s.rows[998]!;
      s.rows[998] = a;
    });
  const clear = () => setState((s) => { s.rows = []; });

  return (
    <>
      <button id="run" onClick={() => create(1_000)}>Criar 1.000 linhas</button>
      <button id="runlots" onClick={() => create(10_000)}>Criar 10.000 linhas</button>
      <button id="update" onClick={update}>Atualizar cada 10ª linha</button>
      <button id="swaprows" onClick={swap}>Trocar linhas 2 e 999</button>
      <button id="clear" onClick={clear}>Limpar</button>
      <table>
        <tbody id="tbody">
          <For each={state.rows}>
            {(row) => (
              <tr>
                <td>{row.id}</td>
                <td>{row.label}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </>
  );
}

render(() => <App />, document.getElementById('app')!);
