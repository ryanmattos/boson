//! Servidor HTTP/1.1 que roda no event loop do próprio Node.
//!
//! Cada socket é registrado na libuv com `uv_poll`. Quando há bytes, lemos,
//! fazemos o parse com `httparse` e chamamos o handler JS de forma síncrona, na
//! mesma thread, sem filas nem troca de thread. As respostas são serializadas
//! direto num buffer de saída por conexão e enviadas com um único `write` por
//! rodada de leitura (o que também dá suporte natural a pipelining).

use crate::date::DateCache;
use crate::ffi::*;
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::VecDeque;
use std::ffi::{c_int, c_void};
use std::net::ToSocketAddrs;
use std::os::fd::AsRawFd;
use std::ptr;

pub const MAX_HEAD: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;
const READ_CHUNK: usize = 64 * 1024;
const IDX_BITS: f64 = 16_777_216.0; // 2^24 conexões simultâneas por servidor

pub struct Server {
    pub env: napi_env,
    handler: napi_ref,
    resource: napi_ref,
    async_ctx: napi_async_context,
    lp: *mut uv_loop_t,
    listener: Option<Socket>,
    listen_poll: *mut uv_handle_t,
    conns: Vec<Option<Box<Conn>>>,
    gens: Vec<u32>,
    free: Vec<u32>,
    to_close: Vec<u32>,
    /// Conexões que receberam resposta durante um dispatch (handlers async de outras conexões).
    touched: Vec<u32>,
    date: DateCache,
    /// Blocos de headers fixos registrados pelo JS (`registerHeaders`), usados por índice.
    presets: Vec<Box<[u8]>>,
    /// Strings JS dos métodos mais comuns, criadas uma vez (evita alocar uma string por request).
    methods: [napi_ref; 7],
    /// Buffer de rascunho para converter strings JS em UTF-8 com uma única chamada N-API.
    scratch: Vec<u8>,
    pub max_body: usize,
    current: Option<Current>,
    dispatching: bool,
    closed: bool,
}

/// Request sendo despachado agora, de forma síncrona: os bytes ainda estão em `inbuf`.
#[derive(Clone, Copy)]
struct Current {
    idx: u32,
    seq: u32,
    start: usize,
    len: usize,
}

struct Conn {
    idx: u32,
    server: *mut Server,
    sock: Socket,
    poll: *mut uv_handle_t,
    events: c_int,
    inbuf: Vec<u8>,
    outbuf: Vec<u8>,
    out_pos: usize,
    /// Respostas na ordem dos requests (pipelining). A da frente vai direto para `outbuf`.
    pending: VecDeque<Pending>,
    next_seq: u32,
    /// Não processa mais requests (Connection: close, erro de protocolo ou EOF).
    stop_reading: bool,
    eof: bool,
    close_after_flush: bool,
    dead: bool,
}

struct Pending {
    seq: u32,
    done: bool,
    close: bool,
    head_method: bool,
    bytes: Vec<u8>,
    /// Cópia do request, feita só se o handler não respondeu de forma síncrona.
    saved: Option<Box<[u8]>>,
}

impl Server {
    pub unsafe fn new(env: napi_env, handler: napi_value) -> Box<Server> {
        unsafe {
            let mut handler_ref = ptr::null_mut();
            napi_create_reference(env, handler, 1, &mut handler_ref);
            let mut resource = ptr::null_mut();
            napi_create_object(env, &mut resource);
            let mut resource_ref = ptr::null_mut();
            napi_create_reference(env, resource, 1, &mut resource_ref);
            let mut name = ptr::null_mut();
            napi_create_string_latin1(env, c"boson.http".as_ptr(), 10, &mut name);
            let mut async_ctx = ptr::null_mut();
            napi_async_init(env, resource, name, &mut async_ctx);
            let mut lp = ptr::null_mut();
            napi_get_uv_event_loop(env, &mut lp);
            Box::new(Server {
                env,
                handler: handler_ref,
                resource: resource_ref,
                async_ctx,
                lp,
                listener: None,
                listen_poll: ptr::null_mut(),
                conns: Vec::new(),
                gens: Vec::new(),
                free: Vec::new(),
                to_close: Vec::new(),
                touched: Vec::new(),
                date: DateCache::new(),
                presets: Vec::new(),
                methods: [ptr::null_mut(); 7],
                scratch: Vec::with_capacity(16 * 1024),
                max_body: 1024 * 1024,
                current: None,
                dispatching: false,
                closed: false,
            })
        }
    }

    pub unsafe fn listen(this: *mut Server, host: &str, port: u16) -> Result<u16, String> {
        let server = unsafe { &mut *this };
        if server.closed || server.listener.is_some() {
            return Err("servidor já está ouvindo ou foi fechado".into());
        }
        let addr = (host, port)
            .to_socket_addrs()
            .map_err(|e| e.to_string())?
            .next()
            .ok_or_else(|| format!("endereço inválido: {host}"))?;
        let sock = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))
            .map_err(|e| e.to_string())?;
        sock.set_reuse_address(true).map_err(|e| e.to_string())?;
        sock.bind(&addr.into()).map_err(|e| e.to_string())?;
        sock.listen(4096).map_err(|e| e.to_string())?;
        sock.set_nonblocking(true).map_err(|e| e.to_string())?;
        let bound = sock
            .local_addr()
            .ok()
            .and_then(|a| a.as_socket())
            .map(|a| a.port())
            .unwrap_or(port);
        unsafe {
            let poll = alloc_poll();
            if uv_poll_init(server.lp, poll, sock.as_raw_fd()) != 0 {
                free_poll(poll);
                return Err("uv_poll_init falhou".into());
            }
            set_handle_data(poll, this as *mut c_void);
            uv_poll_start(poll, UV_READABLE, on_listen);
            server.listen_poll = poll;
        }
        server.listener = Some(sock);
        Ok(bound)
    }

    pub unsafe fn close(this: *mut Server) {
        let server = unsafe { &mut *this };
        if server.closed {
            return;
        }
        server.closed = true;
        if !server.listen_poll.is_null() {
            unsafe {
                uv_poll_stop(server.listen_poll);
                uv_close(server.listen_poll, Some(free_poll));
            }
            server.listen_poll = ptr::null_mut();
        }
        server.listener = None;
        for idx in 0..server.conns.len() as u32 {
            if server.conns[idx as usize].is_some() {
                unsafe { close_conn(this, idx) };
            }
        }
        unsafe {
            napi_delete_reference(server.env, server.handler);
            napi_delete_reference(server.env, server.resource);
        }
    }

    pub fn register_headers(&mut self, block: &[u8]) -> u32 {
        self.presets.push(block.into());
        (self.presets.len() - 1) as u32
    }

    /// String JS do método: reaproveita as dos métodos comuns.
    unsafe fn method_value(&mut self, method: &str) -> napi_value {
        const COMMON: [&str; 7] = ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"];
        let env = self.env;
        let mut v = ptr::null_mut();
        if let Some(i) = COMMON.iter().position(|m| *m == method) {
            unsafe {
                if self.methods[i].is_null() {
                    napi_create_string_latin1(env, method.as_ptr().cast(), method.len(), &mut v);
                    napi_create_reference(env, v, 1, &mut self.methods[i]);
                } else {
                    napi_get_reference_value(env, self.methods[i], &mut v);
                }
            }
        } else {
            unsafe { napi_create_string_latin1(env, method.as_ptr().cast(), method.len(), &mut v) };
        }
        v
    }

    fn key(&self, idx: u32) -> f64 {
        self.gens[idx as usize] as f64 * IDX_BITS + idx as f64
    }

    /// Converte a chave recebida do JS em ponteiro para a conexão, se ela ainda existir.
    unsafe fn conn_by_key(this: *mut Server, key: f64) -> Option<*mut Conn> {
        if !(key >= 0.0) {
            return None;
        }
        let server = unsafe { &mut *this };
        let idx = (key % IDX_BITS) as u32;
        let generation = (key / IDX_BITS).floor() as u32;
        if server.gens.get(idx as usize) != Some(&generation) {
            return None;
        }
        unsafe { conn_ptr(this, idx) }
    }
}

unsafe fn conn_ptr(this: *mut Server, idx: u32) -> Option<*mut Conn> {
    let server = unsafe { &mut *this };
    match server.conns.get_mut(idx as usize) {
        Some(Some(c)) if !c.dead => Some(&mut **c as *mut Conn),
        _ => None,
    }
}

unsafe extern "C" fn on_listen(handle: *mut uv_handle_t, status: c_int, _events: c_int) {
    let this = unsafe { handle_data(handle) } as *mut Server;
    let server = unsafe { &mut *this };
    if status < 0 {
        return;
    }
    loop {
        let Some(listener) = server.listener.as_ref() else {
            return;
        };
        match listener.accept() {
            Ok((sock, _)) => {
                if sock.set_nonblocking(true).is_err() {
                    continue;
                }
                let _ = sock.set_tcp_nodelay(true);
                unsafe { add_conn(this, sock) };
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return, // WouldBlock, ou EMFILE etc.: tenta de novo no próximo evento
        }
    }
}

unsafe fn add_conn(this: *mut Server, sock: Socket) {
    let server = unsafe { &mut *this };
    let idx = match server.free.pop() {
        Some(i) => i,
        None => {
            if server.conns.len() >= IDX_BITS as usize {
                return; // limite de conexões: o socket é fechado ao sair do escopo
            }
            server.conns.push(None);
            server.gens.push(0);
            (server.conns.len() - 1) as u32
        }
    };
    unsafe {
        let poll = alloc_poll();
        if uv_poll_init(server.lp, poll, sock.as_raw_fd()) != 0 {
            free_poll(poll);
            server.free.push(idx);
            return;
        }
        let mut conn = Box::new(Conn {
            idx,
            server: this,
            sock,
            poll,
            events: UV_READABLE,
            inbuf: Vec::with_capacity(READ_CHUNK),
            outbuf: Vec::with_capacity(READ_CHUNK),
            out_pos: 0,
            pending: VecDeque::new(),
            next_seq: 0,
            stop_reading: false,
            eof: false,
            close_after_flush: false,
            dead: false,
        });
        set_handle_data(poll, &mut *conn as *mut Conn as *mut c_void);
        uv_poll_start(poll, UV_READABLE, on_conn);
        server.conns[idx as usize] = Some(conn);
    }
}

unsafe fn close_conn(this: *mut Server, idx: u32) {
    let server = unsafe { &mut *this };
    if server.dispatching {
        // Ainda podemos estar dentro de `process` para esta conexão: adia.
        if let Some(Some(c)) = server.conns.get_mut(idx as usize)
            && !c.dead
        {
            c.dead = true;
            server.to_close.push(idx);
        }
        return;
    }
    if let Some(conn) = server.conns.get_mut(idx as usize).and_then(Option::take) {
        unsafe {
            uv_poll_stop(conn.poll);
            uv_close(conn.poll, Some(free_poll));
        }
        drop(conn); // fecha o fd
        server.gens[idx as usize] = server.gens[idx as usize].wrapping_add(1) % (1 << 28);
        server.free.push(idx);
    }
}

unsafe fn update_poll(conn: &mut Conn) {
    let mut events = 0;
    if !conn.eof {
        events |= UV_READABLE;
    }
    if conn.out_pos < conn.outbuf.len() {
        events |= UV_WRITABLE;
    }
    if events != conn.events {
        conn.events = events;
        unsafe {
            if events == 0 {
                uv_poll_stop(conn.poll);
            } else {
                uv_poll_start(conn.poll, events, on_conn);
            }
        }
    }
}

unsafe extern "C" fn on_conn(handle: *mut uv_handle_t, status: c_int, events: c_int) {
    let conn = unsafe { &mut *(handle_data(handle) as *mut Conn) };
    let this = conn.server;
    let idx = conn.idx;
    if status < 0 {
        unsafe { close_conn(this, idx) };
        return;
    }
    if events & UV_WRITABLE != 0 {
        unsafe { flush(this, idx) };
        if unsafe { conn_ptr(this, idx) }.is_none() {
            return;
        }
    }
    if events & UV_READABLE != 0 {
        match read_available(conn) {
            ReadResult::Error => {
                unsafe { close_conn(this, idx) };
                return;
            }
            ReadResult::Eof => conn.eof = true,
            ReadResult::Ok => {}
        }
        if conn.stop_reading {
            conn.inbuf.clear(); // nada mais será processado nesta conexão
        } else if !conn.inbuf.is_empty() {
            unsafe { process(this, idx) };
        }
        unsafe { finish(this, idx) };
    }
}

enum ReadResult {
    Ok,
    Eof,
    Error,
}

fn read_available(conn: &mut Conn) -> ReadResult {
    let fd = conn.sock.as_raw_fd();
    loop {
        conn.inbuf.reserve(READ_CHUNK);
        let spare = conn.inbuf.spare_capacity_mut();
        let cap = spare.len();
        let n = unsafe { libc::read(fd, spare.as_mut_ptr() as *mut c_void, cap) };
        if n > 0 {
            let n = n as usize;
            unsafe { conn.inbuf.set_len(conn.inbuf.len() + n) };
            if n < cap {
                return ReadResult::Ok;
            }
            if conn.inbuf.len() > MAX_HEAD + unsafe { (*conn.server).max_body } + READ_CHUNK {
                return ReadResult::Ok; // o parser vai recusar; não continua lendo
            }
        } else if n == 0 {
            return ReadResult::Eof;
        } else {
            let err = std::io::Error::last_os_error();
            match err.kind() {
                std::io::ErrorKind::WouldBlock => return ReadResult::Ok,
                std::io::ErrorKind::Interrupted => continue,
                _ => return ReadResult::Error,
            }
        }
    }
}

/// Depois de processar ou escrever: envia o que der, decide se fecha e atualiza o poll.
unsafe fn finish(this: *mut Server, idx: u32) {
    unsafe { flush(this, idx) };
    let Some(conn) = (unsafe { conn_ptr(this, idx) }) else {
        return;
    };
    let conn = unsafe { &mut *conn };
    if conn.eof && conn.pending.is_empty() && conn.out_pos >= conn.outbuf.len() {
        unsafe { close_conn(this, idx) };
        return;
    }
    unsafe { update_poll(conn) };
}

fn eq_ignore_case(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .all(|(x, y)| x.to_ascii_lowercase() == y)
}

fn has_token(value: &[u8], token: &str) -> bool {
    value.split(|&c| c == b',').any(|part| {
        let t = part.trim_ascii();
        t.len() == token.len()
            && t.iter()
                .zip(token.bytes())
                .all(|(x, y)| x.to_ascii_lowercase() == y)
    })
}

/// Processa todos os requests completos em `inbuf`.
unsafe fn process(this: *mut Server, idx: u32) {
    let server = unsafe { &mut *this };
    let env = server.env;
    let mut offset = 0usize;
    let mut scopes: Option<(napi_handle_scope, napi_callback_scope, napi_value)> = None;
    server.dispatching = true;
    server.date.get(); // atualiza uma vez por rodada; as respostas usam `peek`

    loop {
        let Some(conn) = (unsafe { conn_ptr(this, idx) }) else {
            break;
        };
        let conn = unsafe { &mut *conn };
        if conn.stop_reading || offset >= conn.inbuf.len() {
            break;
        }
        // Visão sem lifetime do buffer: `inbuf` não é realocado enquanto o handler roda
        // (o JS só escreve em `outbuf`/`pending`).
        let buf: &[u8] = unsafe {
            std::slice::from_raw_parts(conn.inbuf.as_ptr().add(offset), conn.inbuf.len() - offset)
        };
        let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
        let mut req = httparse::Request::new(&mut headers);
        let head_len = match req.parse(buf) {
            Ok(httparse::Status::Complete(n)) if n <= MAX_HEAD => n,
            Ok(httparse::Status::Complete(_)) => {
                queue_error(conn, server, 431);
                break;
            }
            Ok(httparse::Status::Partial) => {
                if buf.len() > MAX_HEAD {
                    queue_error(conn, server, 431);
                }
                break;
            }
            Err(e) => {
                queue_error(
                    conn,
                    server,
                    if e == httparse::Error::TooManyHeaders {
                        431
                    } else {
                        400
                    },
                );
                break;
            }
        };

        let mut body_len = 0usize;
        let mut close = req.version == Some(0);
        let mut bad = 0u32;
        for h in req.headers.iter() {
            if eq_ignore_case(h.name, "content-length") {
                match std::str::from_utf8(h.value)
                    .ok()
                    .and_then(|s| s.trim().parse::<usize>().ok())
                {
                    Some(n) => body_len = n,
                    None => bad = 400,
                }
            } else if eq_ignore_case(h.name, "transfer-encoding") {
                if !h.value.eq_ignore_ascii_case(b"identity") {
                    bad = 501; // corpo chunked ainda não é suportado
                }
            } else if eq_ignore_case(h.name, "connection") {
                if has_token(h.value, "close") {
                    close = true;
                } else if has_token(h.value, "keep-alive") {
                    close = false;
                }
            }
        }
        if bad == 0 && body_len > server.max_body {
            bad = 413;
        }
        if bad != 0 {
            queue_error(conn, server, bad);
            break;
        }
        if buf.len() < head_len + body_len {
            break; // corpo ainda não chegou inteiro
        }

        let method = req.method.unwrap_or("GET");
        let path = req.path.unwrap_or("/");
        let seq = conn.next_seq;
        conn.next_seq = conn.next_seq.wrapping_add(1);
        conn.pending.push_back(Pending {
            seq,
            done: false,
            close,
            head_method: method == "HEAD",
            bytes: Vec::new(),
            saved: None,
        });
        if close {
            conn.stop_reading = true;
        }

        unsafe {
            if scopes.is_none() {
                let mut hs = ptr::null_mut();
                napi_open_handle_scope(env, &mut hs);
                let mut resource = ptr::null_mut();
                napi_get_reference_value(env, server.resource, &mut resource);
                let mut cs = ptr::null_mut();
                napi_open_callback_scope(env, resource, server.async_ctx, &mut cs);
                let mut handler = ptr::null_mut();
                napi_get_reference_value(env, server.handler, &mut handler);
                scopes = Some((hs, cs, handler));
            }
            let handler = scopes.unwrap().2;
            let mut argv = [ptr::null_mut(); 4];
            argv[0] = server.method_value(method);
            napi_create_string_latin1(env, path.as_ptr().cast(), path.len(), &mut argv[1]);
            napi_create_double(env, server.key(idx), &mut argv[2]);
            napi_create_uint32(env, seq, &mut argv[3]);
            let mut undefined = ptr::null_mut();
            napi_get_undefined(env, &mut undefined);

            server.current = Some(Current {
                idx,
                seq,
                start: offset,
                len: head_len + body_len,
            });
            let mut result = ptr::null_mut();
            let status = napi_call_function(env, undefined, handler, 4, argv.as_ptr(), &mut result);
            server.current = None;

            if status != NAPI_OK {
                let mut pending = false;
                napi_is_exception_pending(env, &mut pending);
                if pending {
                    let mut err = ptr::null_mut();
                    napi_get_and_clear_last_exception(env, &mut err);
                    respond_internal(this, idx, seq, 500);
                    napi_fatal_exception(env, err);
                }
            }
        }

        let Some(conn) = (unsafe { conn_ptr(this, idx) }) else {
            break;
        };
        let conn = unsafe { &mut *conn };
        if let Some(p) = conn.pending.iter_mut().find(|p| p.seq == seq)
            && !p.done
        {
            p.saved = Some(conn.inbuf[offset..offset + head_len + body_len].into());
        }
        offset += head_len + body_len;
    }

    if let Some(conn) = unsafe { conn_ptr(this, idx) } {
        let conn = unsafe { &mut *conn };
        if offset >= conn.inbuf.len() {
            conn.inbuf.clear();
        } else if offset > 0 {
            conn.inbuf.drain(..offset);
        }
    }

    if let Some((hs, cs, _)) = scopes {
        unsafe {
            // Fechar o callback scope roda process.nextTick e as microtasks: respostas
            // de handlers async que resolvem já aqui entram no mesmo write.
            napi_close_callback_scope(env, cs);
            napi_close_handle_scope(env, hs);
        }
    }
    server.dispatching = false;
    let to_close = std::mem::take(&mut server.to_close);
    for i in to_close {
        if let Some(Some(c)) = server.conns.get_mut(i as usize) {
            c.dead = false;
        }
        unsafe { close_conn(this, i) };
    }
    let touched = std::mem::take(&mut server.touched);
    for i in touched {
        if i != idx {
            unsafe { finish(this, i) };
        }
    }
}

/// Fila uma resposta de erro do próprio servidor e para de ler a conexão.
fn queue_error(conn: &mut Conn, server: &mut Server, status: u32) {
    let mut bytes = Vec::with_capacity(128);
    write_head(&mut bytes, status, server.date.get(), true);
    bytes.extend_from_slice(b"content-length: 0\r\n\r\n");
    let seq = conn.next_seq;
    conn.next_seq = conn.next_seq.wrapping_add(1);
    conn.pending.push_back(Pending {
        seq,
        done: true,
        close: true,
        head_method: false,
        bytes,
        saved: None,
    });
    conn.stop_reading = true;
    advance(conn);
}

unsafe fn respond_internal(this: *mut Server, idx: u32, seq: u32, status: u32) {
    let server = unsafe { &mut *this };
    let Some(conn) = (unsafe { conn_ptr(this, idx) }) else {
        return;
    };
    let conn = unsafe { &mut *conn };
    let Some(pos) = conn.pending.iter().position(|p| p.seq == seq && !p.done) else {
        return;
    };
    let close = conn.pending[pos].close;
    let mut bytes = Vec::with_capacity(128);
    write_head(&mut bytes, status, server.date.get(), close);
    bytes.extend_from_slice(b"content-length: 0\r\n\r\n");
    let p = &mut conn.pending[pos];
    p.bytes = bytes;
    p.done = true;
    advance(conn);
}

/// Move para `outbuf` as respostas prontas da frente da fila.
fn advance(conn: &mut Conn) {
    while let Some(front) = conn.pending.front() {
        if !front.done {
            break;
        }
        let p = conn.pending.pop_front().unwrap();
        conn.outbuf.extend_from_slice(&p.bytes);
        if p.close {
            conn.close_after_flush = true;
            conn.pending.clear();
            conn.stop_reading = true;
            break;
        }
    }
}

unsafe fn flush(this: *mut Server, idx: u32) {
    let Some(conn) = (unsafe { conn_ptr(this, idx) }) else {
        return;
    };
    let conn = unsafe { &mut *conn };
    let fd = conn.sock.as_raw_fd();
    while conn.out_pos < conn.outbuf.len() {
        let rest = &conn.outbuf[conn.out_pos..];
        let n = unsafe { libc::write(fd, rest.as_ptr() as *const c_void, rest.len()) };
        if n >= 0 {
            conn.out_pos += n as usize;
        } else {
            let err = std::io::Error::last_os_error();
            match err.kind() {
                std::io::ErrorKind::Interrupted => continue,
                std::io::ErrorKind::WouldBlock => {
                    unsafe { update_poll(conn) };
                    return;
                }
                _ => {
                    unsafe { close_conn(this, idx) };
                    return;
                }
            }
        }
    }
    conn.outbuf.clear();
    conn.out_pos = 0;
    if conn.close_after_flush {
        unsafe { close_conn(this, idx) };
        return;
    }
    unsafe { update_poll(conn) };
}

fn reason(status: u32) -> &'static str {
    match status {
        100 => "Continue",
        101 => "Switching Protocols",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Content",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "",
    }
}

fn write_head(out: &mut Vec<u8>, status: u32, date: &[u8; 29], close: bool) {
    let status = status.clamp(100, 999);
    out.extend_from_slice(b"HTTP/1.1 ");
    out.extend_from_slice(&[
        b'0' + (status / 100) as u8,
        b'0' + (status / 10 % 10) as u8,
        b'0' + (status % 10) as u8,
        b' ',
    ]);
    out.extend_from_slice(reason(status).as_bytes());
    out.extend_from_slice(b"\r\ndate: ");
    out.extend_from_slice(date);
    out.extend_from_slice(b"\r\n");
    if close {
        out.extend_from_slice(b"connection: close\r\n");
    }
}

fn write_usize(out: &mut Vec<u8>, mut n: usize) {
    let mut tmp = [0u8; 20];
    let mut i = tmp.len();
    loop {
        i -= 1;
        tmp[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    out.extend_from_slice(&tmp[i..]);
}

enum Body {
    Empty,
    /// String já convertida para UTF-8 em `Server::scratch`.
    Scratch(usize),
    Bytes(*const u8, usize),
}

/// Converte uma string JS para UTF-8 em `scratch` com uma chamada N-API só
/// (em vez de uma para medir e outra para copiar). Se não couber, mede e repete.
unsafe fn string_to_scratch(env: napi_env, scratch: &mut Vec<u8>, value: napi_value) -> usize {
    scratch.clear();
    let cap = scratch.capacity();
    let mut written = 0usize;
    unsafe {
        napi_get_value_string_utf8(env, value, scratch.as_mut_ptr().cast(), cap, &mut written);
    }
    // napi escreve no máximo cap - 1 bytes + NUL: se encheu, pode ter truncado.
    if written + 1 >= cap {
        let mut len = 0usize;
        unsafe { napi_get_value_string_utf8(env, value, ptr::null_mut(), 0, &mut len) };
        scratch.reserve(len + 1);
        unsafe {
            napi_get_value_string_utf8(
                env,
                value,
                scratch.as_mut_ptr().cast(),
                len + 1,
                &mut written,
            );
        }
    }
    unsafe { scratch.set_len(written) };
    written
}

unsafe fn read_body(env: napi_env, scratch: &mut Vec<u8>, value: napi_value) -> Body {
    let mut kind = 0;
    unsafe { napi_typeof(env, value, &mut kind) };
    match kind {
        NAPI_STRING => Body::Scratch(unsafe { string_to_scratch(env, scratch, value) }),
        NAPI_OBJECT => {
            let mut is_ta = false;
            unsafe { napi_is_typedarray(env, value, &mut is_ta) };
            if !is_ta {
                return Body::Empty;
            }
            let (mut t, mut len, mut data, mut ab, mut off) =
                (0, 0usize, ptr::null_mut(), ptr::null_mut(), 0usize);
            unsafe {
                napi_get_typedarray_info(env, value, &mut t, &mut len, &mut data, &mut ab, &mut off)
            };
            // len é em elementos; para Uint8Array/Buffer (o caso normal) é igual a bytes.
            let elem = match t {
                0..=2 => 1, // Int8, Uint8, Uint8Clamped
                3 | 4 => 2,
                5..=7 => 4,
                8..=10 => 8,
                _ => 1,
            };
            Body::Bytes(data as *const u8, len * elem)
        }
        _ => Body::Empty,
    }
}

/// `end(key, seq, status, headers, body)`: serializa a resposta.
/// Se é a próxima da fila, vai direto para `outbuf`; senão espera a vez em `pending`.
pub unsafe fn end(
    this: *mut Server,
    key: f64,
    seq: u32,
    status: u32,
    headers: napi_value,
    body: napi_value,
) -> bool {
    let server = unsafe { &mut *this };
    let env = server.env;
    let Some(conn) = (unsafe { Server::conn_by_key(this, key) }) else {
        return false;
    };
    let conn = unsafe { &mut *conn };
    let Some(pos) = conn.pending.iter().position(|p| p.seq == seq) else {
        return false;
    };
    if conn.pending[pos].done {
        return false;
    }
    let close = conn.pending[pos].close;
    let head_method = conn.pending[pos].head_method;

    let mut slot_bytes = Vec::new();
    let out: &mut Vec<u8> = if pos == 0 {
        &mut conn.outbuf
    } else {
        &mut slot_bytes
    };

    let date = if server.dispatching {
        server.date.peek()
    } else {
        server.date.get()
    };
    write_head(out, status, date, close);
    // headers: índice de um bloco registrado (caminho rápido) ou string formatada.
    let mut kind = 0;
    unsafe { napi_typeof(env, headers, &mut kind) };
    if kind == NAPI_NUMBER {
        let mut id = u32::MAX;
        unsafe { napi_get_value_uint32(env, headers, &mut id) };
        if let Some(block) = server.presets.get(id as usize) {
            out.extend_from_slice(block);
        }
    } else if kind == NAPI_STRING {
        let n = unsafe { string_to_scratch(env, &mut server.scratch, headers) };
        out.extend_from_slice(&server.scratch[..n]);
    }
    let no_body = status < 200 || status == 204 || status == 304;
    let body = if no_body {
        Body::Empty
    } else {
        unsafe { read_body(env, &mut server.scratch, body) }
    };
    let body_len = match body {
        Body::Empty => 0,
        Body::Scratch(n) | Body::Bytes(_, n) => n,
    };
    if !no_body {
        out.extend_from_slice(b"content-length: ");
        write_usize(out, body_len);
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"\r\n");
    if !head_method {
        match body {
            Body::Empty => {}
            Body::Scratch(n) => out.extend_from_slice(&server.scratch[..n]),
            Body::Bytes(p, n) => out.extend_from_slice(unsafe { std::slice::from_raw_parts(p, n) }),
        }
    }

    if pos == 0 {
        conn.pending.pop_front();
        if close {
            conn.close_after_flush = true;
            conn.pending.clear();
        }
        advance(conn);
    } else {
        let p = &mut conn.pending[pos];
        p.bytes = slot_bytes;
        p.done = true;
        p.saved = None;
    }
    let idx = conn.idx;
    if server.dispatching {
        server.touched.push(idx);
    } else {
        unsafe { finish(this, idx) };
    }
    true
}

/// Bytes do request (cabeçalho + corpo) para leitura de headers e body.
unsafe fn request_bytes<'a>(this: *mut Server, key: f64, seq: u32) -> Option<&'a [u8]> {
    let server = unsafe { &mut *this };
    let conn = unsafe { &*Server::conn_by_key(this, key)? };
    if let Some(cur) = server.current
        && cur.idx == conn.idx
        && cur.seq == seq
    {
        return Some(unsafe {
            std::slice::from_raw_parts(conn.inbuf.as_ptr().add(cur.start), cur.len)
        });
    }
    let p = conn.pending.iter().find(|p| p.seq == seq)?;
    p.saved
        .as_deref()
        .map(|s| unsafe { std::slice::from_raw_parts(s.as_ptr(), s.len()) })
}

/// Visita os headers do request: `f(nome, valor)`. Devolve o tamanho do cabeçalho.
pub unsafe fn with_headers(
    this: *mut Server,
    key: f64,
    seq: u32,
    mut f: impl FnMut(&str, &[u8]) -> bool,
) -> Option<&'static [u8]> {
    let bytes: &'static [u8] = unsafe { request_bytes(this, key, seq)? };
    let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let mut req = httparse::Request::new(&mut headers);
    let head_len = match req.parse(bytes) {
        Ok(httparse::Status::Complete(n)) => n,
        _ => return None,
    };
    for h in req.headers.iter() {
        if !f(h.name, h.value) {
            break;
        }
    }
    Some(&bytes[head_len..])
}

pub fn header_matches(name: &str, wanted_lower: &[u8]) -> bool {
    name.len() == wanted_lower.len()
        && name
            .bytes()
            .zip(wanted_lower)
            .all(|(a, &b)| a.to_ascii_lowercase() == b)
}
