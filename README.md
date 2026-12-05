# Boson

Framework web em TypeScript focado em desempenho extremo, no servidor (Node/V8) e no navegador.
É um projeto de estudo: a ideia é ir construindo aos poucos e aprender, medindo tudo, até onde dá pra levar o Node e o browser.

## Plano

1. **Fundação e bancada de medição** (feito): monorepo, TypeScript estrito, benchmarks de servidor e de client, scripts de profiling do V8.
2. **Núcleo do servidor**
   - **2a. Camada HTTP nativa em Rust** (feito): `@boson/native`, sockets registrados direto no event loop do Node (libuv), sem `node:http`.
   - **2b. Roteador, middlewares e validação** (feito): roteador com parâmetros e curinga, middlewares compilados por rota, schemas tipados com validação e serialização geradas por código, tipos inferidos do caminho. Veja [docs/server.md](docs/server.md).
3. **Núcleo do client** (feito): signals push-pull, templates `html` compilados uma vez para `<template>` + walker gerado (sem virtual DOM), listas com chave e reconciliação por LIS, roteador por History API. Veja [docs/client.md](docs/client.md).
4. **Nativo onde o profiling mandar**: mais Rust (servidor) ou WebAssembly (client) só nos pontos quentes, sempre comparando com a versão em TypeScript.

O projeto continua primariamente em TypeScript; código nativo só entra quando uma medição justificar. A camada HTTP foi adiantada porque o benchmark mostrou que quase todo o custo dos frameworks sobre `node:http` está no próprio `node:http`.

## Estrutura

```
packages/
  native/        @boson/native  camada HTTP/1.1 em Rust (N-API + libuv), ver packages/native/README.md
  server/        @boson/server  API do framework (rotas, middlewares, schemas), sobre a camada nativa ou node:http
  client/        @boson/client  signals, templates compilados, listas e roteador no navegador
bench/
  server/        benchmark HTTP (Boson x node:http x Fastify x Hono x uWebSockets.js) e profiling do V8
  client/        benchmark de DOM (vanilla x Boson x Solid x Svelte), estilo js-framework-benchmark
  results/       JSONs de cada rodada (ignorados pelo git)
docs/
  server.md        guia da API do servidor e das decisões de desempenho
  client.md        guia da API do client e primeiros números
  benchmarking.md  como medir, como ler os números e os primeiros resultados
```

## Começando

Requisitos: Node 26.14+ (veja `.nvmrc`), pnpm 10 (`corepack enable`) e Rust estável (`rustup`), para compilar a camada nativa.

```sh
pnpm install
pnpm --filter @boson/native build   # compila o Rust e gera packages/native/boson.node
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
