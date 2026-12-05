//! Header `Date` (IMF-fixdate), recalculado no máximo uma vez por segundo.

use std::time::{SystemTime, UNIX_EPOCH};

pub struct DateCache {
    secs: u64,
    buf: [u8; 29],
}

const DAYS: [&[u8; 3]; 7] = [b"Thu", b"Fri", b"Sat", b"Sun", b"Mon", b"Tue", b"Wed"];
const MONTHS: [&[u8; 3]; 12] = [
    b"Jan", b"Feb", b"Mar", b"Apr", b"May", b"Jun", b"Jul", b"Aug", b"Sep", b"Oct", b"Nov", b"Dec",
];

impl DateCache {
    pub fn new() -> Self {
        let mut c = DateCache {
            secs: u64::MAX,
            buf: [0; 29],
        };
        c.get();
        c
    }

    /// Último valor calculado, sem consultar o relógio.
    pub fn peek(&self) -> &[u8; 29] {
        &self.buf
    }

    /// Ex.: `Fri, 04 Dec 2026 22:31:07 GMT`
    pub fn get(&mut self) -> &[u8; 29] {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if now != self.secs {
            self.secs = now;
            self.format(now);
        }
        &self.buf
    }

    fn format(&mut self, t: u64) {
        let days = t / 86_400;
        let rem = t % 86_400;
        let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
        let (y, mo, d) = civil_from_days(days as i64);
        let b = &mut self.buf;
        b[0..3].copy_from_slice(DAYS[(days % 7) as usize]);
        b[3] = b',';
        b[4] = b' ';
        two(&mut b[5..7], d as u64);
        b[7] = b' ';
        b[8..11].copy_from_slice(MONTHS[(mo - 1) as usize]);
        b[11] = b' ';
        let y = y as u64;
        b[12] = b'0' + (y / 1000 % 10) as u8;
        b[13] = b'0' + (y / 100 % 10) as u8;
        two(&mut b[14..16], y % 100);
        b[16] = b' ';
        two(&mut b[17..19], h);
        b[19] = b':';
        two(&mut b[20..22], m);
        b[22] = b':';
        two(&mut b[23..25], s);
        b[25..29].copy_from_slice(b" GMT");
    }
}

fn two(out: &mut [u8], v: u64) {
    out[0] = b'0' + (v / 10 % 10) as u8;
    out[1] = b'0' + (v % 10) as u8;
}

/// Algoritmo de Howard Hinnant: dias desde 1970-01-01 -> (ano, mês, dia).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formata_data() {
        let mut c = DateCache {
            secs: 0,
            buf: [0; 29],
        };
        c.format(1_796_423_467); // 2026-12-04T22:31:07Z
        assert_eq!(&c.buf, b"Fri, 04 Dec 2026 22:31:07 GMT");
        c.format(0);
        assert_eq!(&c.buf, b"Thu, 01 Jan 1970 00:00:00 GMT");
    }
}
