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
  /** Registra um bloco fixo de headers (`"nome: valor\r\n..."`) e devolve o id para usar em `end`. */
  registerHeaders(block: string): number;
  /** Valor de um header (nome sem diferenciar maiúsculas), decodificado como latin1, igual ao node:http. */
  header(conn: number, seq: number, name: string): string | undefined;
  /** Todos os headers como lista plana: [nome1, valor1, nome2, valor2, ...], nomes em minúsculas. */
  headers(conn: number, seq: number): string[];
  /** Corpo do request (só Content-Length; chunked ainda responde 501). */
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
