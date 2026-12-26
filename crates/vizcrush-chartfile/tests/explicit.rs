//! Explicit mode: the D0 rule, records and directories, duplicate x, gaps and
//! bursts, and viewports against the brute-force reference.

mod common;

use std::io::Cursor;

use common::{bits, bursty_x, check_view, encode, explicit_file, f64_bytes, open, series};
use vizcrush_chartfile::fixture::{write_fixture, FixtureKind, Mulberry32};
use vizcrush_chartfile::reference::{
    reference_bucket_count, reference_d0, reference_explicit_aligned, reference_explicit_ladder,
    reference_explicit_view, reference_level_explicit,
};
use vizcrush_chartfile::verify::{verify, VerifyOptions};
use vizcrush_chartfile::{build_explicit, Aligned, BuildOptions, Dtype, Reader, ViewMode, XInfo};

const DTYPES: [Dtype; 4] = [Dtype::I16, Dtype::I32, Dtype::F32, Dtype::F64];

/// Check a built file against the reference: ladder, every record, the
/// directories, the layout, and `verify`.
fn check_file(xs: &[f64], ys: &[f64], dtype: Dtype, file: &[u8], what: &str) {
    let mut reader = open(file);
    let header = reader.header().clone();
    let n = xs.len() as u64;
    assert_eq!(header.count, n, "{what}");
    assert_eq!(header.record_bytes, 24 + 4 * dtype.size(), "{what}");
    assert_eq!(header.record_bytes % 8, 0, "{what}");
    let origin = header.origin.unwrap();
    let (x_offset, x_len) = match header.x {
        XInfo::Explicit {
            min,
            max,
            offset,
            byte_length,
        } => {
            if n > 0 {
                assert_eq!(
                    bits(&[min, max, origin]),
                    bits(&[xs[0], xs[xs.len() - 1], xs[0]]),
                    "{what}"
                );
            } else {
                assert_eq!((min, max, origin), (0.0, 0.0, 0.0), "{what}");
            }
            (offset, byte_length)
        }
        XInfo::Uniform { .. } => panic!("{what}: explicit expected"),
    };

    // The default ladder, by its definition.
    let ladder = reference_explicit_ladder(xs, 64);
    let stored: Vec<f64> = header.levels.iter().map(|l| l.bucket).collect();
    assert_eq!(bits(&stored), bits(&ladder), "{what}");

    // Packed, aligned layout: levels, directories, raw x, raw y.
    let mut pos = (16 + reader.header_json().len() as u64).div_ceil(8) * 8;
    for level in &header.levels {
        assert_eq!(level.offset, pos, "{what}");
        assert_eq!(
            level.byte_length,
            level.records * header.record_bytes,
            "{what}"
        );
        pos += level.byte_length;
    }
    for level in &header.levels {
        let dir = level.dir.as_ref().unwrap();
        assert_eq!(
            (dir.offset, dir.byte_length, dir.stride),
            (pos, level.records.div_ceil(512) * 8, 512),
            "{what}"
        );
        pos += dir.byte_length;
    }
    assert_eq!((x_offset, x_len), (pos, 8 * n), "{what}");
    pos += x_len;
    assert_eq!(header.y.offset, pos, "{what}");
    assert_eq!(file.len() as u64, pos + header.y.byte_length, "{what}");
    assert_eq!(
        &file[x_offset as usize..pos as usize],
        f64_bytes(xs).as_slice(),
        "{what}"
    );
    assert_eq!(
        &file[pos as usize..],
        encode(ys, dtype).as_slice(),
        "{what}"
    );

    // Every record and directory entry.
    for (i, level) in header.levels.iter().enumerate() {
        let expected = reference_level_explicit(xs, ys, origin, level.bucket);
        assert!(expected.len() >= 2, "{what}");
        let records = reader.read_records(i, 0, level.records).unwrap();
        assert_eq!(
            records.len(),
            expected.len(),
            "{what} bucket={}",
            level.bucket
        );
        for (record, want) in records.iter().zip(&expected) {
            let got = [
                record.x_first,
                record.x_last,
                record.start,
                record.first,
                record.last,
                record.min,
                record.max,
            ];
            let want = [
                want.x_first,
                want.x_last,
                want.start as f64,
                want.first,
                want.last,
                want.min,
                want.max,
            ];
            assert_eq!(bits(&got), bits(&want), "{what} bucket={}", level.bucket);
        }
        let dir = reader.directory(i).unwrap().to_vec();
        let want: Vec<f64> = expected.iter().step_by(512).map(|r| r.x_first).collect();
        assert_eq!(bits(&dir), bits(&want), "{what} bucket={}", level.bucket);
    }
    let report = verify(
        &mut reader,
        &VerifyOptions {
            viewports: 8,
            seed: n as u32,
            ladder_base: Some(64),
        },
    )
    .unwrap();
    assert!(report.ok(), "{what}: {:?}", report.problems);
}

#[test]
fn golden_header_and_d0_rule() {
    // x = 0, 1, …, 128: span 128, ceil(129 / 64) = 3. Width 64 (p = 1) has
    // buckets 0, 1, 2 -> 3 <= 3; width 32 (p = 2) has 5. So D0 = 64. Width 128
    // has two buckets, 256 one; 96 has two, 192 one.
    let xs: Vec<f64> = (0..129).map(f64::from).collect();
    let ys: Vec<f64> = (0..129).map(|i| f64::from(i % 7 - 3)).collect();
    assert_eq!(reference_d0(&xs, 64), Some(64.0));
    let file = explicit_file(&xs, &ys, Dtype::I16, &BuildOptions::default());
    // Cross-checked with JSON.stringify in Node.
    let expected = concat!(
        r#"{"format":"vzc","version":1,"mode":"explicit","count":129,"#,
        r#""x":{"dtype":"f64","min":0,"max":128,"offset":816,"byteLength":1032},"origin":0,"#,
        r#""y":{"dtype":"i16","min":-3,"max":3,"offset":1848,"byteLength":258},"recordBytes":32,"#,
        r#""levels":[{"bucket":128,"records":2,"offset":568,"byteLength":64,"dir":{"offset":792,"byteLength":8,"stride":512}},"#,
        r#"{"bucket":96,"records":2,"offset":632,"byteLength":64,"dir":{"offset":800,"byteLength":8,"stride":512}},"#,
        r#"{"bucket":64,"records":3,"offset":696,"byteLength":96,"dir":{"offset":808,"byteLength":8,"stride":512}}]}"#
    );
    assert_eq!(
        std::str::from_utf8(&file[16..16 + expected.len()]).unwrap(),
        expected
    );
    assert_eq!(file.len(), 1848 + 258);
    // Last record of the finest level is the single point x = 128 (index 128, y = 128 % 7 - 3 = -1).
    let record = &file[696 + 64..696 + 96];
    assert_eq!(&record[..8], &128f64.to_le_bytes());
    assert_eq!(&record[8..16], &128f64.to_le_bytes());
    assert_eq!(&record[16..24], &128f64.to_le_bytes());
    for field in record[24..].chunks(2) {
        assert_eq!(field, (-1i16).to_le_bytes());
    }
    // Directories hold xFirst of record 0.
    assert_eq!(&file[792..816], [0f64.to_le_bytes(); 3].concat().as_slice());
    check_file(&xs, &ys, Dtype::I16, &file, "golden");
}

#[test]
fn d0_is_the_widest_width_that_separates_as_much_as_the_finest_that_fits() {
    for (n, seed) in [(300usize, 1u32), (5000, 2), (20_000, 3)] {
        let xs = bursty_x(n, seed);
        let origin = xs[0];
        let span = xs[n - 1] - origin;
        let limit = (n as u64).div_ceil(64);
        let count = |p: u32| reference_bucket_count(&xs, origin, span / (1u64 << p) as f64);
        // P: the largest p whose bucket count fits.
        let top = (1..=52)
            .take_while(|p| count(*p) <= limit)
            .last()
            .expect("levels");
        let d0 = reference_d0(&xs, 64).expect("levels");
        let p = (span / d0).log2().round() as u32;
        assert_eq!(d0, span / (1u64 << p) as f64);
        // D0 has as many buckets as P, and no wider power-of-two width does.
        assert!(p <= top, "n={n}");
        assert_eq!(count(p), count(top), "n={n}");
        assert!(p == 1 || count(p - 1) < count(top), "n={n}");
        let ys = series(n, seed, Dtype::F64);
        let file = explicit_file(&xs, &ys, Dtype::F64, &BuildOptions::default());
        let finest = open(&file).header().levels.last().unwrap().bucket;
        assert_eq!(finest, d0, "n={n}");
    }
}

#[test]
fn many_points_per_x_do_not_inflate_the_ladder() {
    // 10,000 points on 20 distinct x (0, 1, …, 19): ceil(n / 64) = 157 buckets
    // are allowed and every p up to 52 gives 20, so P = 52. The widest width
    // that still separates all 20 values is span / 2^5 = 19 / 32 (19 / 16 puts
    // x = 0 and x = 1 together).
    let xs: Vec<f64> = (0..10_000).map(|i| f64::from(i / 500)).collect();
    let ys = series(xs.len(), 61, Dtype::I32);
    assert_eq!(reference_d0(&xs, 64), Some(0.59375));
    let file = explicit_file(&xs, &ys, Dtype::I32, &BuildOptions::default());
    check_file(&xs, &ys, Dtype::I32, &file, "20 distinct x");
    let mut reader = open(&file);
    let buckets: Vec<f64> = reader.header().levels.iter().map(|l| l.bucket).collect();
    // 19/32 * 2^j for j = 0..5 and 57/64 * 2^j for j = 0..4, coarsest first.
    assert_eq!(
        buckets,
        [19.0, 14.25, 9.5, 7.125, 4.75, 3.5625, 2.375, 1.78125, 1.1875, 0.890625, 0.59375]
    );
    // A bucket whose points share one x never forces a raw answer: 500 points
    // per x, 10 columns per unit of x, raw limit 0.
    let view = reader.view(0.0, 20.0, 200, Some(0)).unwrap();
    assert_eq!(view.mode, ViewMode::Approximate);
    assert_eq!(view.columns.count.iter().sum::<u64>(), 10_000);
    assert_eq!(view.columns.count[0], 500);
    assert_eq!(view.columns.count[1], 0);

    // The fixture with about 99% repeated x: far fewer distinct x than n / 64.
    let mut x = Vec::new();
    let mut y = Vec::new();
    write_fixture(FixtureKind::ExplicitDupF64, 40_000, 5, &mut x, &mut y).unwrap();
    let decode = |raw: &[u8]| -> Vec<f64> {
        raw.as_chunks::<8>()
            .0
            .iter()
            .map(|c| f64::from_le_bytes(*c))
            .collect()
    };
    let (xs, ys) = (decode(&x), decode(&y));
    let distinct = 1 + xs.windows(2).filter(|w| w[0] != w[1]).count();
    assert!(distinct < 40_000 / 64, "{distinct} distinct x");
    let mut file = Vec::new();
    build_explicit(
        &mut Cursor::new(x),
        &mut Cursor::new(y),
        Dtype::F64,
        &BuildOptions::default(),
        &mut file,
    )
    .unwrap();
    check_file(&xs, &ys, Dtype::F64, &file, "duplicate fixture");
    let header = open(&file).header().clone();
    assert!(header.levels.len() < 40, "{} levels", header.levels.len());
    assert_eq!(header.levels.last().unwrap().records, distinct as u64);
}

#[test]
fn degenerate_series_have_no_levels() {
    let none = BuildOptions::default();
    // Empty, one point, two points, and all x equal: span zero or no p fits.
    let cases: Vec<(Vec<f64>, &str)> = vec![
        (vec![], "empty"),
        (vec![5.0], "one point"),
        (vec![5.0, 9.0], "two points"),
        (vec![7.0; 500], "all x equal"),
        ((0..64).map(f64::from).collect(), "64 points"),
    ];
    for (xs, what) in cases {
        let ys = series(xs.len(), 4, Dtype::I32);
        let file = explicit_file(&xs, &ys, Dtype::I32, &none);
        check_file(&xs, &ys, Dtype::I32, &file, what);
        let mut reader = open(&file);
        assert!(reader.header().levels.is_empty(), "{what}");
        assert!(reader.snap(0.0, 10.0, 4).is_err(), "{what}");
        // Every viewport is answered from the raw columns, whatever the limit.
        let view = reader.view(-1.0, 100.0, 3, Some(0)).unwrap();
        assert_eq!(view.mode, ViewMode::Raw, "{what}");
        assert_eq!(
            view.columns.count.iter().sum::<u64>(),
            xs.len() as u64,
            "{what}"
        );
    }
    let expected = concat!(
        r#"{"format":"vzc","version":1,"mode":"explicit","count":0,"#,
        r#""x":{"dtype":"f64","min":0,"max":0,"offset":240,"byteLength":0},"origin":0,"#,
        r#""y":{"dtype":"i32","min":0,"max":0,"offset":240,"byteLength":0},"recordBytes":40,"levels":[]}"#
    );
    let empty = explicit_file(&[], &[], Dtype::I32, &none);
    assert_eq!(
        std::str::from_utf8(&empty[16..16 + expected.len()]).unwrap(),
        expected
    );
    // 16 + 224 header bytes end exactly at 240; both empty columns sit there.
    assert_eq!((expected.len(), empty.len()), (224, 240));
}

#[test]
fn duplicates_gaps_and_bursts_match_the_reference() {
    for dtype in DTYPES {
        for (n, seed) in [(65usize, 5u32), (129, 6), (1000, 7), (30_000, 8)] {
            let xs = bursty_x(n, seed);
            let ys = series(n, seed + 100, dtype);
            let file = explicit_file(&xs, &ys, dtype, &BuildOptions::default());
            check_file(
                &xs,
                &ys,
                dtype,
                &file,
                &format!("bursty n={n} dtype={dtype}"),
            );
        }
    }
    // Long runs of one x value straddling everything, then a huge gap.
    let mut xs = Vec::new();
    for block in 0..40 {
        xs.extend(std::iter::repeat_n(f64::from(block) * 0.25, 300));
    }
    xs.extend((0..2000).map(|i| 1e9 + f64::from(i) * 1e-3));
    let ys = series(xs.len(), 12, Dtype::F32);
    let file = explicit_file(&xs, &ys, Dtype::F32, &BuildOptions::default());
    check_file(&xs, &ys, Dtype::F32, &file, "runs and a gap");
    assert!(!open(&file).header().levels.is_empty());

    // Negative and fractional x, large magnitudes, uneven steps.
    let mut rng = Mulberry32(9);
    let mut x = -1e15;
    let xs: Vec<f64> = (0..10_000)
        .map(|_| {
            x += 10f64.powf(rng.next_f64() * 12.0 - 2.0);
            x
        })
        .collect();
    let ys = series(xs.len(), 13, Dtype::I16);
    let file = explicit_file(&xs, &ys, Dtype::I16, &BuildOptions::default());
    check_file(&xs, &ys, Dtype::I16, &file, "wide dynamic range");
}

#[test]
fn directories_span_several_strides() {
    // 200,000 evenly spaced points: the finest level has well over 512 records.
    let n = 200_000;
    let xs: Vec<f64> = (0..n).map(|i| 0.5 + f64::from(i) * 0.1).collect();
    let ys = series(n as usize, 14, Dtype::I16);
    let file = explicit_file(&xs, &ys, Dtype::I16, &BuildOptions::default());
    let reader = open(&file);
    let finest = reader.header().levels.last().unwrap().clone();
    assert!(
        finest.records > 3 * 512,
        "finest level has {} records",
        finest.records
    );
    assert!(finest.dir.unwrap().byte_length >= 4 * 8);
    check_file(&xs, &ys, Dtype::I16, &file, "many strides");
}

#[test]
fn tiny_spans_take_the_definition_path() {
    // span / 2^52 is subnormal here, so the bucket counts are taken one width at a time.
    let xs: Vec<f64> = (0..3000).map(|i| f64::from(i) * 1e-296).collect();
    assert!((xs[2999] - xs[0]) / 4503599627370496.0 < f64::MIN_POSITIVE);
    let ys = series(xs.len(), 15, Dtype::F64);
    let file = explicit_file(&xs, &ys, Dtype::F64, &BuildOptions::default());
    check_file(&xs, &ys, Dtype::F64, &file, "tiny span");
    assert!(!open(&file).header().levels.is_empty());
    // Subnormal x values altogether.
    let xs: Vec<f64> = (0..500).map(|i| f64::from(i) * 5e-324).collect();
    let file = explicit_file(&xs, &ys[..500], Dtype::F64, &BuildOptions::default());
    check_file(&xs, &ys[..500], Dtype::F64, &file, "subnormal x");
}

#[test]
fn fixture_series_matches_the_reference() {
    let mut x = Vec::new();
    let mut y = Vec::new();
    write_fixture(FixtureKind::ExplicitF64, 50_000, 42, &mut x, &mut y).unwrap();
    let decode = |raw: &[u8]| -> Vec<f64> {
        raw.as_chunks::<8>()
            .0
            .iter()
            .map(|c| f64::from_le_bytes(*c))
            .collect()
    };
    let (xs, ys) = (decode(&x), decode(&y));
    let mut file = Vec::new();
    build_explicit(
        &mut Cursor::new(x),
        &mut Cursor::new(y),
        Dtype::F64,
        &BuildOptions::default(),
        &mut file,
    )
    .unwrap();
    check_file(&xs, &ys, Dtype::F64, &file, "fixture");
}

#[test]
fn spilling_to_disk_gives_the_same_bytes() {
    let xs = bursty_x(60_000, 21);
    let ys = series(60_000, 22, Dtype::F32);
    let in_memory = explicit_file(&xs, &ys, Dtype::F32, &BuildOptions::default());
    let dir = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("explicit-spill");
    std::fs::create_dir_all(&dir).unwrap();
    let options = BuildOptions {
        spill_bytes: 100,
        temp_dir: Some(dir.clone()),
        ..BuildOptions::default()
    };
    let spilled = explicit_file(&xs, &ys, Dtype::F32, &options);
    assert!(in_memory == spilled);
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
}

#[test]
fn other_bases_follow_the_same_rule() {
    let xs = bursty_x(8000, 23);
    let ys = series(8000, 24, Dtype::I32);
    for base in [2u64, 6, 64, 1000] {
        let file = explicit_file(
            &xs,
            &ys,
            Dtype::I32,
            &BuildOptions {
                base,
                ..BuildOptions::default()
            },
        );
        let mut reader = open(&file);
        let stored: Vec<f64> = reader.header().levels.iter().map(|l| l.bucket).collect();
        assert_eq!(
            bits(&stored),
            bits(&reference_explicit_ladder(&xs, base)),
            "base {base}"
        );
        let report = verify(
            &mut reader,
            &VerifyOptions {
                viewports: 4,
                seed: 3,
                ladder_base: Some(base),
            },
        )
        .unwrap();
        assert!(report.ok(), "base {base}: {:?}", report.problems);
    }
}

fn datasets() -> Vec<(Vec<f64>, Vec<f64>, Dtype)> {
    let mut sets = Vec::new();
    for (n, seed, dtype) in [
        (700usize, 31u32, Dtype::I16),
        (20_000, 32, Dtype::F64),
        (3000, 33, Dtype::F32),
    ] {
        sets.push((bursty_x(n, seed), series(n, seed + 1, dtype), dtype));
    }
    let xs: Vec<f64> = (0..5000).map(|i| -40.0 + f64::from(i) * 0.125).collect();
    sets.push((xs, series(5000, 35, Dtype::I32), Dtype::I32));
    sets
}

#[test]
fn aligned_views_match_brute_force() {
    for (xs, ys, dtype) in datasets() {
        let n = xs.len();
        let file = explicit_file(&xs, &ys, dtype, &BuildOptions::default());
        let mut reader = open(&file);
        let origin = reader.header().origin.unwrap();
        let levels = reader.header().levels.clone();
        assert!(!levels.is_empty());
        let mut rng = Mulberry32(n as u32);
        for round in 0..150 {
            let level = (rng.next_u32() as usize) % levels.len();
            let d = levels[level].bucket;
            let m = 1 + u64::from(rng.next_u32() % 5);
            let width = 1 + u64::from(rng.next_u32() % 300);
            let total = (width * m) as i64;
            let last = ((xs[n - 1] - origin) / d).floor() as i64;
            let k0 = match round % 4 {
                0 => -total - 3,
                1 => -(i64::from(rng.next_u32()) % (total + 1)),
                2 => last - i64::from(rng.next_u32() % 3),
                _ => i64::from(rng.next_u32()) % (last + 3) - 1,
            };
            let aligned = Aligned {
                level,
                first_bucket: k0,
                buckets_per_column: m,
            };
            let view = reader.view_aligned(&aligned, width).unwrap();
            let want = reference_explicit_aligned(&xs, &ys, origin, d, k0, m, width);
            let what = format!("n={n} D={d} k0={k0} m={m} width={width}");
            check_view(&view, ViewMode::Aligned, Some(level), &want, &what);
            let (x_min, x_max) = reader.aligned_interval(&aligned, width).unwrap();
            assert_eq!(x_min, origin + k0 as f64 * d, "{what}");
            assert_eq!(x_max, origin + (k0 + total) as f64 * d, "{what}");
        }
        // Everything in one column.
        let whole = reader
            .view_aligned(
                &Aligned {
                    level: 0,
                    first_bucket: 0,
                    buckets_per_column: 4,
                },
                1,
            )
            .unwrap();
        assert_eq!(whole.columns.count[0], n as u64);
        assert_eq!(
            (whole.columns.x_first[0], whole.columns.x_last[0]),
            (xs[0], xs[n - 1])
        );
    }
}

#[test]
fn range_views_match_brute_force() {
    for (xs, ys, dtype) in datasets() {
        let n = xs.len();
        let file = explicit_file(&xs, &ys, dtype, &BuildOptions::default());
        let mut reader = open(&file);
        let origin = reader.header().origin.unwrap();
        let buckets: Vec<f64> = reader.header().levels.iter().map(|l| l.bucket).collect();
        let span = xs[n - 1] - xs[0];
        let mut rng = Mulberry32(n as u32 ^ 0x5555);
        let (mut raw, mut approximate) = (0, 0);
        for round in 0..200 {
            // Wide columns (few of them) every other round, so that a level is fine enough.
            let width = 1 + u64::from(rng.next_u32() % if round % 8 >= 4 { 12 } else { 300 });
            let (x_min, x_max) = match round % 4 {
                // Around a random point, a few points wide.
                0 => {
                    let a = (rng.next_u32() as usize) % n;
                    let b = (a + 1 + (rng.next_u32() as usize) % 200).min(n - 1);
                    let pad = (xs[b] - xs[a]).max(1e-6) * rng.next_f64();
                    (xs[a] - pad, xs[b] + pad)
                }
                // Exactly on data values (boundary cases of e_j <= x < e_j+1).
                1 => {
                    let a = (rng.next_u32() as usize) % n;
                    let b = (a + 1 + (rng.next_u32() as usize) % 2000).min(n - 1);
                    (xs[a], if xs[b] > xs[a] { xs[b] } else { xs[a] + 1.0 })
                }
                // A slice of the whole span, possibly hanging off either end.
                2 => {
                    let length = span * 10f64.powf(-3.0 * rng.next_f64()) * 1.5;
                    let left = xs[0] - length + rng.next_f64() * (span + length);
                    (left, left + length)
                }
                // Far wider than the data.
                _ => (
                    xs[0] - span * rng.next_f64() * 3.0,
                    xs[n - 1] + span * rng.next_f64() * 3.0 + 1.0,
                ),
            };
            let raw_limit = match round % 3 {
                0 => None,
                1 => Some(u64::from(rng.next_u32() % 3000)),
                _ => Some(0),
            };
            let limit = raw_limit.unwrap_or(64 * width);
            let view = reader.view(x_min, x_max, width, raw_limit).unwrap();
            let (mode, level, want) =
                reference_explicit_view(&xs, &ys, origin, &buckets, x_min, x_max, width, limit);
            let what = format!("n={n} xMin={x_min} xMax={x_max} width={width} rawLimit={limit}");
            check_view(&view, mode, level, &want, &what);
            match mode {
                ViewMode::Raw => raw += 1,
                _ => approximate += 1,
            }
        }
        assert!(
            raw > 10 && (approximate > 10 || n < 1000),
            "n={n}: {raw} raw, {approximate} approximate"
        );
    }
}

#[test]
fn raw_view_columns_are_half_open() {
    // Points at x = 0, 1, 1, 2, 3, 3, 3, 4. Viewport [1, 4) in 3 columns: e = 1, 2, 3, 4.
    let xs = [0.0, 1.0, 1.0, 2.0, 3.0, 3.0, 3.0, 4.0];
    let ys = [10.0, 11.0, 12.0, 13.0, 14.0, 9.0, 16.0, 17.0];
    let file = explicit_file(&xs, &ys, Dtype::F64, &BuildOptions::default());
    let mut reader = open(&file);
    let view = reader.view(1.0, 4.0, 3, None).unwrap();
    assert_eq!(view.mode, ViewMode::Raw);
    assert_eq!(view.columns.count, [2, 1, 3]);
    assert_eq!(view.x, [1.0, 1.0, 1.0, 1.0, 2.0, 3.0, 3.0, 3.0, 3.0]);
    assert_eq!(
        view.y,
        [11.0, 11.0, 12.0, 12.0, 13.0, 14.0, 9.0, 16.0, 16.0]
    );
}

#[test]
fn snap_round_trips() {
    let xs = bursty_x(50_000, 41);
    let ys = series(50_000, 42, Dtype::F64);
    let file = explicit_file(&xs, &ys, Dtype::F64, &BuildOptions::default());
    let mut reader = open(&file);
    let origin = reader.header().origin.unwrap();
    let buckets: Vec<f64> = reader.header().levels.iter().map(|l| l.bucket).collect();
    let span = xs[xs.len() - 1] - xs[0];
    let mut rng = Mulberry32(43);
    for _ in 0..300 {
        let width = 1 + u64::from(rng.next_u32() % 1500);
        let length = span * 10f64.powf(-4.0 * rng.next_f64()) * 2.0;
        let x_min = xs[0] + (rng.next_f64() * 1.4 - 0.2) * span;
        let snap = reader.snap(x_min, x_min + length, width).unwrap();
        let d = buckets[snap.aligned.level];
        let column = length / width as f64;
        let ratio = |b: f64| if b > column { b / column } else { column / b };
        assert!(buckets.iter().all(|b| ratio(d) <= ratio(*b)));
        let left = (x_min - origin) / d;
        let k0 = snap.aligned.first_bucket as f64;
        assert!(left - k0 >= -0.5 && left - k0 < 0.5);
        assert_eq!(
            (snap.x_min, snap.x_max),
            (origin + k0 * d, origin + (k0 + width as f64) * d)
        );
        let view = reader.view_aligned(&snap.aligned, width).unwrap();
        let want =
            reference_explicit_aligned(&xs, &ys, origin, d, snap.aligned.first_bucket, 1, width);
        check_view(
            &view,
            ViewMode::Aligned,
            Some(snap.aligned.level),
            &want,
            "snapped",
        );
    }
    // Round trip where the arithmetic is exact: x = 0, 1, …, so D is a power of two.
    let xs: Vec<f64> = (0..=4096).map(f64::from).collect();
    let ys = series(xs.len(), 44, Dtype::I16);
    let file = explicit_file(&xs, &ys, Dtype::I16, &BuildOptions::default());
    let reader = open(&file);
    for (x_min, x_max, width) in [
        (100.0, 3000.0, 40u64),
        (-500.5, 900.0, 7),
        (33.0, 34.0, 1),
        (0.0, 4096.0, 64),
    ] {
        let snap = reader.snap(x_min, x_max, width).unwrap();
        let again = reader.snap(snap.x_min, snap.x_max, width).unwrap();
        assert_eq!(again, snap, "xMin={x_min} xMax={x_max} width={width}");
    }
}

#[test]
fn builder_rejects_bad_input() {
    let build = |xs: &[f64], ys: &[f64], options: &BuildOptions| {
        build_explicit(
            &mut Cursor::new(f64_bytes(xs)),
            &mut Cursor::new(f64_bytes(ys)),
            Dtype::F64,
            options,
            &mut Vec::new(),
        )
        .map(|_| ())
    };
    let ok = BuildOptions::default();
    assert!(build(&[1.0, 2.0, 2.0], &[0.0; 3], &ok).is_ok());
    let message = build(&[1.0, 2.0, 1.5, 3.0], &[0.0; 4], &ok)
        .unwrap_err()
        .to_string();
    assert!(
        message.contains("x[2]") && message.contains("must not decrease"),
        "{message}"
    );
    for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        for at in [0usize, 2, 4] {
            let mut xs = vec![1.0, 2.0, 3.0, 4.0, 5.0];
            xs[at] = bad;
            let message = build(&xs, &[0.0; 5], &ok).unwrap_err().to_string();
            assert!(message.contains(&format!("x[{at}]")), "{message}");
        }
    }
    let message = build(&[1.0, 2.0, 3.0], &[0.0, f64::NAN, 0.0], &ok)
        .unwrap_err()
        .to_string();
    assert!(message.contains("y[1] is not finite"), "{message}");
    // Lengths must agree; the span must be a finite double.
    assert!(build(&[1.0, 2.0], &[0.0; 3], &ok).is_err());
    assert!(build(&[-f64::MAX, f64::MAX], &[0.0; 2], &ok).is_err());
    // The base is an even integer from 2 to 2^20, as in uniform mode.
    for base in [0u64, 1, 7, 63, (1 << 20) + 2, 1 << 30] {
        let options = BuildOptions { base, ..ok.clone() };
        let message = build(&[1.0, 2.0], &[0.0; 2], &options)
            .unwrap_err()
            .to_string();
        assert!(
            message.contains("even integer from 2 to 1048576"),
            "base {base}: {message}"
        );
    }
    for base in [2u64, 64, 1 << 20] {
        let options = BuildOptions { base, ..ok.clone() };
        assert!(
            build(&[1.0, 2.0], &[0.0; 2], &options).is_ok(),
            "base {base}"
        );
    }
    // A truncated x file.
    let mut x = Cursor::new(f64_bytes(&[1.0, 2.0])[..15].to_vec());
    assert!(build_explicit(
        &mut x,
        &mut Cursor::new(f64_bytes(&[0.0; 2])),
        Dtype::F64,
        &ok,
        &mut Vec::new()
    )
    .is_err());
}

#[test]
fn reader_works_over_read_and_seek() {
    let xs = bursty_x(5000, 51);
    let ys = series(5000, 52, Dtype::I32);
    let file = explicit_file(&xs, &ys, Dtype::I32, &BuildOptions::default());
    let mut from_slice = open(&file);
    let mut from_cursor =
        Reader::open(vizcrush_chartfile::SeekSource(Cursor::new(file.clone()))).unwrap();
    let mut from_vec = Reader::open(file.clone()).unwrap();
    let a = from_slice.view(xs[0], xs[4999], 100, None).unwrap();
    let b = from_cursor.view(xs[0], xs[4999], 100, None).unwrap();
    let c = from_vec.view(xs[0], xs[4999], 100, None).unwrap();
    assert!(a.columns.same_as(&b.columns) && a.columns.same_as(&c.columns));
    assert_eq!((a.requests, a.bytes), (b.requests, b.bytes));
    assert!(a.requests > 0 && a.bytes > 0);
}
