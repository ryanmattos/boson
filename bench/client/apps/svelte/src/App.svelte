<script lang="ts">
  import { buildData, type RowData } from '../../../shared/data.ts';

  let rows = $state<RowData[]>([]);

  const create = (n: number) => (rows = buildData(n));
  const update = () => {
    for (let i = 0; i < rows.length; i += 10) rows[i]!.label += ' !!!';
  };
  const swap = () => {
    if (rows.length < 999) return;
    const a = rows[1]!;
    rows[1] = rows[998]!;
    rows[998] = a;
  };
  const clear = () => (rows = []);
</script>

<button id="run" onclick={() => create(1_000)}>Criar 1.000 linhas</button>
<button id="runlots" onclick={() => create(10_000)}>Criar 10.000 linhas</button>
<button id="update" onclick={update}>Atualizar cada 10ª linha</button>
<button id="swaprows" onclick={swap}>Trocar linhas 2 e 999</button>
<button id="clear" onclick={clear}>Limpar</button>
<table>
  <tbody id="tbody">
    {#each rows as row (row.id)}
      <tr><td>{row.id}</td><td>{row.label}</td></tr>
    {/each}
  </tbody>
</table>
