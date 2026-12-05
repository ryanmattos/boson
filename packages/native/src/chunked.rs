//! Decodificação de corpo `Transfer-Encoding: chunked` (RFC 9112, seção 7.1).
//!
//! Primeiro `scan` confere, sem modificar nada, se o corpo chegou inteiro. Só
//! então `compact` junta os pedaços no próprio buffer (o corpo decodificado é
//! sempre menor que o codificado), sem alocar.

const MAX_LINE: usize = 4096;

#[derive(Debug, PartialEq, Eq)]
pub enum Scan {
    Incomplete,
    Invalid,
    TooLarge,
    Complete { encoded: usize, decoded: usize },
}

fn find_crlf(buf: &[u8], from: usize) -> Option<usize> {
    buf.get(from..)?
        .windows(2)
        .position(|w| w == b"\r\n")
        .map(|p| from + p)
}

/// Lê a linha de tamanho (`1a;ext=x`) a partir de `pos`. Devolve (tamanho, início dos dados).
fn size_line(buf: &[u8], pos: usize) -> Result<Option<(usize, usize)>, ()> {
    let Some(crlf) = find_crlf(buf, pos) else {
        return if buf.len() - pos > MAX_LINE {
            Err(())
        } else {
            Ok(None)
        };
    };
    let line = &buf[pos..crlf];
    let hex = match line.iter().position(|&c| c == b';') {
        Some(i) => &line[..i],
        None => line,
    };
    let hex = hex.trim_ascii();
    if hex.is_empty() || hex.len() > 15 {
        return Err(());
    }
    let mut size = 0usize;
    for &c in hex {
        let d = (c as char).to_digit(16).ok_or(())? as usize;
        size = size * 16 + d;
    }
    Ok(Some((size, crlf + 2)))
}

pub fn scan(buf: &[u8], max: usize) -> Scan {
    let mut pos = 0;
    let mut decoded = 0usize;
    loop {
        let (size, data) = match size_line(buf, pos) {
            Err(()) => return Scan::Invalid,
            Ok(None) => return Scan::Incomplete,
            Ok(Some(x)) => x,
        };
        if size == 0 {
            // Trailers: linhas até uma linha vazia.
            let mut p = data;
            loop {
                let Some(crlf) = find_crlf(buf, p) else {
                    return if buf.len() - p > MAX_LINE {
                        Scan::Invalid
                    } else {
                        Scan::Incomplete
                    };
                };
                if crlf == p {
                    return Scan::Complete {
                        encoded: crlf + 2,
                        decoded,
                    };
                }
                p = crlf + 2;
            }
        }
        decoded += size;
        if decoded > max {
            return Scan::TooLarge;
        }
        if buf.len() < data + size + 2 {
            return Scan::Incomplete;
        }
        if &buf[data + size..data + size + 2] != b"\r\n" {
            return Scan::Invalid;
        }
        pos = data + size + 2;
    }
}

/// Junta os dados dos chunks no início de `buf`. Só chame depois de `scan` dar `Complete`.
pub fn compact(buf: &mut [u8]) -> usize {
    let mut pos = 0;
    let mut out = 0;
    while let Ok(Some((size, data))) = size_line(buf, pos) {
        if size == 0 {
            break;
        }
        buf.copy_within(data..data + size, out);
        out += size;
        pos = data + size + 2;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodifica() {
        let mut b = b"5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\nx-trailer: 1\r\n\r\nGET".to_vec();
        let Scan::Complete { encoded, decoded } = scan(&b, 1024) else {
            panic!()
        };
        assert_eq!(decoded, 11);
        assert_eq!(&b[encoded..], b"GET");
        let n = compact(&mut b);
        assert_eq!(&b[..n], b"hello world");
    }

    #[test]
    fn incompleto_invalido_grande() {
        assert_eq!(scan(b"5\r\nhel", 1024), Scan::Incomplete);
        assert_eq!(scan(b"5\r\nhello\r\n0\r\n", 1024), Scan::Incomplete);
        assert_eq!(scan(b"zz\r\n", 1024), Scan::Invalid);
        assert_eq!(scan(b"5\r\nhelloXX0\r\n\r\n", 1024), Scan::Invalid);
        assert_eq!(scan(b"ffff\r\n", 10), Scan::TooLarge);
    }
}
