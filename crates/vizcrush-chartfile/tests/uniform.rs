//! Uniform mode: canonical bytes, every ladder edge, every dtype, and
//! viewports against the brute-force reference.

mod common;

use std::io::Cursor;

use common::{bits, check_view, encode, open, series, uniform_file};
use vizcrush_chartfile::fixture::Mulberry32;
use vizcrush_chartfile::reference::{
    reference_level_uniform, reference_uniform_aligned, reference_uniform_ladder,
    reference_uniform_view,
};
use vizcrush_chartfile::verify::{verify, VerifyOptions};
use vizcrush_chartfile::{build_uniform, Aligned, BuildOptions, Dtype, ViewMode, XInfo};

const DTYPES: [Dtype; 4] = [Dtype::I16, Dtype::I32, Dtype::F32, Dtype::F64];

#[test]
fn golden_header_and_layout_small_i32() {
    // 200 samples, base 64: sizes 192, 128, 96, 64. The header text was
    // cross-checked with JSON.stringify in Node.
    let ys: Vec<f64> = (0..200).map(|i| f64::from((i * 37 % 101) - 50)).collect();
    let options = BuildOptions {
        meta: Some(vec![
            ("name".into(), "golden".into()),
            ("note".into(), "a\"b\\c\né😀".into()),
        ]),
        ..BuildOptions::default()
    };
    let file = uniform_file(&ys, Dtype::I32, 0.0, 0.01, &options);
    let expected = concat!(
        r#"{"format":"vzc","version":1,"mode":"uniform","count":200,"x":{"start":0,"step":0.01},"#,
        r#""y":{"dtype":"i32","min":-50,"max":50,"offset":648,"byteLength":800},"recordBytes":16,"#,
        r#""levels":[{"bucket":192,"records":2,"offset":472,"byteLength":32},"#,
        r#"{"bucket":128,"records":2,"offset":504,"byteLength":32},"#,
        r#"{"bucket":96,"records":3,"offset":536,"byteLength":48},"#,
        r#"{"bucket":64,"records":4,"offset":584,"byteLength":64}],"#,
        r#""meta":{"name":"golden","note":"a\"b\\c\né😀"}}"#
    );
    assert_eq!(
        &file[..8],
        &[0x89, b'V', b'Z', b'C', 0x0D, 0x0A, 0x1A, 0x0A]
    );
    assert_eq!(&file[8..12], &1u32.to_le_bytes());
    assert_eq!(&file[12..16], &(expected.len() as u32).to_le_bytes());
    assert_eq!(
        std::str::from_utf8(&file[16..16 + expected.len()]).unwrap(),
        expected
    );
    // H counts UTF-8 bytes (454), not UTF-16 units (451). The header ends at
    // 16 + 454 = 470; zero gap up to the first level at 472.
    assert_eq!(expected.len(), 454);
    assert!(file[470..472].iter().all(|b| *b == 0));
    // Coarsest level: [first, last, min, max] of samples 0..192 and 192..200.
    let level: Vec<i32> = file[472..504]
        .chunks(4)
        .map(|c| i32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    let y = |i: usize| ys[i] as i32;
    assert_eq!(level[..4], [y(0), y(191), -50, 50]);
    assert_eq!(level[..4], [-50, 48, -50, 50]);
    assert_eq!(level[4..], [-16, 41, -43, 41]);
    // Raw y is the input, and nothing follows it.
    assert_eq!(&file[648..], encode(&ys, Dtype::I32).as_slice());
    assert_eq!(file.len(), 648 + 800);
}

#[test]
fn golden_headers_empty_and_tiny() {
    // No points: extremes are written as 0, no levels, file ends at y.offset.
    let file = uniform_file(&[], Dtype::F64, -0.0, 1e-7, &BuildOptions::default());
    let expected = concat!(
        r#"{"format":"vzc","version":1,"mode":"uniform","count":0,"x":{"start":0,"step":1e-7},"#,
        r#""y":{"dtype":"f64","min":0,"max":0,"offset":192,"byteLength":0},"recordBytes":32,"levels":[]}"#
    );
    assert_eq!(
        std::str::from_utf8(&file[16..16 + expected.len()]).unwrap(),
        expected
    );
    assert_eq!(file.len(), 192);
    assert!(file[16 + expected.len()..].iter().all(|b| *b == 0));

    // f32 extremes are the stored values widened to doubles; big numbers stay plain below 1e21.
    let ys = [f64::from(0.1f32), -2.5, f64::from(1e-7f32)];
    let file = uniform_file(
        &ys,
        Dtype::F32,
        1e21,
        123456789012345680000.0,
        &BuildOptions::default(),
    );
    let expected = concat!(
        r#"{"format":"vzc","version":1,"mode":"uniform","count":3,"x":{"start":1e+21,"step":123456789012345680000},"#,
        r#""y":{"dtype":"f32","min":-2.5,"max":0.10000000149011612,"offset":240,"byteLength":12},"recordBytes":16,"levels":[]}"#
    );
    assert_eq!(
        std::str::from_utf8(&file[16..16 + expected.len()]).unwrap(),
        expected
    );
    assert_eq!(file.len(), 252);
}

#[test]
fn header_survives_a_parse_and_rewrite() {
    let ys = series(5000, 3, Dtype::F64);
    let file = uniform_file(
        &ys,
        Dtype::F64,
        1672531200.008393,
        0.01,
        &BuildOptions::default(),
    );
    let reader = open(&file);
    assert_eq!(reader.header().to_json(), reader.header_json());
}

#[test]
fn every_ladder_edge_and_dtype_matches_the_reference() {
    for n in [
        0usize, 1, 2, 63, 64, 65, 95, 96, 97, 127, 128, 129, 192, 193, 1000, 100_003,
    ] {
        for dtype in DTYPES {
            if n > 2000 && dtype != Dtype::I32 && dtype != Dtype::F32 {
                continue;
            }
            let ys = series(n, n as u32 + 1, dtype);
            let raw = encode(&ys, dtype);
            let file = uniform_file(&ys, dtype, -3.5, 0.25, &BuildOptions::default());
            let mut reader = open(&file);
            let header = reader.header().clone();
            let what = format!("n={n} dtype={dtype}");

            assert_eq!(header.count, n as u64, "{what}");
            assert_eq!(header.record_bytes, 4 * dtype.size(), "{what}");
            let ladder = reference_uniform_ladder(n as u64, 64);
            let stored: Vec<u64> = header.levels.iter().map(|l| l.bucket as u64).collect();
            assert_eq!(stored, ladder, "{what}");
            match n {
                0..=64 => assert!(ladder.is_empty(), "{what}"),
                65..=96 => assert_eq!(ladder, [64], "{what}"),
                97..=128 => assert_eq!(ladder, [96, 64], "{what}"),
                129..=192 => assert_eq!(ladder, [128, 96, 64], "{what}"),
                193 => assert_eq!(ladder, [192, 128, 96, 64], "{what}"),
                _ => {}
            }

            // Sections are packed and 8-byte aligned, in file order.
            let mut pos = (16 + reader.header_json().len() as u64).div_ceil(8) * 8;
            for level in &header.levels {
                assert_eq!(level.offset, pos, "{what}");
                assert_eq!(
                    level.byte_length,
                    level.records * header.record_bytes,
                    "{what}"
                );
                assert_eq!(
                    level.records,
                    (n as u64).div_ceil(level.bucket as u64),
                    "{what}"
                );
                assert!(level.records >= 2, "{what}");
                pos = (pos + level.byte_length).div_ceil(8) * 8;
            }
            assert_eq!(header.y.offset, pos, "{what}");
            assert_eq!(file.len() as u64, pos + header.y.byte_length, "{what}");
            assert_eq!(&file[pos as usize..], raw.as_slice(), "{what}");

            // Every record of every level against brute force.
            for (i, level) in header.levels.iter().enumerate() {
                let expected = reference_level_uniform(&ys, level.bucket as u64);
                let records = reader.read_records(i, 0, level.records).unwrap();
                assert_eq!(records.len(), expected.len(), "{what}");
                for (record, want) in records.iter().zip(&expected) {
                    let got = [record.first, record.last, record.min, record.max];
                    assert_eq!(bits(&got), bits(want), "{what} bucket={}", level.bucket);
                }
            }
            if n > 0 {
                let min = ys.iter().copied().fold(f64::INFINITY, f64::min);
                let max = ys.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                assert_eq!((header.y.min, header.y.max), (min, max), "{what}");
            } else {
                assert_eq!((header.y.min, header.y.max), (0.0, 0.0), "{what}");
            }

            let viewports = if n > 2000 { 6 } else { 12 };
            let report = verify(
                &mut reader,
                &VerifyOptions {
                    viewports,
                    seed: n as u32,
                    ladder_base: Some(64),
                },
            )
            .unwrap();
            assert!(report.ok(), "{what}: {:?}", report.problems);
        }
    }
}

#[test]
fn other_bases_follow_the_same_rule() {
    let ys = series(3000, 9, Dtype::I16);
    for base in [2u64, 4, 10, 64, 100, 1024] {
        let options = BuildOptions {
            base,
            ..BuildOptions::default()
        };
        let file = uniform_file(&ys, Dtype::I16, 0.0, 1.0, &options);
        let mut reader = open(&file);
        let stored: Vec<u64> = reader
            .header()
            .levels
            .iter()
            .map(|l| l.bucket as u64)
            .collect();
        assert_eq!(stored, reference_uniform_ladder(3000, base), "base {base}");
        let report = verify(
            &mut reader,
            &VerifyOptions {
                viewports: 4,
                seed: 1,
                ladder_base: Some(base),
            },
        )
        .unwrap();
        assert!(report.ok(), "base {base}: {:?}", report.problems);
    }
}

#[test]
fn spilling_to_disk_gives_the_same_bytes() {
    let ys = series(100_003, 11, Dtype::I32);
    let in_memory = uniform_file(&ys, Dtype::I32, 0.0, 1.0, &BuildOptions::default());
    let dir = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("uniform-spill");
    std::fs::create_dir_all(&dir).unwrap();
    let options = BuildOptions {
        spill_bytes: 64,
        temp_dir: Some(dir.clone()),
        ..BuildOptions::default()
    };
    let spilled = uniform_file(&ys, Dtype::I32, 0.0, 1.0, &options);
    assert!(in_memory == spilled);
    // The spill directory is removed when the build ends.
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
}

#[test]
fn signed_zeros_keep_the_first_seen() {
    // Of equal values the earlier one is stored: strict comparisons in sample order.
    let mut ys = vec![0.0f64; 130];
    ys[1] = -0.0;
    ys[64] = -0.0;
    ys[65] = 0.0;
    let file = uniform_file(&ys, Dtype::F64, 0.0, 1.0, &BuildOptions::default());
    let mut reader = open(&file);
    let finest = reader.header().levels.len() - 1;
    let records = reader.read_records(finest, 0, 3).unwrap();
    assert_eq!(bits(&[records[0].min, records[0].max]), bits(&[0.0, 0.0]));
    assert_eq!(bits(&[records[1].min, records[1].max]), bits(&[-0.0, -0.0]));
    // Merged upwards (bucket 128 = two buckets of 64) the first still wins.
    let level_128 = reader
        .header()
        .levels
        .iter()
        .position(|l| l.bucket == 128.0)
        .unwrap();
    let merged = reader.read_records(level_128, 0, 1).unwrap();
    assert_eq!(bits(&[merged[0].min, merged[0].max]), bits(&[0.0, 0.0]));
    // -0 in the header is written as 0.
    let neg = uniform_file(
        &[-0.0, -0.0],
        Dtype::F64,
        0.0,
        1.0,
        &BuildOptions::default(),
    );
    assert!(open(&neg).header_json().contains(r#""min":0,"max":0"#));
}

#[test]
fn aligned_views_match_brute_force() {
    for (n, dtype) in [
        (5000usize, Dtype::I16),
        (100_003, Dtype::F32),
        (129, Dtype::F64),
        (4097, Dtype::I32),
    ] {
        let ys = series(n, 21, dtype);
        let (start, step) = (1.7e9, 0.004);
        let file = uniform_file(&ys, dtype, start, step, &BuildOptions::default());
        let mut reader = open(&file);
        let levels = reader.header().levels.clone();
        let mut rng = Mulberry32(n as u32);
        for round in 0..120 {
            let level = (rng.next_u32() as usize) % levels.len();
            let bucket = levels[level].bucket as u64;
            let m = 1 + u64::from(rng.next_u32() % 5);
            let width = 1 + u64::from(rng.next_u32() % 300);
            let total = (width * m) as i64;
            // First bucket from far left of the data to just past its end.
            let k0 = match round % 4 {
                0 => -total - 3,
                1 => -(i64::from(rng.next_u32()) % (total + 1)),
                2 => levels[level].records as i64 - 1 - i64::from(rng.next_u32() % 3),
                _ => i64::from(rng.next_u32()) % (levels[level].records as i64 + 2) - 1,
            };
            let aligned = Aligned {
                level,
                first_bucket: k0,
                buckets_per_column: m,
            };
            let view = reader.view_aligned(&aligned, width).unwrap();
            let want = reference_uniform_aligned(&ys, start, step, bucket, k0, m, width);
            let what = format!("n={n} bucket={bucket} k0={k0} m={m} width={width}");
            check_view(&view, ViewMode::Aligned, Some(level), &want, &what);
            // It costs width * m records at most (plus nothing else).
            assert!(
                view.bytes <= width * m * reader.header().record_bytes,
                "{what}"
            );

            // The interval formula of §3.1.
            let (x_min, x_max) = reader.aligned_interval(&aligned, width).unwrap();
            assert_eq!(x_min, start + (k0 as f64 * bucket as f64) * step, "{what}");
            assert_eq!(
                x_max,
                start + ((k0 + total) as f64 * bucket as f64) * step,
                "{what}"
            );
        }
        // A viewport wholly outside the data is empty.
        let view = reader
            .view_aligned(
                &Aligned {
                    level: 0,
                    first_bucket: -50,
                    buckets_per_column: 2,
                },
                10,
            )
            .unwrap();
        assert!(view.x.is_empty() && view.columns.count.iter().all(|c| *c == 0));
        // The whole series in one column.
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
        assert_eq!(whole.columns.first[0], ys[0]);
        assert_eq!(whole.columns.last[0], ys[n - 1]);
    }
}

#[test]
fn range_views_match_brute_force() {
    for (n, dtype) in [
        (5000usize, Dtype::I32),
        (100_003, Dtype::I16),
        (1000, Dtype::F64),
        (100, Dtype::F32),
    ] {
        let ys = series(n, 33, dtype);
        let (start, step) = (-250.0, 0.5);
        let file = uniform_file(&ys, dtype, start, step, &BuildOptions::default());
        let mut reader = open(&file);
        let buckets: Vec<f64> = reader.header().levels.iter().map(|l| l.bucket).collect();
        let mut rng = Mulberry32(n as u32 ^ 0xabcdef);
        let (mut raw, mut approximate) = (0, 0);
        for round in 0..160 {
            // Wide columns (few of them) every other round, so that a level is fine enough.
            let width = 1 + u64::from(rng.next_u32() % if round % 8 >= 4 { 12 } else { 400 });
            // Length in samples from a fraction of a sample to three times the data.
            let length = match round % 4 {
                0 => 0.3 + rng.next_f64() * 50.0,
                1 => rng.next_f64() * 64.0 * width as f64,
                2 => n as f64 * (0.05 + rng.next_f64() * 3.0),
                _ => 64.0 * width as f64 + rng.next_f64() * n as f64,
            };
            // Left edge anywhere from before the data to past its end.
            let left = rng.next_f64() * (n as f64 + 2.0 * length) - 1.5 * length;
            let x_min = start + left * step;
            let x_max = start + (left + length) * step;
            let raw_limit = match round % 3 {
                0 => None,
                1 => Some(u64::from(rng.next_u32() % 5000)),
                _ => Some(0),
            };
            let limit = raw_limit.unwrap_or(64 * width);
            let view = reader.view(x_min, x_max, width, raw_limit).unwrap();
            let (mode, level, want) =
                reference_uniform_view(&ys, start, step, &buckets, x_min, x_max, width, limit);
            let what = format!("n={n} xMin={x_min} xMax={x_max} width={width} rawLimit={limit}");
            check_view(&view, mode, level, &want, &what);
            match mode {
                ViewMode::Raw => raw += 1,
                _ => approximate += 1,
            }
        }
        assert!(raw > 10, "n={n}: only {raw} raw answers");
        // Small files rarely have a level fine enough for a column.
        if n >= 1000 {
            assert!(
                approximate > 10,
                "n={n}: only {approximate} approximate answers"
            );
        }
    }
}

#[test]
fn raw_view_column_edges_follow_the_formula() {
    // 10 samples at x = 0..9, viewport [2.5, 7.5) in 2 columns:
    // s = 2.5, spc = 2.5, b = ceil(2.5), ceil(5), ceil(7.5) = 3, 5, 8.
    let ys: Vec<f64> = vec![5.0, 1.0, 9.0, 4.0, 7.0, 2.0, 8.0, 3.0, 6.0, 0.0];
    let file = uniform_file(&ys, Dtype::I16, 0.0, 1.0, &BuildOptions::default());
    let mut reader = open(&file);
    let view = reader.view(2.5, 7.5, 2, None).unwrap();
    assert_eq!(view.mode, ViewMode::Raw);
    assert!(view.exact);
    assert_eq!(view.columns.count, [2, 3]);
    // Column 0 = samples 3, 4; column 1 = samples 5, 6, 7.
    assert_eq!(view.x, [3.0, 3.5, 3.5, 4.0, 5.0, 6.0, 6.0, 7.0]);
    assert_eq!(view.y, [4.0, 4.0, 7.0, 7.0, 2.0, 2.0, 8.0, 3.0]);
    // One sample in a column gives one point.
    let view = reader.view(-0.5, 0.5, 1, None).unwrap();
    assert_eq!((view.x, view.y), (vec![0.0], vec![5.0]));
}

#[test]
fn approximate_view_uses_whole_buckets_of_the_coarsest_level_that_fits() {
    let n = 100_000;
    let ys = series(n, 5, Dtype::I32);
    let file = uniform_file(&ys, Dtype::I32, 0.0, 1.0, &BuildOptions::default());
    let mut reader = open(&file);
    // 100 columns over all samples: spc = 1000, spc / 4 = 250 -> bucket 192.
    let view = reader.view(0.0, n as f64, 100, None).unwrap();
    assert_eq!(view.mode, ViewMode::Approximate);
    assert!(!view.exact);
    let level = view.level.unwrap();
    assert_eq!(reader.header().levels[level].bucket, 192.0);
    // Every sample is drawn exactly once.
    assert_eq!(view.columns.count.iter().sum::<u64>(), n as u64);
    // spc below 4 * 64 falls back to the finest level.
    let view = reader.view(0.0, 20_000.0, 100, Some(0)).unwrap();
    assert_eq!(reader.header().levels[view.level.unwrap()].bucket, 64.0);

    // A bucket that starts before the viewport is drawn in column 0, and one
    // that straddles a column edge in the column where it starts. Columns of
    // 64 samples from sample 100: b = 100, 164, 228, 292.
    let view = reader.view(100.0, 292.0, 3, Some(0)).unwrap();
    assert_eq!(view.mode, ViewMode::Approximate);
    assert_eq!(reader.header().levels[view.level.unwrap()].bucket, 64.0);
    // Column 0: buckets [floor(100/64), ceil(164/64)) = 1, 2 -> samples 64..192.
    // Column 1: buckets [3, ceil(228/64)) = 3 -> samples 192..256. Column 2: bucket 4.
    assert_eq!(view.columns.count, [128, 64, 64]);
    assert_eq!(view.columns.x_first, [64.0, 192.0, 256.0]);
    assert_eq!(view.columns.x_last, [191.0, 255.0, 319.0]);
    assert_eq!(view.columns.first[0], ys[64]);
    assert_eq!(view.columns.last[2], ys[319]);
    // A bucket may reach into the column after the one it starts in, no
    // further. Columns of 63 samples: a 64-sample bucket spans two at most.
    let view = reader.view(0.0, 6300.0, 100, Some(0)).unwrap();
    assert_eq!((view.mode, view.exact), (ViewMode::Approximate, false));
    // Columns of 20 samples: a bucket would span four, so the answer is raw
    // whatever the raw limit.
    let view = reader.view(0.0, 2000.0, 100, Some(0)).unwrap();
    assert_eq!((view.mode, view.exact), (ViewMode::Raw, true));
    assert_eq!(view.columns.count, vec![20; 100]);
}

#[test]
fn snap_round_trips() {
    let n = 100_003;
    let ys = series(n, 8, Dtype::I32);
    let (start, step) = (1000.0, 0.01);
    let file = uniform_file(&ys, Dtype::I32, start, step, &BuildOptions::default());
    let mut reader = open(&file);
    let buckets: Vec<f64> = reader.header().levels.iter().map(|l| l.bucket).collect();
    let mut rng = Mulberry32(77);
    for _ in 0..300 {
        let width = 1 + u64::from(rng.next_u32() % 1500);
        let length = (10.0 + rng.next_f64() * 3.0 * n as f64) * step;
        let x_min = start + (rng.next_f64() * 1.5 - 0.3) * n as f64 * step;
        let snap = reader.snap(x_min, x_min + length, width).unwrap();
        assert_eq!(snap.width, width);
        assert_eq!(snap.aligned.buckets_per_column, 1);
        let bucket = buckets[snap.aligned.level];
        // The level is the nearest in log scale: no other bucket has a smaller ratio.
        let column = (length / step) / width as f64;
        let ratio = |b: f64| if b > column { b / column } else { column / b };
        assert!(buckets.iter().all(|b| ratio(bucket) <= ratio(*b)));
        // k0 is the left edge rounded to a whole bucket (halves up).
        let left = ((x_min - start) / step) / bucket;
        let k0 = snap.aligned.first_bucket as f64;
        assert!(left - k0 >= -0.5 && left - k0 < 0.5, "left {left} k0 {k0}");
        // The reported interval is the aligned viewport's own interval.
        assert_eq!(
            (snap.x_min, snap.x_max),
            reader.aligned_interval(&snap.aligned, width).unwrap()
        );
        assert_eq!(snap.x_min, start + (k0 * bucket) * step);
        // Snapping the snapped interval gives the same viewport again.
        let again = reader.snap(snap.x_min, snap.x_max, width).unwrap();
        assert_eq!(again.aligned, snap.aligned);
        // And the viewport can be answered exactly.
        let view = reader.view_aligned(&snap.aligned, width).unwrap();
        let want = reference_uniform_aligned(
            &ys,
            start,
            step,
            bucket as u64,
            snap.aligned.first_bucket,
            1,
            width,
        );
        check_view(
            &view,
            ViewMode::Aligned,
            Some(snap.aligned.level),
            &want,
            "snapped",
        );
    }
    // Halves round towards +infinity, also below zero (Math.round). Binary
    // fractions for start and step keep the left edge exactly on the half.
    let file = uniform_file(&ys[..1000], Dtype::I32, 8.0, 0.5, &BuildOptions::default());
    let reader = open(&file);
    let first_bucket = |k: f64| {
        let x_min = 8.0 + k * 64.0 * 0.5;
        let snap = reader.snap(x_min, x_min + 640.0 * 0.5, 10).unwrap();
        assert_eq!(reader.header().levels[snap.aligned.level].bucket, 64.0);
        snap.aligned.first_bucket
    };
    assert_eq!(first_bucket(2.5), 3);
    assert_eq!(first_bucket(2.25), 2);
    assert_eq!(first_bucket(-2.5), -2);
    assert_eq!(first_bucket(-2.75), -3);
    assert_eq!(first_bucket(-0.5), 0);
    assert_eq!(first_bucket(-0.25), 0);
}

#[test]
fn bad_requests_are_errors_not_panics() {
    let ys = series(1000, 2, Dtype::I16);
    let file = uniform_file(&ys, Dtype::I16, 0.0, 1.0, &BuildOptions::default());
    let mut reader = open(&file);
    assert!(reader.view(0.0, 10.0, 0, None).is_err());
    assert!(reader.view(10.0, 10.0, 5, None).is_err());
    assert!(reader.view(10.0, 5.0, 5, None).is_err());
    assert!(reader.view(f64::NAN, 5.0, 5, None).is_err());
    assert!(reader.view(0.0, f64::INFINITY, 5, None).is_err());
    assert!(reader.view(0.0, 10.0, u64::MAX, None).is_err());
    assert!(reader.view(-f64::MAX, f64::MAX, 5, None).is_err());
    assert!(reader.snap(0.0, 10.0, 0).is_err());
    assert!(reader
        .view_aligned(
            &Aligned {
                level: 99,
                first_bucket: 0,
                buckets_per_column: 1
            },
            5
        )
        .is_err());
    assert!(reader
        .view_aligned(
            &Aligned {
                level: 0,
                first_bucket: 0,
                buckets_per_column: 0
            },
            5
        )
        .is_err());
    assert!(reader
        .view_aligned(
            &Aligned {
                level: 0,
                first_bucket: 0,
                buckets_per_column: 1
            },
            0
        )
        .is_err());
    // Extreme but valid requests answer without overflow.
    for k0 in [i64::MIN, i64::MAX, -1, 0] {
        for m in [1, u64::MAX] {
            let view = reader
                .view_aligned(
                    &Aligned {
                        level: 0,
                        first_bucket: k0,
                        buckets_per_column: m,
                    },
                    7,
                )
                .unwrap();
            assert_eq!(view.columns.count.len(), 7);
        }
    }
    let view = reader.view(-1e300, 1e300, 3, None).unwrap();
    assert_eq!(view.columns.count.iter().sum::<u64>(), 1000);
    // No levels: snap has nothing to snap to, views are always raw.
    let tiny = uniform_file(&ys[..40], Dtype::I16, 0.0, 1.0, &BuildOptions::default());
    let mut reader = open(&tiny);
    assert!(reader.snap(0.0, 10.0, 5).is_err());
    let view = reader.view(-5.0, 100.0, 2, Some(0)).unwrap();
    assert_eq!(view.mode, ViewMode::Raw);
    assert_eq!(view.columns.count.iter().sum::<u64>(), 40);
}

#[test]
fn builder_rejects_bad_input() {
    let build = |bytes: Vec<u8>, dtype: Dtype, start: f64, step: f64, options: &BuildOptions| {
        build_uniform(
            &mut Cursor::new(bytes),
            dtype,
            start,
            step,
            options,
            &mut Vec::new(),
        )
        .map(|_| ())
    };
    let ok = BuildOptions::default();
    let good = encode(&[1.0, 2.0, 3.0], Dtype::F32);
    assert!(build(good.clone(), Dtype::F32, 0.0, 1.0, &ok).is_ok());
    // Not a whole number of values.
    assert!(build(good[..11].to_vec(), Dtype::F32, 0.0, 1.0, &ok).is_err());
    // Non-finite y, with the index in the message.
    for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        for dtype in [Dtype::F32, Dtype::F64] {
            let mut ys = vec![0.5; 200];
            ys[137] = bad;
            let message = build(encode(&ys, dtype), dtype, 0.0, 1.0, &ok)
                .unwrap_err()
                .to_string();
            assert!(message.contains("y[137] is not finite"), "{message}");
        }
    }
    // Bad x description.
    for (start, step) in [
        (0.0, 0.0),
        (0.0, -1.0),
        (f64::NAN, 1.0),
        (0.0, f64::INFINITY),
        (f64::MAX, f64::MAX),
    ] {
        assert!(
            build(good.clone(), Dtype::F32, start, step, &ok).is_err(),
            "start={start} step={step}"
        );
    }
    // Bad base, duplicate meta keys.
    for base in [0u64, 1, 63, 1 << 30] {
        assert!(build(
            good.clone(),
            Dtype::F32,
            0.0,
            1.0,
            &BuildOptions { base, ..ok.clone() }
        )
        .is_err());
    }
    let twice = BuildOptions {
        meta: Some(vec![("a".into(), "1".into()), ("a".into(), "2".into())]),
        ..ok.clone()
    };
    assert!(build(good.clone(), Dtype::F32, 0.0, 1.0, &twice).is_err());
    // Keys a JavaScript object would move to the front are refused; near misses are fine.
    for (key, accepted) in [
        ("0", false),
        ("12", false),
        ("4294967294", false),
        ("4294967295", true),
        ("012", true),
        ("x1", true),
    ] {
        let options = BuildOptions {
            meta: Some(vec![("name".into(), "n".into()), (key.into(), "v".into())]),
            ..ok.clone()
        };
        assert_eq!(
            build(good.clone(), Dtype::F32, 0.0, 1.0, &options).is_ok(),
            accepted,
            "meta key {key:?}"
        );
    }
}

#[test]
fn builds_are_deterministic() {
    let ys = series(20_000, 4, Dtype::F32);
    let a = uniform_file(&ys, Dtype::F32, 0.5, 0.125, &BuildOptions::default());
    let b = uniform_file(&ys, Dtype::F32, 0.5, 0.125, &BuildOptions::default());
    assert!(a == b);
    match open(&a).header().x {
        XInfo::Uniform { start, step } => assert_eq!((start, step), (0.5, 0.125)),
        _ => panic!("uniform expected"),
    }
}
