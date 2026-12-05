/**
 * Bindings tipados do addon nativo (`boson.node`, compilado de `src/*.rs`).
 *
 * Contrato:
 * - o handler é chamado como `handler(method, url, conn, seq)`, de forma síncrona,
 *   direto do event loop do Node;
 * - a resposta é enviada com `end(conn, seq, status, headers, body)`, na hora ou depois;
 * - `headers` é o id de um bloco registrado com `registerHeaders` (caminho rápido:
 *   nenhuma conversão de string por request) ou uma string já formatada
 *   (`"content-type: text/plain\r\n"`);
 * - `header`, `headers` e `body` funcionam até a resposta ser enviada.
 */
import { createRequire } from 'node:module';

export type NativeHandler = (method: string, url: string, conn: number, seq: number) => void;

export interface NativeServer {
  /** Começa a ouvir. Devolve a porta (útil com porta 0). Lança erro se não conseguir. */
  listen(port: number, host?: string): number;
  /** Para de aceitar conexões e fecha as abertas. */
  close(): void;
  /** Envia a resposta. Devolve false se a conexão já fechou ou o request já foi respondido. */
  end(conn: number, seq: number, status: number, headers?: number | string, body?: string | Uint8Array): boolean;
  /**
   * Começa uma resposta em streaming (`transfer-encoding: chunked`). Depois use
   * `write` para cada pedaço e `end(conn, seq, 0)` para terminar.
   */
  writeHead(conn: number, seq: number, status: number, headers?: number | string): boolean;
  /** Envia um pedaço do stream. 1 = pode continuar, 0 = espere o evento drain, -1 = conexão fechou. */
  write(conn: number, seq: number, chunk: string | Uint8Array): 1 | 0 | -1;
  /** Fecha a conexão na hora (erro no meio de um stream). */
  abort(conn: number): boolean;
  /** Eventos por conexão: 1 = drain (pode voltar a escrever), 2 = fechou com respostas pendentes. */
  setEventHandler(handler: (type: 1 | 2, conn: number) => void): void;
  /** Timeouts em ms (0 desliga): keep-alive ocioso (5s), request chegando (30s), escrita travada (60s). */
  setTimeouts(keepAliveMs?: number, requestMs?: number, writeMs?: number): void;
  /** Registra um bloco fixo de headers (`"nome: valor\r\n..."`) e devolve o id para usar em `end`. */
  registerHeaders(block: string): number;
  /** Valor de um header (nome sem diferenciar maiúsculas), decodificado como latin1, igual ao node:http. */
  header(conn: number, seq: number, name: string): string | undefined;
  /** Todos os headers como lista plana: [nome1, valor1, nome2, valor2, ...], nomes em minúsculas. */
  headers(conn: number, seq: number): string[];
  /** Corpo do request (Content-Length ou chunked, já decodificado). */
  body(conn: number, seq: number): Buffer | undefined;
  /** Tamanho máximo do corpo em bytes (padrão 1 MiB). Acima disso: 413. */
  setMaxBody(bytes: number): void;
}

export interface NativeBinding {
  createServer(handler: NativeHandler): NativeServer;
}

let binding: NativeBinding | undefined;
let loadError: Error | undefined;

/** Carrega o addon. Devolve undefined se ele não foi compilado (rode `pnpm --filter @boson/native build`). */
export function loadNative(): NativeBinding | undefined {
  if (binding !== undefined || loadError !== undefined) return binding;
  try {
    binding = createRequire(import.meta.url)('../boson.node') as NativeBinding;
  } catch (err) {
    loadError = err as Error;
  }
  return binding;
}

export function nativeLoadError(): Error | undefined {
  loadNative();
  return loadError;
}
