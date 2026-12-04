# @boson/native

Camada HTTP/1.1 do Boson, escrita em Rust e carregada como addon N-API.

## Como funciona

```
socket ──uv_poll──▶ read() ──httparse──▶ handler JS (síncrono) ──end()──▶ outbuf ──write()──▶ socket
```

- **Nada de threads extras.** Os sockets (listener e conexões) são registrados com `uv_poll` no event loop do próprio Node (`napi_get_uv_event_loop`). Quando chegam bytes, o Rust lê, faz o parse e chama o handler JS na mesma thread. Não há fila, `ThreadsafeFunction` nem troca de contexto por request. É a mesma ideia do uWebSockets.js.
- **Um callback scope por leitura, não por request.** Todos os requests que chegaram numa leitura (pipelining) são despachados dentro de um único `napi_open_callback_scope`. Ao fechar o scope, o Node roda `process.nextTick` e as microtasks, então handlers `async` que resolvem na hora entram no mesmo `write`.
- **Duas travessias por request:** a chamada do handler `(method, url, conn, seq)` e o `end(conn, seq, status, headers, body)`. Headers do request só são lidos se o JS pedir (`header`, `headers`), fazendo o parse de novo sob demanda.
- **Resposta serializada direto no buffer de saída.** Strings JS são copiadas como UTF-8 direto para o `Vec<u8>` da conexão (`napi_get_value_string_utf8`), sem `String` intermediária. Headers fixos chegam como uma string já formatada, montada uma vez no JS.
- **Pipelining em ordem.** Cada request ganha um `seq`. A resposta da frente da fila vai direto para o buffer de saída; respostas fora de ordem (handlers async) esperam a vez.
- **Cópia só quando precisa.** Se o handler respondeu na hora, os bytes do request nunca são copiados. Se não respondeu (async), o request é copiado para que `header()` e `body()` continuem funcionando depois do `await`.
- **`Date` em cache**, recalculado no máximo uma vez por segundo.
- **N-API e libuv declaradas à mão** (`src/ffi.rs`), sem napi-rs: fica explícito o custo de cada chamada.

## Limitações atuais

- Corpo com `Transfer-Encoding: chunked` responde 501. Só `Content-Length`.
- Respostas sempre com `Content-Length` (sem streaming).
- Sem TLS, HTTP/2 ou WebSocket.
- Sem timeouts de conexão ociosa ou de request lento.
- Linux e macOS (Windows não testado).

## Comandos

```sh
pnpm --filter @boson/native build        # cargo build --release + copia para boson.node
pnpm --filter @boson/native build:debug  # compila mais rápido, sem otimização
pnpm --filter @boson/native test:rust    # testes em Rust
pnpm test                                # testes de protocolo (sockets crus) e do @boson/server
```
