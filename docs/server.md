# @boson/server: guia rápido

```ts
import { boson, t, reply, HttpError, type Middleware } from '@boson/server';

const log: Middleware = async (ctx, next) => {
  const t0 = performance.now();
  const out = await next(ctx);
  console.log(ctx.method, ctx.path, `${(performance.now() - t0).toFixed(2)}ms`);
  return out;
};

const app = boson()                       // transport: 'native' (padrão) ou 'node'
  .use(log)                               // middleware global
  .get('/', () => 'Hello, World!')        // string -> text/plain
  .get('/users/:id', (ctx) => ({ id: ctx.params.id }))  // ctx.params.id: string (inferido do caminho)
  .get(
    '/posts/:id',
    {
      params: t.object({ id: t.integer({ min: 1 }) }),  // ctx.params.id: number (convertido e validado)
      query: t.object({ full: t.optional(t.boolean()) }),
      response: t.object({ id: t.integer(), title: t.string() }),
    },
    (ctx) => ({ id: ctx.params.id, title: 'Olá', draft: true }), // "draft" não sai: não está no schema
  )
  .post(
    '/users',
    { body: t.object({ name: t.string({ minLength: 2 }), email: t.string({ format: 'email' }) }) },
    (ctx) => reply(201, ctx.body, { location: '/users/1' }),  // ctx.body já validado e tipado
  )
  .get('/files/*', (ctx) => ctx.params['*'])
  .get('/teapot', () => {
    throw new HttpError(418, 'sou um bule');
  });

await app.listen(3000);
const res = await app.inject('GET', '/users/42'); // sem rede, útil em testes
```

## Respostas

| handler devolve | resposta |
|---|---|
| `string` | 200 `text/plain` |
| objeto / array | 200 JSON (com o serializador do schema `response`, se houver) |
| `Uint8Array` | 200 `application/octet-stream` |
| `undefined` | 204 |
| async iterable (async generator, `ReadableStream`) | 200 em streaming (`transfer-encoding: chunked`), com backpressure; para o generator se o cliente desconectar |
| `reply(status, body, headers)` | status e headers explícitos |
| `throw new HttpError(status, msg)` | `{"error": msg}` com o status |
| erro de validação | 400 `{"error": "Requisição inválida", "issues": [{ "in": "body", "path": "email", "message": "e-mail inválido" }]}` |
| qualquer outro erro | 500, com o erro no `console.error` |

## Streaming

```ts
app.get('/eventos', () =>
  reply(200, (async function* () {
    for (let i = 0; ; i++) {
      yield `data: ${i}\n\n`;
      await new Promise((r) => setTimeout(r, 1000));
    }
  })(), { 'content-type': 'text/event-stream' }),
);
```

Se o cliente desconectar, o `finally` do generator roda. Se o generator lançar erro no meio, a conexão é cortada (o status 200 já saiu, então é a única forma honesta de avisar o cliente).

## Timeouts

`boson({ keepAliveTimeout: 5000, requestTimeout: 30000, writeTimeout: 60000 })`, em ms, 0 desliga. `requestTimeout` é o tempo para o request chegar inteiro (cabeçalho e corpo): responde 408 e protege contra slowloris.

## Middlewares

`(ctx, next) => resultado`. Chame `next(ctx)` para seguir ou devolva algo para encerrar ali. Globais (`app.use`) rodam antes dos da rota (`{ use: [...] }`). Dados entre middlewares vão em `ctx.state`.

## Como fica rápido

- **Roteador:** rotas estáticas num `Map` (um lookup). Rotas com parâmetro numa árvore por segmento, com prioridade estático > `:param` > `*`. O match anda pela string com `indexOf`, sem `split`, e reaproveita o array de valores.
- **Params com formato fixo:** cada rota ganha uma função gerada `(v) => ({ id: v[0] })`. Todo objeto de params daquela rota tem a mesma hidden class, então o acesso `ctx.params.id` no handler fica monomórfico.
- **Middlewares compilados:** a cadeia é montada uma vez por rota. Cada middleware recebe um `next` pré-pronto, então nenhuma closure é criada por request.
- **Validação gerada por código:** cada schema vira uma função JavaScript sem recursão genérica (cerca de 13 ns para validar um objeto de 5 campos).
- **Serialização por projeção:** testamos gerar o JSON concatenando strings (estilo fast-json-stringify) e ficou cerca de 1,8x mais lento que o `JSON.stringify` do V8 14. A versão final projeta o valor num objeto de formato fixo e chama o `JSON.stringify` nativo: fica a poucos por cento dele e ainda filtra os campos.
- **Headers fixos** (`content-type` de texto/JSON/binário) são registrados uma vez no Rust e enviados por id.
