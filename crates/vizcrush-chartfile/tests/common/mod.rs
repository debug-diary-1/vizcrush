//! Helpers shared by the integration tests.
#![allow(dead_code)]

use std::io::Cursor;

use vizcrush_chartfile::fixture::Mulberry32;
use vizcrush_chartfile::{build_explicit, build_uniform, BuildOptions, Dtype, Reader};

/// Seeded test data: a wandering signal with spikes, representable in every dtype.
pub fn series(n: usize, seed: u32, dtype: Dtype) -> Vec<f64> {
    let mut rng = Mulberry32(seed);
    let mut walk = 0.0f64;
    (0..n)
        .map(|i| {
            walk += rng.next_f64() - 0.5;
            let spike = if rng.next_u32().is_multiple_of(97) {
                500.0 * (rng.next_f64() - 0.5)
            } else {
                0.0
            };
            let v = 40.0 * (i as f64 / 37.0).sin() + 25.0 * walk + spike;
            match dtype {
                // Adding 0.0 turns the -0.0 that rounding can give into the +0.0 an integer decodes to.
                Dtype::I16 | Dtype::I32 => v.round().clamp(-30000.0, 30000.0) + 0.0,
                Dtype::F32 => f64::from(v as f32),
                Dtype::F64 => v,
            }
        })
        .collect()
}

pub fn encode(values: &[f64], dtype: Dtype) -> Vec<u8> {
    let mut out = Vec::new();
    for v in values {
        dtype.encode(*v, &mut out);
    }
    out
}

pub fn f64_bytes(values: &[f64]) -> Vec<u8> {
    encode(values, Dtype::F64)
}

pub fn uniform_file(
    ys: &[f64],
    dtype: Dtype,
    start: f64,
    step: f64,
    options: &BuildOptions,
) -> Vec<u8> {
    let mut out = Vec::new();
    build_uniform(
        &mut Cursor::new(encode(ys, dtype)),
        dtype,
        start,
        step,
        options,
        &mut out,
    )
    .expect("uniform build");
    out
}

pub fn explicit_file(xs: &[f64], ys: &[f64], dtype: Dtype, options: &BuildOptions) -> Vec<u8> {
    let mut out = Vec::new();
    build_explicit(
        &mut Cursor::new(f64_bytes(xs)),
        &mut Cursor::new(encode(ys, dtype)),
        dtype,
        options,
        &mut out,
    )
    .expect("explicit build");
    out
}

pub fn open(file: &[u8]) -> Reader<&[u8]> {
    Reader::open(file).expect("open")
}

/// Compare an answer with the brute-force reference, reporting the first differing column.
pub fn check_view(
    got: &vizcrush_chartfile::View,
    mode: vizcrush_chartfile::ViewMode,
    level: Option<usize>,
    want: &vizcrush_chartfile::Columns,
    what: &str,
) {
    use vizcrush_chartfile::ViewMode;
    assert_eq!(got.mode, mode, "{what}");
    assert_eq!(got.exact, mode != ViewMode::Approximate, "{what}");
    assert_eq!(got.level, level, "{what}");
    if !got.columns.same_as(want) {
        let column = |c: &vizcrush_chartfile::Columns, j: usize| {
            format!(
                "count={} x={}..{} first={} last={} min={} max={}",
                c.count[j], c.x_first[j], c.x_last[j], c.first[j], c.last[j], c.min[j], c.max[j]
            )
        };
        let j = (0..want.count.len())
            .find(|j| column(&got.columns, *j) != column(want, *j))
            .unwrap_or(0);
        panic!(
            "{what}: column {j}\n got {}\nwant {}",
            column(&got.columns, j),
            column(want, j)
        );
    }
    let (x, y) = vizcrush_chartfile::reference::reference_polyline(want);
    assert_eq!(bits(&got.x), bits(&x), "{what}");
    assert_eq!(bits(&got.y), bits(&y), "{what}");
}

pub fn bits(values: &[f64]) -> Vec<u64> {
    values.iter().map(|v| v.to_bits()).collect()
}

/// An `x` column with duplicates, bursts and long gaps.
pub fn bursty_x(n: usize, seed: u32) -> Vec<f64> {
    let mut rng = Mulberry32(seed);
    let mut x = 1000.0f64;
    (0..n)
        .map(|_| {
            let u = rng.next_f64();
            if u < 0.25 {
                // duplicate of the previous x
            } else if u < 0.27 {
                x += 5000.0 * rng.next_f64();
            } else if u < 0.6 {
                x += 0.001 * rng.next_f64();
            } else {
                x += rng.next_f64();
            }
            x
        })
        .collect()
}
