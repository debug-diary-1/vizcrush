//! Minimal CSV input: comma-separated numeric columns, converted to the raw
//! little-endian columns the builder reads.

use std::io::{BufRead, Write};

use crate::dtype::Dtype;
use crate::error::{invalid, Result};

/// Which columns to take from the CSV.
#[derive(Clone, Debug)]
pub struct CsvOptions {
    /// Zero-based column holding `x`; `None` for uniform mode.
    pub x_col: Option<usize>,
    /// Zero-based column holding `y`.
    pub y_col: usize,
    /// Skip the first line.
    pub has_header: bool,
    /// Type to store `y` as.
    pub dtype: Dtype,
}

fn field<'a>(fields: &[&'a str], col: usize, line: u64) -> Result<&'a str> {
    match fields.get(col) {
        Some(text) => Ok(text.trim()),
        None => invalid(format!(
            "line {line}: no column {col} (the line has {} columns)",
            fields.len()
        )),
    }
}

fn number(text: &str, what: &str, line: u64) -> Result<f64> {
    match text.parse::<f64>() {
        Ok(v) if v.is_finite() => Ok(v),
        Ok(_) => invalid(format!("line {line}: {what} value {text:?} is not finite")),
        Err(_) => invalid(format!(
            "line {line}: {what} value {text:?} is not a number"
        )),
    }
}

/// Convert CSV text to raw columns. Returns the number of rows written.
///
/// `x` must be finite and must not decrease; `y` must be finite and must fit
/// the chosen type exactly (integers) or stay finite (`f32`).
pub fn csv_to_columns<R: BufRead, WX: Write, WY: Write>(
    input: R,
    options: &CsvOptions,
    x_out: &mut WX,
    y_out: &mut WY,
) -> Result<u64> {
    let mut rows = 0u64;
    let mut previous_x = f64::NEG_INFINITY;
    let mut ybuf: Vec<u8> = Vec::new();
    for (index, line) in input.lines().enumerate() {
        let line_no = index as u64 + 1;
        let line = line?;
        if index == 0 && options.has_header {
            continue;
        }
        let text = line.trim();
        if text.is_empty() {
            continue;
        }
        let fields: Vec<&str> = text.split(',').collect();
        if let Some(col) = options.x_col {
            let x = number(field(&fields, col, line_no)?, "x", line_no)?;
            if x < previous_x {
                return invalid(format!(
                    "line {line_no}: x value {x} is smaller than the one before it ({previous_x}); x must not decrease"
                ));
            }
            previous_x = x;
            x_out.write_all(&x.to_le_bytes())?;
        }
        let y_text = field(&fields, options.y_col, line_no)?;
        let y = number(y_text, "y", line_no)?;
        let fits = match options.dtype {
            Dtype::I16 => y.fract() == 0.0 && y >= f64::from(i16::MIN) && y <= f64::from(i16::MAX),
            Dtype::I32 => y.fract() == 0.0 && y >= f64::from(i32::MIN) && y <= f64::from(i32::MAX),
            Dtype::F32 => (y as f32).is_finite(),
            Dtype::F64 => true,
        };
        if !fits {
            return invalid(format!(
                "line {line_no}: y value {y_text:?} does not fit dtype {}",
                options.dtype
            ));
        }
        ybuf.clear();
        options.dtype.encode(y, &mut ybuf);
        y_out.write_all(&ybuf)?;
        rows += 1;
    }
    x_out.flush()?;
    y_out.flush()?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(text: &str, options: &CsvOptions) -> Result<(u64, Vec<u8>, Vec<u8>)> {
        let mut x = Vec::new();
        let mut y = Vec::new();
        let rows = csv_to_columns(text.as_bytes(), options, &mut x, &mut y)?;
        Ok((rows, x, y))
    }

    #[test]
    fn reads_columns_and_skips_header_and_blank_lines() {
        let options = CsvOptions {
            x_col: Some(0),
            y_col: 2,
            has_header: true,
            dtype: Dtype::I16,
        };
        let (rows, x, y) = run("t,ignored,v\r\n1.5, a ,7\n\n2.5,b,-8\n", &options).unwrap();
        assert_eq!(rows, 2);
        assert_eq!(x, [1.5f64.to_le_bytes(), 2.5f64.to_le_bytes()].concat());
        assert_eq!(y, [7i16.to_le_bytes(), (-8i16).to_le_bytes()].concat());
    }

    #[test]
    fn rejects_bad_rows_with_the_line_number() {
        let explicit = CsvOptions {
            x_col: Some(0),
            y_col: 1,
            has_header: false,
            dtype: Dtype::F64,
        };
        for (text, needle) in [
            ("1,2\n0.5,3\n", "line 2: x value 0.5 is smaller"),
            ("1,2\nnan,3\n", "line 2: x value \"nan\" is not finite"),
            ("1,2\n2,inf\n", "line 2: y value \"inf\" is not finite"),
            ("1,2\n2\n", "line 2: no column 1"),
            ("1,abc\n", "line 1: y value \"abc\" is not a number"),
        ] {
            let message = run(text, &explicit).unwrap_err().to_string();
            assert!(message.contains(needle), "{message}");
        }
        let ints = CsvOptions {
            x_col: None,
            y_col: 0,
            has_header: false,
            dtype: Dtype::I16,
        };
        assert!(run("1.5\n", &ints)
            .unwrap_err()
            .to_string()
            .contains("does not fit dtype i16"));
        assert!(run("40000\n", &ints)
            .unwrap_err()
            .to_string()
            .contains("does not fit dtype i16"));
    }
}
