# @boson/client

Runtime do Boson no navegador: reatividade fina com signals e templates compilados direto para operações no DOM, sem virtual DOM e sem compilador no build (só tagged templates).

```ts
import { signal, computed, effect, html, each, mount, createRouter } from '@boson/client';

const [count, setCount] = signal(0);
const double = computed(() => count() * 2);

mount(() => html`
  <button @click=${() => setCount(count() + 1)}>+1</button>
  <p title=${() => `dobro: ${double()}`}>${count}</p>
`, document.getElementById('app')!);
```

## Reatividade

- `signal(valor, { equals })` devolve `[ler, escrever]`. `escrever` aceita valor ou função `(anterior) => novo`.
- `computed(fn)` é preguiçoso e memoizado; `effect(fn)` roda na hora e de novo quando algo que leu muda.
- `batch(fn)` junta escritas e roda os effects uma vez no fim; `untrack(fn)` lê sem criar dependência.
- `root((dispose) => ...)` cria um dono; `onCleanup(fn)` registra limpeza no dono atual (effect ou root).

Implementação push-pull com estados CLEAN/CHECK/DIRTY (estilo Reactively/Solid 2): uma escrita só marca o grafo; computeds são recalculados no máximo uma vez e só se alguma fonte realmente mudou. Cada aresta guarda o índice dela nos dois lados, então desinscrever é O(1) (swap-remove), sem `Set` nem busca linear.

## Templates

`` html`...` `` é compilado **uma vez por ponto de uso** (cache por `TemplateStringsArray`):

1. Os buracos viram marcadores (`<!--bN-->` no conteúdo, `data-bN` em atributos) e o HTML vai para um `<template>`.
2. Para cada marcador é gerada, com `new Function`, uma função que chega até ele com `firstChild`/`nextSibling` encadeados. Clonar é um `importNode` e achar os buracos não percorre a árvore.
3. Cada render só clona e liga os valores.

Buracos:

| sintaxe | o que faz |
|---|---|
| `${valor}` no conteúdo | texto, nó, array, outro `html`, `each(...)` ou função (vira reativo) |
| `attr=${v}` | atributo (função = reativo; `false`/`null` remove) |
| `.prop=${v}` | propriedade do elemento |
| `@click=${fn}` ou `onclick=${fn}` | evento; eventos comuns (click, input, keydown...) são delegados no `document` |

Um atributo com buraco precisa conter só o buraco (`title="${x}"`); para misturar texto use uma função: `` title=${() => `a ${x()}`} ``.

## Listas

`each(lista, (item, index) => nó, { key })` reconcilia por chave: atalhos para limpar tudo, criar tudo (fragment), prefixo/sufixo iguais e substituir tudo; no caso geral move só o que está fora da maior subsequência crescente (LIS). Cada linha tem seu próprio dono, descartado quando a linha sai. `index` só vira signal se o render declarar o segundo parâmetro.

## Roteador

`createRouter(rotas, { notFound, base })` casa por segmento com a mesma sintaxe do servidor (`/users/:id`, `*`) sobre a History API. Devolve `path`, `params` e `view` (reativos), `navigate(url, { replace })` e `dispose()`. Cliques em `<a>` internos são interceptados.

## Primeiros números

`node bench/client/run.ts`, Chromium headless no container de CI (Linux x64), 10 iterações, medianas. "Só JS" mede até a fila de tarefas esvaziar; "total" inclui estilo, layout e pintura do frame.

| operação (só JS) | vanilla | boson | solid 2 | svelte 5 |
|---|---:|---:|---:|---:|
| criar 1.000 linhas | 3.3 ms | 4.6 ms | 4.8 ms | 12.6 ms |
| substituir 1.000 | 5.7 ms | 9.5 ms | 14.2 ms | 16.5 ms |
| atualizar cada 10ª | 0.3 ms | 0.7 ms | 1.5 ms | 1.4 ms |
| trocar 2 linhas | 0.2 ms | 0.8 ms | 1.8 ms | 2.8 ms |
| limpar 1.000 | 1.9 ms | 3.3 ms | 5.7 ms | 7.3 ms |
| criar 10.000 | 31.2 ms | 70.8 ms | 83.1 ms | 388.5 ms |
| heap com 1.000 linhas | 1.99 MB | 2.67 MB | 3.34 MB | 3.91 MB |
| bundle (gzip) | 1.2 KB | 4.4 KB | 22.6 KB | 15.2 KB |

No tempo total por frame as quatro ficam próximas, porque layout e pintura dominam. O próximo alvo é o "criar 10.000", onde ainda gastamos 2,3x o vanilla (criação dos donos e signals por linha).
