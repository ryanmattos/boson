//! Addon N-API do Boson: expõe `createServer(handler)` para o JavaScript.
//!
//! O handler é chamado como `handler(method, url, conn, seq)`. A resposta volta
//! por `server.end(conn, seq, status, headers, body)`, que pode ser chamado na
//! hora (caminho rápido) ou depois (handlers assíncronos).

mod chunked;
mod date;
mod ffi;
mod server;

use ffi::*;
use server::Server;
use std::ffi::{c_char, c_void};
use std::ptr;

macro_rules! cstr {
    ($s:literal) => {
        concat!($s, "\0").as_ptr() as *const c_char
    };
}

unsafe fn args<const N: usize>(
    env: napi_env,
    info: napi_callback_info,
) -> ([napi_value; N], *mut Server) {
    let mut argc = N;
    let mut argv = [ptr::null_mut(); N];
    let mut data = ptr::null_mut();
    unsafe {
        napi_get_cb_info(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            ptr::null_mut(),
            &mut data,
        )
    };
    if argc < N {
        let mut undefined = ptr::null_mut();
        unsafe { napi_get_undefined(env, &mut undefined) };
        for a in argv.iter_mut().skip(argc) {
            *a = undefined;
        }
    }
    (argv, data as *mut Server)
}

unsafe fn f64_arg(env: napi_env, v: napi_value) -> f64 {
    let mut out = f64::NAN;
    unsafe { napi_get_value_double(env, v, &mut out) };
    out
}

unsafe fn u32_arg(env: napi_env, v: napi_value) -> u32 {
    let mut out = 0u32;
    unsafe { napi_get_value_uint32(env, v, &mut out) };
    out
}

unsafe fn undefined(env: napi_env) -> napi_value {
    let mut v = ptr::null_mut();
    unsafe { napi_get_undefined(env, &mut v) };
    v
}

unsafe fn throw(env: napi_env, msg: &str) -> napi_value {
    let c = std::ffi::CString::new(msg).unwrap_or_default();
    unsafe {
        napi_throw_error(env, ptr::null(), c.as_ptr());
        undefined(env)
    }
}

/// Lê uma string JS curta (nome de header, host) para um buffer na pilha.
unsafe fn small_string(env: napi_env, v: napi_value, buf: &mut [u8; 256]) -> Option<&[u8]> {
    let mut len = 0usize;
    let status =
        unsafe { napi_get_value_string_utf8(env, v, buf.as_mut_ptr().cast(), buf.len(), &mut len) };
    (status == NAPI_OK).then(|| &buf[..len])
}

unsafe extern "C" fn js_listen(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([port, host], server) = args::<2>(env, info);
        let port = u32_arg(env, port);
        let mut buf = [0u8; 256];
        let host = match small_string(env, host, &mut buf) {
            Some(h) if !h.is_empty() => String::from_utf8_lossy(h).into_owned(),
            _ => "0.0.0.0".to_string(),
        };
        if port > 65_535 {
            return throw(env, "porta inválida");
        }
        match Server::listen(server, &host, port as u16) {
            Ok(bound) => {
                let mut v = ptr::null_mut();
                napi_create_uint32(env, bound as u32, &mut v);
                v
            }
            Err(e) => throw(env, &format!("listen {host}:{port}: {e}")),
        }
    }
}

unsafe extern "C" fn js_close(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([], server) = args::<0>(env, info);
        (*server).js_depth += 1;
        Server::close(server);
        (*server).js_depth -= 1;
        undefined(env)
    }
}

unsafe extern "C" fn js_end(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([key, seq, status, headers, body], server) = args::<5>(env, info);
        let ok = server::end(
            server,
            f64_arg(env, key),
            u32_arg(env, seq),
            u32_arg(env, status),
            headers,
            body,
        );
        let mut v = ptr::null_mut();
        napi_get_boolean(env, ok, &mut v);
        v
    }
}

unsafe extern "C" fn js_header(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([key, seq, name], server) = args::<3>(env, info);
        let mut buf = [0u8; 256];
        let Some(name) = small_string(env, name, &mut buf) else {
            return undefined(env);
        };
        let wanted: Vec<u8> = name.iter().map(u8::to_ascii_lowercase).collect();
        let mut found: Option<&[u8]> = None;
        server::with_headers(server, f64_arg(env, key), u32_arg(env, seq), |n, v| {
            if server::header_matches(n, &wanted) {
                found = Some(std::slice::from_raw_parts(v.as_ptr(), v.len()));
                false
            } else {
                true
            }
        });
        match found {
            Some(v) => {
                let mut out = ptr::null_mut();
                napi_create_string_latin1(env, v.as_ptr().cast(), v.len(), &mut out);
                out
            }
            None => undefined(env),
        }
    }
}

unsafe extern "C" fn js_headers(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([key, seq], server) = args::<2>(env, info);
        let mut arr = ptr::null_mut();
        napi_create_array_with_length(env, 0, &mut arr);
        let mut i = 0u32;
        server::with_headers(server, f64_arg(env, key), u32_arg(env, seq), |n, v| {
            let lower: Vec<u8> = n.bytes().map(|b| b.to_ascii_lowercase()).collect();
            let (mut k, mut val) = (ptr::null_mut(), ptr::null_mut());
            napi_create_string_latin1(env, lower.as_ptr().cast(), lower.len(), &mut k);
            napi_create_string_latin1(env, v.as_ptr().cast(), v.len(), &mut val);
            napi_set_element(env, arr, i, k);
            napi_set_element(env, arr, i + 1, val);
            i += 2;
            true
        });
        arr
    }
}

unsafe extern "C" fn js_body(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([key, seq], server) = args::<2>(env, info);
        match server::with_headers(server, f64_arg(env, key), u32_arg(env, seq), |_, _| false) {
            Some(body) => {
                let mut out = ptr::null_mut();
                let mut data = ptr::null_mut();
                napi_create_buffer_copy(env, body.len(), body.as_ptr().cast(), &mut data, &mut out);
                out
            }
            None => undefined(env),
        }
    }
}

unsafe extern "C" fn js_write_head(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([key, seq, status, headers], server) = args::<4>(env, info);
        (*server).js_depth += 1;
        let ok = server::write_head_stream(
            server,
            f64_arg(env, key),
            u32_arg(env, seq),
            u32_arg(env, status),
            headers,
        );
        (*server).js_depth -= 1;
        let mut v = ptr::null_mut();
        napi_get_boolean(env, ok, &mut v);
        v
    }
}

unsafe extern "C" fn js_write(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([key, seq, chunk], server) = args::<3>(env, info);
        (*server).js_depth += 1;
        let r = server::write_chunk(server, f64_arg(env, key), u32_arg(env, seq), chunk);
        (*server).js_depth -= 1;
        let mut v = ptr::null_mut();
        napi_create_double(env, r as f64, &mut v);
        v
    }
}

unsafe extern "C" fn js_abort(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([key], server) = args::<1>(env, info);
        (*server).js_depth += 1;
        let ok = server::abort(server, f64_arg(env, key));
        (*server).js_depth -= 1;
        let mut v = ptr::null_mut();
        napi_get_boolean(env, ok, &mut v);
        v
    }
}

unsafe extern "C" fn js_set_event_handler(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([f], server) = args::<1>(env, info);
        let mut kind = 0;
        napi_typeof(env, f, &mut kind);
        if kind != NAPI_FUNCTION {
            return throw(env, "setEventHandler espera uma função");
        }
        (*server).set_event_handler(f);
        undefined(env)
    }
}

unsafe extern "C" fn js_set_timeouts(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([keep_alive, request, write], server) = args::<3>(env, info);
        let ms = |v| {
            let n = f64_arg(env, v);
            if n.is_finite() && n >= 0.0 {
                Some(n as u64)
            } else {
                None
            }
        };
        if let Some(n) = ms(keep_alive) {
            (*server).keep_alive_ms = n;
        }
        if let Some(n) = ms(request) {
            (*server).request_ms = n;
        }
        if let Some(n) = ms(write) {
            (*server).write_ms = n;
        }
        undefined(env)
    }
}

unsafe extern "C" fn js_register_headers(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([block], server) = args::<1>(env, info);
        let mut len = 0usize;
        if napi_get_value_string_utf8(env, block, ptr::null_mut(), 0, &mut len) != NAPI_OK {
            return throw(env, "registerHeaders espera uma string");
        }
        let mut buf = vec![0u8; len + 1];
        napi_get_value_string_utf8(env, block, buf.as_mut_ptr().cast(), len + 1, &mut len);
        buf.truncate(len);
        let id = (*server).register_headers(&buf);
        let mut v = ptr::null_mut();
        napi_create_uint32(env, id, &mut v);
        v
    }
}

unsafe extern "C" fn js_set_max_body(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([n], server) = args::<1>(env, info);
        (*server).max_body = f64_arg(env, n).max(0.0) as usize;
        undefined(env)
    }
}

unsafe fn method(
    env: napi_env,
    obj: napi_value,
    name: *const c_char,
    cb: napi_callback,
    data: *mut c_void,
) {
    unsafe {
        let mut f = ptr::null_mut();
        napi_create_function(env, name, usize::MAX, cb, data, &mut f);
        napi_set_named_property(env, obj, name, f);
    }
}

unsafe extern "C" fn js_create_server(env: napi_env, info: napi_callback_info) -> napi_value {
    unsafe {
        let ([handler], _) = args::<1>(env, info);
        let mut kind = 0;
        napi_typeof(env, handler, &mut kind);
        if kind != NAPI_FUNCTION {
            return throw(env, "createServer espera uma função");
        }
        // O servidor vive enquanto o processo viver: as funções abaixo guardam o ponteiro.
        let server = Box::into_raw(Server::new(env, handler)) as *mut c_void;
        let mut obj = ptr::null_mut();
        napi_create_object(env, &mut obj);
        method(env, obj, cstr!("listen"), Some(js_listen), server);
        method(env, obj, cstr!("close"), Some(js_close), server);
        method(env, obj, cstr!("end"), Some(js_end), server);
        method(env, obj, cstr!("header"), Some(js_header), server);
        method(env, obj, cstr!("headers"), Some(js_headers), server);
        method(env, obj, cstr!("body"), Some(js_body), server);
        method(env, obj, cstr!("setMaxBody"), Some(js_set_max_body), server);
        method(
            env,
            obj,
            cstr!("registerHeaders"),
            Some(js_register_headers),
            server,
        );
        method(env, obj, cstr!("writeHead"), Some(js_write_head), server);
        method(env, obj, cstr!("write"), Some(js_write), server);
        method(env, obj, cstr!("abort"), Some(js_abort), server);
        method(
            env,
            obj,
            cstr!("setEventHandler"),
            Some(js_set_event_handler),
            server,
        );
        method(
            env,
            obj,
            cstr!("setTimeouts"),
            Some(js_set_timeouts),
            server,
        );
        obj
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
    unsafe {
        method(
            env,
            exports,
            cstr!("createServer"),
            Some(js_create_server),
            ptr::null_mut(),
        );
    }
    exports
}
