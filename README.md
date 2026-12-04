# Boson

Framework web em TypeScript focado em desempenho extremo, no servidor (Node/V8) e no navegador.
É um projeto de estudo: a ideia é ir construindo aos poucos e aprender, medindo tudo, até onde dá pra levar o Node e o browser.

## Plano

1. **Fundação e bancada de medição** (este passo): monorepo, TypeScript estrito, benchmarks de servidor e de client, scripts de profiling do V8.
2. **Núcleo do servidor**: roteador em radix tree, pipeline de middlewares compilada, validação e serialização JSON geradas a partir de schema, tipagem de ponta a ponta.
3. **Núcleo do client**: reatividade fina com signals, templates compilados direto para operações no DOM (sem virtual DOM), roteador no client.
4. **Nativo onde o profiling mandar**: Rust via napi-rs (servidor) ou WebAssembly (client) só nos pontos quentes, sempre comparando com a versão em TypeScript.

O projeto continua primariamente em TypeScript; código nativo só entra quando uma medição justificar.

## Estrutura

```
packages/
  server/        @boson/server  (por enquanto: esqueleto com rotas estáticas)
  client/        @boson/client  (reservado para o passo 3)
bench/
  server/        benchmark HTTP (Boson x node:http x Fastify x Hono x uWebSockets.js) e profiling do V8
  client/        benchmark de DOM (vanilla x Solid x Svelte), estilo js-framework-benchmark
  results/       JSONs de cada rodada (ignorados pelo git)
docs/
  benchmarking.md  como medir, como ler os números e os primeiros resultados
```

## Começando

Requisitos: Node 26.14+ (veja `.nvmrc`) e pnpm 10 (`corepack enable`).

```sh
pnpm install
pnpm typecheck        # TypeScript 7, modo estrito máximo
pnpm test             # node:test, roda os .ts direto (type stripping do Node)
pnpm build            # gera dist/ dos pacotes

pnpm bench:server     # benchmark HTTP
pnpm bench:client     # benchmark de DOM (precisa do Chromium do Playwright: pnpm --filter @boson/bench-client exec playwright install chromium)
pnpm bench:profile    # perfil de CPU/heap/deopt/GC de um alvo sob carga
```

Os detalhes de cada comando, opções e como interpretar os resultados estão em [docs/benchmarking.md](docs/benchmarking.md).

## Decisões do passo 1

- **Node roda o TypeScript direto** (`erasableSyntaxOnly`, imports com `.ts`): testes e benchmarks não precisam de build, e o código que o V8 executa é exatamente o que está no arquivo, sem transpilação no meio. Por isso nada de `enum`, `namespace` ou parameter properties.
- **Condição `development` nos exports**: dentro do monorepo os pacotes resolvem para `src/*.ts`; publicados, para `dist/*.js`.
- **TypeScript 7** (o compilador nativo em Go) com `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` e `isolatedDeclarations`.
- **Medir antes de otimizar**: toda otimização dos próximos passos deve vir com um antes/depois destes benchmarks.
