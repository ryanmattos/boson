# Benchmarks e profiling

## Servidor: `pnpm bench:server`

Sobe cada alvo num processo filho, aquece, mede com [autocannon](https://github.com/mcollina/autocannon) e coleta CPU e memória de dentro do processo via IPC (funciona igual no Linux e no macOS).

Alvos (`bench/server/servers/`):

| alvo | o que é |
|---|---|
| `node-http` | `node:http` puro, sem framework. Linha de base. |
| `boson` | `@boson/server` sobre a camada nativa em Rust |
| `boson-node` | `@boson/server` sobre `node:http` (mesma API, mede só o ganho da camada nativa) |
| `fastify` | Fastify 5 |
| `hono` | Hono 4 com `@hono/node-server` |
| `uws` | uWebSockets.js (HTTP em C++). Mostra o que dá pra ganhar saindo do `node:http`. Dependência opcional. |

Cenários (`bench/server/scenarios.ts`): `plaintext` (`GET /`), `json` (`GET /json`) e `params` (`GET /users/:id`). Todos os alvos respondem o mesmo corpo e content-type.

Opções:

```sh
pnpm bench:server --targets boson,fastify --scenarios json --duration 20 --warmup 5 \
  --connections 100 --pipelining 1 --workers 2 --runs 3
```

- **µs CPU/req** é o tempo de CPU do processo do servidor dividido pelo número de requests. É a métrica mais confiável para comparar dois servidores rápidos: ela continua válida mesmo quando o gerador de carga está saturado e o req/s empata.
- **MB/s** depende do tamanho da resposta: o uWS manda um header extra (`uWebSockets: 20`), por isso transfere mais bytes no mesmo req/s. MB/s menor com o mesmo req/s significa respostas menores, não servidor mais lento.
- `--runs N` repete cada medição e fica com a mediana. Use 3 ou mais antes de tirar conclusões.
- `--workers N` usa worker threads no autocannon. O padrão depende do número de CPUs.
- A coluna **CPU gerador %** mostra o quanto o próprio autocannon usou. Se ela chegar perto de 100% por thread, o gargalo é o gerador e não o servidor. Com uWebSockets.js isso acontece fácil; para medir o teto de verdade, use um gerador nativo (`oha`, `wrk`) idealmente em outra máquina.
- Feche o que puder na máquina, deixe o notebook na tomada e não compare números de máquinas diferentes.

## Profiling: `pnpm bench:profile`

Roda um alvo sob carga com as flags de diagnóstico do V8 e salva em `profiles/`.

```sh
pnpm bench:profile --target boson --scenario json --mode cpu --duration 10
```

| modo | flag | como abrir |
|---|---|---|
| `cpu` | `--cpu-prof` | `.cpuprofile` no Chrome DevTools (Performance > Load profile) ou em speedscope.app |
| `heap` | `--heap-prof` | `.heapprofile` no Chrome DevTools (Memory) |
| `deopt` | `--trace-opt --trace-deopt` | `deopt.log`: procure `bailout` para ver o motivo de cada desotimização (`wrong map`, `insufficient type feedback`...) |
| `gc` | `--trace-gc` | `gc.log`: uma linha por scavenge/mark-compact com o tempo gasto |

## Client: `pnpm bench:client`

Compila três implementações do mesmo app (`bench/client/apps/`) com Vite e mede no Chromium headless via Playwright, no estilo do [js-framework-benchmark](https://github.com/krausest/js-framework-benchmark):

- `vanilla`: DOM na mão, o teto que o `@boson/client` vai perseguir;
- `solid`: Solid 2;
- `svelte`: Svelte 5.

Todas seguem o mesmo contrato de botões (`#run`, `#runlots`, `#update`, `#swaprows`, `#clear`) e de tabela (`#tbody > tr`). O runner confere a quantidade de linhas depois de cada operação.

Operações: criar 1.000 linhas, substituir 1.000, atualizar cada 10ª, trocar duas linhas, limpar 1.000 e criar 10.000. Cada medição usa uma página nova, com aquecimento antes.

Métricas:

- **Total**: do clique até depois do próximo frame (script + estilo + layout + pintura). Operações curtas ficam presas ao intervalo de frame (~16,7 ms).
- **JS**: do clique até o JavaScript (task + microtasks) terminar, antes de estilo e layout. É aqui que a diferença entre frameworks aparece nas operações pequenas.
- **Heap JS** após carregar e com 1.000 linhas (com GC forçado via DevTools Protocol), e **bundle JS** gzipado.

Opções: `node bench/client/run.ts --apps vanilla,solid --ops create1k,swap --iterations 20 --cpu-throttle 4` (rode `pnpm --filter @boson/bench-client build` antes se mudou algum app).

Limitação conhecida: o tempo é medido de dentro da página. O js-framework-benchmark oficial lê o trace do Chrome, que é mais preciso; dá pra evoluir pra isso quando precisarmos de mais resolução.

## Camada nativa (passo 2a)

Mesmo container de 4 vCPUs, 2 workers no gerador, 5 s por medição.

Sem pipelining (100 conexões):

| alvo | plaintext req/s | json req/s |
|---|---:|---:|
| boson (nativo) | 125,395 | 112,870 |
| uws | 119,328 | 116,499 |
| fastify | 66,634 | 56,883 |
| boson-node | 48,976 | 53,779 |

Com `--pipelining 10`:

| alvo | plaintext req/s | json req/s | RSS pico (MB) |
|---|---:|---:|---:|
| boson (nativo) | 339,123 | 320,896 | 86 |
| uws | 320,128 | 302,605 | 73 |
| fastify | 109,997 | 109,037 | 113 |

Depois das otimizações do caminho quente (headers pré-registrados, strings de método reaproveitadas, uma chamada N-API por string, sem closures por request), medindo µs de CPU por request no mesmo container:

| cenário | boson antes | boson depois | uws |
|---|---:|---:|---:|
| plaintext, pipelining 10 | 2.77 | 2.39 | 2.54 |
| json, pipelining 10 | 2.46 | 2.38 | 2.58 |
| plaintext, sem pipelining | | 4.87 | 5.01 |
| json, sem pipelining | | 5.15 | 4.97 |

Sem pipelining, os dois fazem exatamente as mesmas syscalls por request (um `read`, um `write`, e o `epoll_wait` dividido entre ~50 requests, conferido com `strace -c`), então o custo fica dominado pelo kernel e eles empatam. Com pipelining, onde o custo do JS e da N-API aparece mais, o Boson gasta de 6% a 8% menos CPU por request.

Com o roteador do passo 2b (o Boson passa a ter o cenário `params`), `--pipelining 10`, µs de CPU por request, melhor de 2 rodadas:

| cenário | boson | uws | fastify |
|---|---:|---:|---:|
| plaintext | 2.66 | 2.70 | 8.59 |
| json | 2.71 | 2.83 | 9.28 |
| params | 2.77 | 2.93 | 9.26 |

O roteador, o contexto e a pipeline compilada custam cerca de 0,3 µs por request em relação à camada nativa crua, e o Boson continua no patamar do uWS (que não tem nada disso) e cerca de 3x mais eficiente que o Fastify.

O gerador de carga ficou saturado (cerca de 200% de CPU em 2 workers) nos dois alvos nativos, então a diferença entre Boson e uWS aqui está dentro do ruído: o que dá pra afirmar é que os dois estão no mesmo patamar, cerca de 2,5x a 3x acima do Fastify. Para separar os dois é preciso um gerador nativo (`oha`, `wrk`) em outra máquina.

## Primeiros resultados (linha de base)

Rodado num container de nuvem com 4 vCPUs, Node 26.14.0 e Chromium 158. Serve para ver a bancada funcionando, não como número definitivo: rode na sua máquina para ter a sua linha de base.

Servidor, `plaintext`, 100 conexões, 2 workers no gerador:

| alvo | req/s | CPU servidor % | RSS pico (MB) | CPU gerador % |
|---|---:|---:|---:|---:|
| uws | 125,224 | 80 | 75.0 | 204 |
| fastify | 61,316 | 99 | 112.0 | 131 |
| hono | 59,448 | 98 | 111.6 | 129 |
| boson | 54,720 | 97 | 103.1 | 130 |
| node-http | 51,648 | 98 | 104.4 | 135 |

O uWebSockets.js saturou o gerador de carga (204% em 2 workers), então o teto dele é ainda maior. Entre os alvos sobre `node:http` a diferença é pequena e ruidosa nesse ambiente: quase todo o custo está no próprio `node:http`, o que já indica onde o passo 2 vai ter que mexer.

Client, só JavaScript, mediana de 5:

| operação | vanilla | solid | svelte |
|---|---:|---:|---:|
| criar 1.000 linhas | 3.1 ms | 6.1 ms | 11.6 ms |
| substituir 1.000 linhas | 5.4 ms | 14.3 ms | 16.7 ms |
| atualizar cada 10ª linha | 0.5 ms | 1.9 ms | 1.3 ms |
| trocar 2 linhas | 0.3 ms | 1.5 ms | 2.9 ms |
| limpar 1.000 linhas | 2.1 ms | 5.9 ms | 4.8 ms |
| criar 10.000 linhas | 39.5 ms | 80.4 ms | 388.7 ms |
| heap JS com 1.000 linhas | 1.99 MB | 3.34 MB | 3.90 MB |
| bundle JS (gzip) | 1.2 KB | 22.6 KB | 15.2 KB |
