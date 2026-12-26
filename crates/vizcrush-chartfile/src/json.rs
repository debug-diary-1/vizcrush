//! Canonical JSON: a writer that matches ECMAScript `JSON.stringify` byte for
//! byte, and a small strict parser that keeps object keys in file order.

/// `Number.prototype.toString` for a double, as `JSON.stringify` writes it.
///
/// Non-finite values become `null`, `-0` becomes `0`.
pub fn number_to_string(v: f64) -> String {
    let mut out = String::new();
    write_number(&mut out, v);
    out
}

/// Append `v` in `Number.prototype.toString` form.
pub fn write_number(out: &mut String, v: f64) {
    if !v.is_finite() {
        out.push_str("null");
        return;
    }
    if v == 0.0 {
        out.push('0');
        return;
    }
    let (digits, exponent) = shortest_digits(v.abs());
    let k = digits.len() as i32;
    // The value is 0.digits * 10^n.
    let n = exponent + 1;
    if v < 0.0 {
        out.push('-');
    }
    if k <= n && n <= 21 {
        out.push_str(&digits);
        for _ in 0..(n - k) {
            out.push('0');
        }
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(&digits);
    } else {
        let e = n - 1;
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('e');
        out.push(if e < 0 { '-' } else { '+' });
        out.push_str(&e.unsigned_abs().to_string());
    }
}

/// Decimal digits and exponent (`d.ddd * 10^exponent`) of a positive finite
/// double, chosen as ECMAScript's `Number::toString` chooses them: as few
/// digits as round-trip; of those the closest to the value; of two equally
/// close, the even one.
fn shortest_digits(v: f64) -> (String, i32) {
    // `{:e}` gives the shortest digits that round-trip, closest to the value,
    // as `d[.ddd]e[-]x`. It differs from ECMAScript only on exact ties, where
    // it rounds half up instead of half to even.
    let sci = format!("{v:e}");
    let (mantissa, exponent) = sci.split_once('e').unwrap_or((sci.as_str(), "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len();
    // A tie needs the exact expansion to be k digits, a 5, and nothing else.
    // Look at three more digits first, then at all of them (a double has at
    // most 767 significant digits).
    let probe = exact_digits(v, k + 2);
    if !probe.ends_with("500") {
        return (digits, exponent);
    }
    let exact = exact_digits(v, 800);
    let tie =
        exact.as_bytes().get(k) == Some(&b'5') && exact.bytes().skip(k + 1).all(|b| b == b'0');
    if !tie {
        return (digits, exponent);
    }
    // The two candidates are the exact digits cut after k (`down`) and that
    // plus one in the last place; `{:e}` picked one of them. Take the even one
    // if it reads back as `v`. Neither changes the exponent: a carry out of the
    // last digit would mean a shorter candidate exists.
    let down = &exact[..k];
    let down_even = (down.as_bytes()[k - 1] - b'0').is_multiple_of(2);
    let even = if down_even {
        down.to_string()
    } else if digits != down {
        digits.clone()
    } else {
        let mut up = down.as_bytes().to_vec();
        up[k - 1] += 1;
        match String::from_utf8(up) {
            Ok(up) if up.as_bytes()[k - 1] <= b'9' => up,
            _ => return (digits, exponent),
        }
    };
    if even != digits {
        let text = format!("{}e{}", even, exponent - (k as i32 - 1));
        if text.parse::<f64>().map(f64::to_bits) == Ok(v.to_bits()) {
            return (even, exponent);
        }
    }
    (digits, exponent)
}

/// The first `precision + 1` significant digits of `v`, correctly rounded.
fn exact_digits(v: f64, precision: usize) -> String {
    let sci = format!("{v:.precision$e}");
    let mantissa = sci.split_once('e').map(|(m, _)| m).unwrap_or(sci.as_str());
    mantissa.chars().filter(|c| *c != '.').collect()
}

/// Append an unsigned integer (always below 2^53 in this format).
pub fn write_u64(out: &mut String, v: u64) {
    out.push_str(&v.to_string());
}

/// Append `s` quoted the way `JSON.stringify` quotes a string.
pub fn write_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str("\\u00");
                let code = c as u32;
                out.push(char::from_digit(code >> 4, 16).unwrap_or('0'));
                out.push(char::from_digit(code & 0xf, 16).unwrap_or('0'));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// A parsed JSON value. Objects keep their keys in file order.
#[derive(Clone, Debug, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    /// Member lookup; the last duplicate wins, as in `JSON.parse`.
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(members) => members.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Json::Num(v) => Some(*v),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
}

const MAX_DEPTH: usize = 64;

/// Parse one JSON document. Errors carry a byte position.
pub fn parse(text: &str) -> Result<Json, String> {
    let mut p = Parser {
        bytes: text.as_bytes(),
        text,
        pos: 0,
    };
    p.skip_ws();
    let value = p.value(0)?;
    p.skip_ws();
    if p.pos != p.bytes.len() {
        return Err(p.fail("unexpected data after the JSON value"));
    }
    Ok(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    text: &'a str,
    pos: usize,
}

impl Parser<'_> {
    fn fail(&self, what: &str) -> String {
        format!("{what} at byte {}", self.pos)
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while let Some(b' ' | b'\t' | b'\n' | b'\r') = self.peek() {
            self.pos += 1;
        }
    }

    fn literal(&mut self, word: &str, value: Json) -> Result<Json, String> {
        if self.bytes[self.pos..].starts_with(word.as_bytes()) {
            self.pos += word.len();
            Ok(value)
        } else {
            Err(self.fail("invalid literal"))
        }
    }

    fn value(&mut self, depth: usize) -> Result<Json, String> {
        if depth > MAX_DEPTH {
            return Err(self.fail("JSON nested too deeply"));
        }
        match self.peek() {
            None => Err(self.fail("unexpected end of JSON")),
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => Ok(Json::Str(self.string()?)),
            Some(b't') => self.literal("true", Json::Bool(true)),
            Some(b'f') => self.literal("false", Json::Bool(false)),
            Some(b'n') => self.literal("null", Json::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            Some(_) => Err(self.fail("unexpected character")),
        }
    }

    fn object(&mut self, depth: usize) -> Result<Json, String> {
        self.pos += 1;
        let mut members = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(Json::Obj(members));
        }
        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(self.fail("expected a string key"));
            }
            let key = self.string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err(self.fail("expected ':'"));
            }
            self.pos += 1;
            self.skip_ws();
            let value = self.value(depth + 1)?;
            members.push((key, value));
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(Json::Obj(members));
                }
                _ => return Err(self.fail("expected ',' or '}'")),
            }
        }
    }

    fn array(&mut self, depth: usize) -> Result<Json, String> {
        self.pos += 1;
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(Json::Arr(items));
        }
        loop {
            self.skip_ws();
            items.push(self.value(depth + 1)?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    return Ok(Json::Arr(items));
                }
                _ => return Err(self.fail("expected ',' or ']'")),
            }
        }
    }

    fn hex4(&mut self) -> Result<u32, String> {
        let slice = self
            .bytes
            .get(self.pos..self.pos + 4)
            .ok_or_else(|| self.fail("truncated \\u escape"))?;
        let mut code = 0u32;
        for b in slice {
            let digit = (*b as char)
                .to_digit(16)
                .ok_or_else(|| self.fail("invalid \\u escape"))?;
            code = code * 16 + digit;
        }
        self.pos += 4;
        Ok(code)
    }

    fn string(&mut self) -> Result<String, String> {
        self.pos += 1;
        let mut out = String::new();
        loop {
            let start = self.pos;
            while let Some(b) = self.peek() {
                if b == b'"' || b == b'\\' || b < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            // The scan stops only at ASCII bytes, so both ends are char boundaries.
            out.push_str(&self.text[start..self.pos]);
            match self.peek() {
                None => return Err(self.fail("unterminated string")),
                Some(b'"') => {
                    self.pos += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.pos += 1;
                    let escape = self
                        .peek()
                        .ok_or_else(|| self.fail("unterminated string"))?;
                    self.pos += 1;
                    match escape {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let hi = self.hex4()?;
                            let code = if (0xD800..0xDC00).contains(&hi) {
                                // A high surrogate needs its low half.
                                if self.bytes[self.pos..].starts_with(b"\\u") {
                                    self.pos += 2;
                                    let lo = self.hex4()?;
                                    if (0xDC00..0xE000).contains(&lo) {
                                        0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00)
                                    } else {
                                        return Err(self.fail("unpaired surrogate"));
                                    }
                                } else {
                                    return Err(self.fail("unpaired surrogate"));
                                }
                            } else {
                                hi
                            };
                            let c = char::from_u32(code)
                                .ok_or_else(|| self.fail("unpaired surrogate"))?;
                            out.push(c);
                        }
                        _ => return Err(self.fail("invalid escape")),
                    }
                }
                Some(_) => return Err(self.fail("control character in string")),
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.pos;
        while let Some(b'0'..=b'9') = self.peek() {
            self.pos += 1;
        }
        self.pos - start
    }

    fn number(&mut self) -> Result<Json, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.digits();
            }
            _ => return Err(self.fail("invalid number")),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if self.digits() == 0 {
                return Err(self.fail("invalid number"));
            }
        }
        if let Some(b'e' | b'E') = self.peek() {
            self.pos += 1;
            if let Some(b'+' | b'-') = self.peek() {
                self.pos += 1;
            }
            if self.digits() == 0 {
                return Err(self.fail("invalid number"));
            }
        }
        // Rust's float parser is correctly rounded, so a written double reads back bit for bit.
        self.text[start..self.pos]
            .parse::<f64>()
            .map(Json::Num)
            .map_err(|_| self.fail("invalid number"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn num(v: f64) -> String {
        number_to_string(v)
    }

    // The long literals are exact binary values, written out in full on purpose.
    #[allow(clippy::excessive_precision)]
    #[test]
    fn numbers_match_ecmascript_to_string() {
        // Expected strings are what `String(x)` prints in V8.
        assert_eq!(num(0.0), "0");
        assert_eq!(num(-0.0), "0");
        assert_eq!(num(1.0), "1");
        assert_eq!(num(-1.0), "-1");
        assert_eq!(num(0.1), "0.1");
        assert_eq!(num(-0.1), "-0.1");
        assert_eq!(num(0.01), "0.01");
        assert_eq!(num(1.5), "1.5");
        assert_eq!(num(123.456), "123.456");
        assert_eq!(num(1e21), "1e+21");
        assert_eq!(num(1e20), "100000000000000000000");
        assert_eq!(num(123456789012345680000.0), "123456789012345680000");
        assert_eq!(num(999999999999999900000.0), "999999999999999900000");
        assert_eq!(num(1.2345e21), "1.2345e+21");
        assert_eq!(num(1e-7), "1e-7");
        assert_eq!(num(1.5e-7), "1.5e-7");
        assert_eq!(num(1e-6), "0.000001");
        assert_eq!(num(0.00000123), "0.00000123");
        assert_eq!(num(-1e-7), "-1e-7");
        assert_eq!(num(5e-324), "5e-324");
        assert_eq!(num(f64::MAX), "1.7976931348623157e+308");
        assert_eq!(num(f64::MIN), "-1.7976931348623157e+308");
        assert_eq!(num(f64::MIN_POSITIVE), "2.2250738585072014e-308");
        assert_eq!(num(9007199254740992.0), "9007199254740992");
        assert_eq!(num(9007199254740991.0), "9007199254740991");
        assert_eq!(num(-9007199254740991.0), "-9007199254740991");
        assert_eq!(num(4294967296.0), "4294967296");
        assert_eq!(num(1.7e12), "1700000000000");
        assert_eq!(num(0.1 + 0.2), "0.30000000000000004");
        assert_eq!(num(1.0 / 3.0), "0.3333333333333333");
        assert_eq!(num(100.0), "100");
        assert_eq!(num(1e300), "1e+300");
        assert_eq!(num(1.234e-10), "1.234e-10");
        assert_eq!(num(f64::from(0.1f32)), "0.10000000149011612");
        assert_eq!(num(f64::from(f32::MAX)), "3.4028234663852886e+38");
        assert_eq!(num(f64::NAN), "null");
        assert_eq!(num(f64::INFINITY), "null");
        assert_eq!(num(f64::NEG_INFINITY), "null");
        assert_eq!(num(4.35), "4.35");
        assert_eq!(num(0.000001234), "0.000001234");
        assert_eq!(num(1234567890.125), "1234567890.125");
        assert_eq!(num(2.5e-5), "0.000025");
        assert_eq!(num(-32768.0), "-32768");
        // Exact ties between two shortest candidates go to the even digit
        // (the value is 118236.790283203125): V8 prints ...312, `{:e}` ...313.
        assert_eq!(num(118236.790283203125), "118236.79028320312");
        assert_eq!(num(-118236.790283203125), "-118236.79028320312");
        assert_eq!(num(1700000000.01953125), "1700000000.0195312");
        assert_eq!(num(95.345367431640625), "95.34536743164062");
        assert_eq!(num(14197.8404541015625), "14197.840454101562");
        assert_eq!(num(195785.109130859375), "195785.10913085938");
        assert_eq!(num(5e-324 * 3.0), "1.5e-323");
        assert_eq!(num(5e-324 * 5.0), "2.5e-323");
        assert_eq!(num(2147483647.0), "2147483647");
    }

    #[test]
    fn written_numbers_parse_back_bit_for_bit() {
        let mut state = 0x1234_5678_9abc_def0u64;
        for _ in 0..20_000 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let v = f64::from_bits(state);
            if !v.is_finite() {
                continue;
            }
            let text = num(v);
            match parse(&text) {
                Ok(Json::Num(back)) => {
                    let expect = if v == 0.0 { 0.0 } else { v };
                    assert_eq!(back.to_bits(), expect.to_bits(), "{text}");
                }
                other => panic!("{text} parsed as {other:?}"),
            }
        }
    }

    /// Differential test against a JavaScript engine. Run with
    /// `VZC_NUMBER_DUMP=/path/file cargo test -- --ignored number_dump`, then
    /// check every line `bits text` with `String(value) === text` in Node.
    #[test]
    #[ignore]
    fn number_dump() {
        let path = match std::env::var("VZC_NUMBER_DUMP") {
            Ok(path) => path,
            Err(_) => return,
        };
        let mut out = String::new();
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for i in 0..600_000u32 {
            let r = next();
            let v = match i % 4 {
                0 => f64::from_bits(r),
                // Dyadic rationals: short exact expansions, where ties live.
                1 => (r >> 11) as f64 / 2f64.powi((next() % 90) as i32),
                2 => ((r >> 40) as f64 + 0.5) * 2f64.powi((next() % 120) as i32 - 60),
                _ => (r % 2_000_000_000) as f64 / 1e4 * 10f64.powi((next() % 40) as i32 - 20),
            };
            if v.is_finite() {
                out.push_str(&format!("{:016x} {}\n", v.to_bits(), num(v)));
            }
        }
        std::fs::write(path, out).unwrap();
    }

    #[test]
    fn strings_match_json_stringify() {
        let mut out = String::new();
        write_string(
            &mut out,
            "a\"b\\c\n\r\t\u{8}\u{c}\u{1}\u{1f}\u{7f}é\u{2028}😀/",
        );
        assert_eq!(
            out,
            "\"a\\\"b\\\\c\\n\\r\\t\\b\\f\\u0001\\u001f\u{7f}é\u{2028}😀/\""
        );
    }

    #[test]
    fn parser_round_trips_strings_and_structure() {
        let v = parse(
            r#" {"a":[1,2.5,-3e2,true,false,null],"b":{"c":"x\ud83d\ude00\u00e9\n"},"a":7} "#,
        )
        .unwrap();
        assert_eq!(v.get("a"), Some(&Json::Num(7.0)));
        assert_eq!(
            v.get("b").and_then(|b| b.get("c")).and_then(Json::as_str),
            Some("x😀é\n")
        );
    }

    #[test]
    fn parser_rejects_bad_documents() {
        for bad in [
            "",
            "{",
            "[1,]",
            "{\"a\":}",
            "01",
            "1.",
            "1e",
            "-",
            "\"abc",
            "\"\\x\"",
            "\"\\ud800\"",
            "nul",
            "{\"a\":1}x",
            "{a:1}",
            "\"\u{1}\"",
            "+1",
            ".5",
            "NaN",
        ] {
            assert!(parse(bad).is_err(), "{bad:?} should not parse");
        }
        let deep = "[".repeat(100_000);
        assert!(parse(&deep).is_err());
    }
}
