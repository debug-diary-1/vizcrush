//! Bad input never panics: truncated, mutated and inconsistent files are
//! rejected with errors, and unknown header keys are ignored.

mod common;

use common::{bursty_x, explicit_file, open, series, uniform_file};
use vizcrush_chartfile::verify::{verify, VerifyOptions};
use vizcrush_chartfile::{Aligned, BuildOptions, Dtype, Reader, ViewMode};

fn uniform_sample() -> Vec<u8> {
    let options = BuildOptions {
        meta: Some(vec![("pad".into(), "x".repeat(120))]),
        ..BuildOptions::default()
    };
    uniform_file(&series(700, 1, Dtype::I32), Dtype::I32, 10.0, 0.5, &options)
}

fn explicit_sample() -> Vec<u8> {
    let options = BuildOptions {
        meta: Some(vec![("pad".into(), "x".repeat(120))]),
        ..BuildOptions::default()
    };
    explicit_file(
        &bursty_x(700, 2),
        &series(700, 3, Dtype::F32),
        Dtype::F32,
        &options,
    )
}

/// Exercise every reader entry point; any outcome but a panic is fine.
fn poke(file: &[u8]) {
    let mut reader = match Reader::open(file) {
        Ok(reader) => reader,
        Err(_) => return,
    };
    let levels = reader.header().levels.len();
    for level in 0..levels.min(4) {
        for k0 in [-3i64, 0, 5] {
            let _ = reader.view_aligned(
                &Aligned {
                    level,
                    first_bucket: k0,
                    buckets_per_column: 2,
                },
                16,
            );
        }
        let _ = reader.directory(level);
    }
    for (x_min, x_max) in [(0.0, 100.0), (900.0, 5000.0), (-1e9, 1e9), (10.0, 10.5)] {
        let _ = reader.view(x_min, x_max, 20, None);
        let _ = reader.view(x_min, x_max, 20, Some(0));
        let _ = reader.snap(x_min, x_max, 20);
    }
    let _ = verify(
        &mut reader,
        &VerifyOptions {
            viewports: 2,
            seed: 1,
            ladder_base: None,
        },
    );
}

#[test]
fn truncated_files_are_rejected() {
    for file in [uniform_sample(), explicit_sample()] {
        assert!(Reader::open(file.as_slice()).is_ok());
        for len in 0..file.len() {
            // Every strict prefix lacks part of the raw y column at least.
            assert!(
                Reader::open(&file[..len]).is_err(),
                "a {len}-byte prefix of {} was accepted",
                file.len()
            );
        }
    }
    assert!(Reader::open(Vec::new()).is_err());
}

#[test]
fn wrong_magic_version_and_header_length_are_rejected() {
    let file = uniform_sample();
    for at in 0..8 {
        let mut bad = file.clone();
        bad[at] ^= 0x20;
        let message = Reader::open(bad.as_slice()).err().unwrap().to_string();
        assert!(message.contains("magic"), "{message}");
    }
    let mut bad = file.clone();
    bad[8] = 2;
    assert!(Reader::open(bad.as_slice())
        .err()
        .unwrap()
        .to_string()
        .contains("version 2"));
    for len in [0u32, 1, 17, u32::MAX, file.len() as u32] {
        let mut bad = file.clone();
        bad[12..16].copy_from_slice(&len.to_le_bytes());
        assert!(
            Reader::open(bad.as_slice()).is_err(),
            "header length {len} was accepted"
        );
    }
}

#[test]
fn every_single_byte_mutation_is_survived() {
    for file in [uniform_sample(), explicit_sample()] {
        let header_end = 16 + open(&file).header_json().len();
        let data_end = file.len().min(header_end + 3000);
        let mut bad = file.clone();
        // Every header byte, and a sample of the level and directory bytes.
        let positions = (8..header_end).chain((header_end..data_end).step_by(7));
        for at in positions {
            for flip in [0x01u8, 0x80, 0xff] {
                if at >= header_end && flip == 0x01 {
                    continue;
                }
                bad[at] ^= flip;
                poke(&bad);
                bad[at] ^= flip;
            }
        }
        assert!(bad == file);
        // Mutating a digit of a count, offset or length in the header must be noticed.
        let text = std::str::from_utf8(&file[16..header_end]).unwrap();
        for key in [
            "\"count\":",
            "\"byteLength\":",
            "\"records\":",
            "\"recordBytes\":",
        ] {
            let at = 16 + text.find(key).unwrap() + key.len();
            let mut bad = file.clone();
            bad[at] = if bad[at] == b'9' { b'8' } else { bad[at] + 1 };
            assert!(
                Reader::open(bad.as_slice()).is_err(),
                "changing {key} was accepted"
            );
        }
    }
}

/// Replace the header text with one of the same length.
fn with_header(file: &[u8], edit: impl Fn(&str) -> String) -> Vec<u8> {
    let old_len = open(file).header_json().len();
    let old = std::str::from_utf8(&file[16..16 + old_len]).unwrap();
    let mut text = edit(old);
    // Keep the length by trimming or growing the padding string in meta.
    let pad = "x".repeat(120);
    assert!(text.contains(&pad), "the edit must keep the padding string");
    let target = old_len as i64 - (text.len() as i64 - 120);
    assert!(target >= 0, "edit too long");
    text = text.replace(&pad, &"x".repeat(target as usize));
    assert_eq!(text.len(), old_len);
    let mut out = file.to_vec();
    out[16..16 + old_len].copy_from_slice(text.as_bytes());
    out
}

#[test]
fn inconsistent_headers_are_rejected_with_a_reason() {
    let uniform = uniform_sample();
    let explicit = explicit_sample();
    let cases: Vec<(&[u8], &str, &str, &str)> = vec![
        (
            &uniform,
            "\"format\":\"vzc\"",
            "\"format\":\"vzd\"",
            "format",
        ),
        (&uniform, "\"version\":1", "\"version\":2", "version"),
        (
            &uniform,
            "\"mode\":\"uniform\"",
            "\"mode\":\"squares\"",
            "mode",
        ),
        (
            &uniform,
            "\"mode\":\"uniform\"",
            "\"mode\":\"explicit\"",
            "x.dtype",
        ),
        (&uniform, "\"dtype\":\"i32\"", "\"dtype\":\"u64\"", "dtype"),
        (
            &uniform,
            "\"dtype\":\"i32\"",
            "\"dtype\":\"i16\"",
            "recordBytes",
        ),
        (
            &uniform,
            "\"recordBytes\":16",
            "\"recordBytes\":32",
            "recordBytes",
        ),
        (&uniform, "\"count\":700", "\"count\":7.5", "count"),
        (&uniform, "\"count\":700", "\"count\":-70", "count"),
        (&uniform, "\"count\":700", "\"count\":\"7\"", "count"),
        (&uniform, "\"step\":0.5", "\"step\":0", "step"),
        (&uniform, "\"step\":0.5", "\"step\":-1", "step"),
        (&uniform, "\"start\":10", "\"start\":null", "start"),
        (&uniform, "\"bucket\":384", "\"bucket\":512", "decreasing"),
        (&uniform, "\"bucket\":512", "\"bucket\":64", "records"),
        (&uniform, "\"bucket\":512", "\"bucket\":300", "records"),
        (&uniform, "\"bucket\":512", "\"bucket\":0", "bucket"),
        (&uniform, "\"bucket\":512", "\"bucket\":1.5", "integer"),
        (&uniform, "\"levels\":[", "\"levelz\":[", "levels"),
        (&uniform, "\"y\":{", "\"Y\":{", "\"y\""),
        (&uniform, "\"min\":", "\"min\":1e999,\"m\":", "y.min"),
        (&explicit, "\"origin\":", "\"0rigin\":", "origin"),
        (&explicit, "\"stride\":512", "\"stride\":0", "stride"),
        (
            &explicit,
            "\"stride\":512",
            "\"stride\":1",
            "dir.byteLength",
        ),
        (&explicit, "\"dir\":{", "\"dyr\":{", "dir"),
        (
            &explicit,
            "\"dtype\":\"f64\"",
            "\"dtype\":\"f32\"",
            "x.dtype",
        ),
        (
            &explicit,
            "\"recordBytes\":40",
            "\"recordBytes\":48",
            "recordBytes",
        ),
    ];
    for (file, from, to, needle) in cases {
        assert!(
            open(file).header_json().contains(from),
            "sample lacks {from}"
        );
        let bad = with_header(file, |text| text.replacen(from, to, 1));
        match Reader::open(bad.as_slice()) {
            Ok(_) => panic!("{from} -> {to} was accepted"),
            Err(e) => assert!(e.to_string().contains(needle), "{from} -> {to}: {e}"),
        }
    }
    // Offsets that are unaligned or outside the file.
    for file in [&uniform, &explicit] {
        let offset = open(file).header().y.offset;
        for bad_offset in [offset + 1, offset + 8, 0, 8] {
            let from = format!(
                "\"offset\":{offset},\"byteLength\":{}",
                open(file).header().y.byte_length
            );
            let to = from.replacen(&offset.to_string(), &bad_offset.to_string(), 1);
            let bad = with_header(file, |text| text.replacen(&from, &to, 1));
            assert!(
                Reader::open(bad.as_slice()).is_err(),
                "y.offset {bad_offset} was accepted"
            );
        }
    }
    // Sections that start inside the header, or overlap another section.
    for file in [&uniform, &explicit] {
        let header = open(file).header().clone();
        let y = format!(
            "\"offset\":{},\"byteLength\":{}",
            header.y.offset, header.y.byte_length
        );
        let move_y = |to: u64| {
            let moved = y.replacen(&header.y.offset.to_string(), &to.to_string(), 1);
            with_header(file, |text| text.replacen(&y, &moved, 1))
        };
        // 16 and 24 are aligned and inside the file, but inside the header.
        for inside in [16u64, 24, 64] {
            let message = Reader::open(move_y(inside).as_slice())
                .err()
                .unwrap()
                .to_string();
            assert!(
                message.contains("inside the header"),
                "y.offset {inside}: {message}"
            );
        }
        // Raw y laid over the first level, and over the middle of the last one.
        let first = &header.levels[0];
        let last = &header.levels[header.levels.len() - 1];
        for over in [first.offset, last.offset + 8] {
            let message = Reader::open(move_y(over).as_slice())
                .err()
                .unwrap()
                .to_string();
            assert!(message.contains("overlap"), "y.offset {over}: {message}");
        }
        // Two levels at the same place.
        let second = &header.levels[1];
        let from = format!(
            "\"offset\":{},\"byteLength\":{}",
            second.offset, second.byte_length
        );
        let to = from.replacen(&second.offset.to_string(), &first.offset.to_string(), 1);
        let bad = with_header(file, |text| text.replacen(&from, &to, 1));
        let message = Reader::open(bad.as_slice()).err().unwrap().to_string();
        assert!(message.contains("overlap"), "{message}");
        // byteLength that disagrees with records * recordBytes.
        let from = format!("\"byteLength\":{}", first.byte_length);
        let to = format!("\"byteLength\":{}", first.byte_length + 8);
        let bad = with_header(file, |text| text.replacen(&from, &to, 1));
        let message = Reader::open(bad.as_slice()).err().unwrap().to_string();
        assert!(
            message.contains("byteLength does not match records"),
            "{message}"
        );
    }
    // In explicit mode: raw y over raw x, a directory over its level.
    {
        let header = open(&explicit).header().clone();
        let (x_offset, x_len) = match header.x {
            vizcrush_chartfile::XInfo::Explicit {
                offset,
                byte_length,
                ..
            } => (offset, byte_length),
            _ => panic!("explicit expected"),
        };
        assert!(x_len >= 16);
        // Raw y moved back so that it starts inside raw x (it still ends
        // before the end of the file).
        let from = format!(
            "\"offset\":{},\"byteLength\":{}",
            header.y.offset, header.y.byte_length
        );
        let to = format!(
            "\"offset\":{},\"byteLength\":{}",
            x_offset + 8,
            header.y.byte_length
        );
        let bad = with_header(&explicit, |text| text.replacen(&from, &to, 1));
        let message = Reader::open(bad.as_slice()).err().unwrap().to_string();
        assert!(message.contains("raw x and raw y overlap"), "{message}");
        let level = &header.levels[0];
        let dir = level.dir.as_ref().unwrap();
        let from = format!("\"dir\":{{\"offset\":{}", dir.offset);
        let to = format!("\"dir\":{{\"offset\":{}", level.offset);
        let bad = with_header(&explicit, |text| text.replacen(&from, &to, 1));
        let message = Reader::open(bad.as_slice()).err().unwrap().to_string();
        assert!(message.contains("overlap"), "{message}");
    }
    // Not JSON at all, a byte-order mark, invalid UTF-8.
    let garbage = with_header(&uniform, |text| {
        text.replacen("{\"format\"", "[\"format\"", 1)
    });
    assert!(Reader::open(garbage.as_slice()).is_err());
    let mut bom = uniform.clone();
    bom[16..19].copy_from_slice(&[0xEF, 0xBB, 0xBF]);
    assert!(Reader::open(bom.as_slice()).is_err());
    let mut invalid = uniform.clone();
    invalid[20] = 0xFF;
    assert!(Reader::open(invalid.as_slice())
        .err()
        .unwrap()
        .to_string()
        .contains("UTF-8"));
}

#[test]
fn unknown_keys_are_ignored_everywhere() {
    for file in [uniform_sample(), explicit_sample()] {
        let edited = with_header(&file, |text| {
            text.replacen("{\"format\"", "{\"future\":[1,{\"a\":null}],\"format\"", 1)
                .replacen("\"y\":{", "\"y\":{\"unit\":\"V\",", 1)
                .replacen("{\"bucket\"", "{\"note\":true,\"bucket\"", 1)
                .replacen("\"meta\":{", "\"meta\":{\"n\":5,\"k\":\"v\",", 1)
        });
        let mut reader = Reader::open(edited.as_slice()).unwrap();
        let mut original = open(&file);
        assert_eq!(reader.header().levels, original.header().levels);
        assert_eq!(reader.header().y, original.header().y);
        // Non-string meta values are dropped, string ones kept in order.
        let meta = reader.header().meta.clone().unwrap();
        assert_eq!(meta[0], ("k".to_string(), "v".to_string()));
        assert_eq!(meta[1].0, "pad");
        let a = reader.view(0.0, 400.0, 50, None).unwrap();
        let b = original.view(0.0, 400.0, 50, None).unwrap();
        assert!(a.columns.same_as(&b.columns));
    }
}

#[test]
fn a_uniform_header_whose_last_x_overflows_is_rejected() {
    let pad = BuildOptions {
        meta: Some(vec![("pad".into(), "x".repeat(120))]),
        ..BuildOptions::default()
    };
    let file_of =
        |count: usize| uniform_file(&series(count, 4, Dtype::F64), Dtype::F64, 0.0, 1.0, &pad);
    let with_x = |file: &[u8], start: &str, step: &str| {
        let to = format!("\"start\":{start},\"step\":{step}");
        with_header(file, |text| text.replacen("\"start\":0,\"step\":1", &to, 1))
    };
    // start + (count - 1) * step, one multiply and one add in doubles.
    let last = |count: u64, start: f64, step: f64| start + (count - 1) as f64 * step;

    // Three points from -1e308 in steps of 1e308: every field is finite,
    // the last x is not.
    assert!(last(3, -1e308, 1e308).is_infinite());
    let bad = with_x(&file_of(3), "-1e308", "1e308");
    let message = Reader::open(bad.as_slice()).err().unwrap().to_string();
    assert!(message.contains("last x"), "{message}");
    assert!(message.contains("not finite"), "{message}");
    poke(&bad);
    // The same two fields with two points are a valid series: -1e308, 0.
    assert_eq!(last(2, -1e308, 1e308), 0.0);
    let good = with_x(&file_of(2), "-1e308", "1e308");
    let mut reader = Reader::open(good.as_slice()).unwrap();
    assert_eq!(reader.read_x(0, 2).unwrap(), vec![-1e308, 0.0]);
    let whole = reader.view(-1e308, 1e307, 2, None).unwrap();
    assert!(whole.x.iter().all(|x| x.is_finite()), "{:?}", whole.x);
    // The largest step there is, two points: still finite.
    let good = with_x(&file_of(2), "-1e308", "1.7976931348623157e308");
    assert!(Reader::open(good.as_slice()).is_ok());

    // The product is finite and the sum is not.
    assert!(last(3, 1e308, 4e307).is_infinite());
    let bad = with_x(&file_of(3), "1e308", "4e307");
    assert!(Reader::open(bad.as_slice()).is_err());
    // One step fewer fits.
    assert!(last(2, 1e308, 4e307).is_finite());
    assert!(Reader::open(with_x(&file_of(2), "1e308", "4e307").as_slice()).is_ok());
    // A long series: the last of 700 points decides, not the first few.
    assert!(last(700, 0.0, 2.5e305).is_finite());
    assert!(Reader::open(with_x(&file_of(700), "0", "2.5e305").as_slice()).is_ok());
    assert!(last(700, 0.0, 2.6e305).is_infinite());
    assert!(Reader::open(with_x(&file_of(700), "0", "2.6e305").as_slice()).is_err());
    // One point, or none: there is no step to take.
    assert!(Reader::open(with_x(&file_of(1), "1e308", "1e308").as_slice()).is_ok());
    assert!(Reader::open(with_x(&file_of(0), "1e308", "1e308").as_slice()).is_ok());
}

#[test]
fn corrupt_explicit_records_give_errors() {
    let file = explicit_sample();
    let header = open(&file).header().clone();
    let finest = header.levels.len() - 1;
    let level = &header.levels[finest];
    let rb = header.record_bytes as usize;
    let whole = Aligned {
        level: finest,
        first_bucket: 0,
        buckets_per_column: 1 << 40,
    };
    assert!(open(&file).view_aligned(&whole, 1).is_ok());
    // The `start` field of the second record: NaN, negative, fractional, past the end, not increasing.
    let at = level.offset as usize + rb + 16;
    for bad_start in [f64::NAN, -1.0, 2.5, 1e12, 0.0, f64::INFINITY] {
        let mut bad = file.clone();
        bad[at..at + 8].copy_from_slice(&bad_start.to_le_bytes());
        let mut reader = Reader::open(bad.as_slice()).unwrap();
        assert!(
            reader.view_aligned(&whole, 1).is_err(),
            "start {bad_start} was accepted"
        );
        let report = verify(
            &mut reader,
            &VerifyOptions {
                viewports: 0,
                seed: 1,
                ladder_base: None,
            },
        )
        .unwrap();
        assert!(!report.ok(), "verify missed start {bad_start}");
    }
    // A NaN xFirst.
    let mut bad = file.clone();
    let at = level.offset as usize + rb;
    bad[at..at + 8].copy_from_slice(&f64::NAN.to_le_bytes());
    let mut reader = Reader::open(bad.as_slice()).unwrap();
    assert!(reader.view_aligned(&whole, 1).is_err());
    poke(&bad);
}

/// An explicit f64 file whose levels have directories of many entries and
/// whose buckets are narrow (so that zoomed-out views use a level).
fn long_explicit_sample() -> (Vec<u8>, f64, f64) {
    let n = 40_000usize;
    let xs: Vec<f64> = (0..n)
        .map(|i| 1000.0 + i as f64 * 0.25 + ((i * 37) % 11) as f64 * 0.01)
        .collect();
    let options = BuildOptions {
        base: 2,
        ..BuildOptions::default()
    };
    let file = explicit_file(&xs, &series(n, 11, Dtype::F64), Dtype::F64, &options);
    (file, xs[0], xs[n - 1] + 1.0)
}

fn whole_level(level: usize) -> Aligned {
    Aligned {
        level,
        first_bucket: 0,
        buckets_per_column: 1 << 40,
    }
}

fn levels_only() -> VerifyOptions {
    VerifyOptions {
        viewports: 0,
        seed: 1,
        ladder_base: None,
    }
}

/// The reader must refuse `bad` as corrupt on the aligned view of the whole
/// level and on the zoomed-out view that used that level in the clean file,
/// and `verify` must report it.
fn assert_rejected(bad: &[u8], level: usize, range: (f64, f64), width: u64, what: &str) {
    let mut reader = Reader::open(bad).unwrap();
    let message = match reader.view_aligned(&whole_level(level), 1) {
        Err(error) => error.to_string(),
        Ok(_) => panic!("{what}: the aligned view answered"),
    };
    assert!(message.contains("corrupt file"), "{what}: {message}");
    let mut reader = Reader::open(bad).unwrap();
    let message = match reader.view(range.0, range.1, width, Some(0)) {
        Err(error) => error.to_string(),
        Ok(view) => panic!("{what}: the view answered in {:?} mode", view.mode),
    };
    assert!(message.contains("corrupt file"), "{what}: {message}");
    let report = verify(&mut Reader::open(bad).unwrap(), &levels_only()).unwrap();
    assert!(!report.ok(), "{what}: verify missed it");
    let report = verify(
        &mut Reader::open(bad).unwrap(),
        &VerifyOptions {
            viewports: 3,
            seed: 4,
            ladder_base: None,
        },
    )
    .unwrap();
    assert!(!report.ok(), "{what}: verify with viewports missed it");
    poke(bad);
}

#[test]
fn corrupt_directories_are_rejected() {
    let (file, x_min, x_max) = long_explicit_sample();
    let header = open(&file).header().clone();
    // The zoomed-out view and the level it uses in the clean file.
    let width = 2000u64;
    let clean = open(&file).view(x_min, x_max, width, Some(0)).unwrap();
    assert_eq!(clean.mode, ViewMode::Approximate);
    let level = clean.level.unwrap();
    assert!(open(&file).view_aligned(&whole_level(level), 1).is_ok());
    let dir = header.levels[level].dir.clone().unwrap();
    let entries = (dir.byte_length / 8) as usize;
    assert!(entries >= 8, "only {entries} directory entries");
    let at = |i: usize| dir.offset as usize + 8 * i;
    let read =
        |file: &[u8], i: usize| f64::from_le_bytes(file[at(i)..at(i) + 8].try_into().unwrap());
    let write = |file: &mut [u8], i: usize, v: f64| {
        file[at(i)..at(i) + 8].copy_from_slice(&v.to_le_bytes());
    };
    let values: Vec<f64> = (0..entries).map(|i| read(&file, i)).collect();
    assert!(values.windows(2).all(|pair| pair[0] < pair[1]));

    // Not nondecreasing: reversed, two neighbours swapped, one entry far off.
    let mut reversed = file.clone();
    for (i, v) in values.iter().rev().enumerate() {
        write(&mut reversed, i, *v);
    }
    let mut swapped = file.clone();
    write(&mut swapped, 3, values[4]);
    write(&mut swapped, 4, values[3]);
    let mut low = file.clone();
    write(&mut low, entries - 1, values[0] - 1.0);
    // Not finite.
    let mut nan = file.clone();
    write(&mut nan, 2, f64::NAN);
    let mut infinite = file.clone();
    write(&mut infinite, entries - 1, f64::INFINITY);
    for (bad, what) in [
        (&reversed, "reversed directory"),
        (&swapped, "two entries swapped"),
        (&low, "last entry below the first"),
        (&nan, "NaN entry"),
        (&infinite, "infinite entry"),
    ] {
        assert!(
            Reader::open(bad.as_slice())
                .unwrap()
                .directory(level)
                .is_err(),
            "{what}: the directory loaded"
        );
        assert_rejected(bad, level, (x_min, x_max), width, what);
    }

    // Still sorted, but not the xFirst of the record it indexes: the first
    // entry, an entry in the middle and the last one, moved a little.
    for i in [0, 3, entries - 1] {
        for delta in [-1e-3, 1e-3] {
            let mut bad = file.clone();
            write(&mut bad, i, values[i] + delta);
            // The directory by itself looks fine …
            assert!(Reader::open(bad.as_slice())
                .unwrap()
                .directory(level)
                .is_ok());
            // … the records it indexes give it away.
            let what = format!("entry {i} moved by {delta}");
            assert_rejected(&bad, level, (x_min, x_max), width, &what);
        }
    }
    // The same, seen from the record: its xFirst no longer matches.
    let rb = header.record_bytes as usize;
    let record = header.levels[level].offset as usize + 512 * rb;
    let mut bad = file.clone();
    let x_first = f64::from_le_bytes(bad[record..record + 8].try_into().unwrap());
    bad[record..record + 8].copy_from_slice(&(x_first - 1e-3).to_le_bytes());
    assert_rejected(
        &bad,
        level,
        (x_min, x_max),
        width,
        "xFirst of record 512 moved",
    );
    // Records out of x order, and xLast before xFirst.
    let mut bad = file.clone();
    let other = record + rb;
    let next_first = f64::from_le_bytes(bad[other..other + 8].try_into().unwrap());
    bad[record + 8..record + 16].copy_from_slice(&(next_first + 1.0).to_le_bytes());
    assert_rejected(
        &bad,
        level,
        (x_min, x_max),
        width,
        "xLast past the next xFirst",
    );
    let mut bad = file.clone();
    bad[record + 8..record + 16].copy_from_slice(&(x_first - 0.5).to_le_bytes());
    assert_rejected(&bad, level, (x_min, x_max), width, "xLast before xFirst");
}

#[test]
fn corrupt_record_values_are_rejected() {
    let n = 40_000usize;
    let (explicit, e_min, e_max) = long_explicit_sample();
    let uniform_f64 = uniform_file(
        &series(n, 12, Dtype::F64),
        Dtype::F64,
        0.0,
        1.0,
        &BuildOptions::default(),
    );
    let uniform_f32 = uniform_file(
        &series(n, 13, Dtype::F32),
        Dtype::F32,
        0.0,
        1.0,
        &BuildOptions::default(),
    );
    let uniform_i32 = uniform_file(
        &series(n, 14, Dtype::I32),
        Dtype::I32,
        0.0,
        1.0,
        &BuildOptions::default(),
    );
    let uniform_range = (0.0, n as f64);
    let cases: [(&str, &Vec<u8>, (f64, f64)); 4] = [
        ("explicit f64", &explicit, (e_min, e_max)),
        ("uniform f64", &uniform_f64, uniform_range),
        ("uniform f32", &uniform_f32, uniform_range),
        ("uniform i32", &uniform_i32, uniform_range),
    ];
    let width = 100u64;
    for (name, file, range) in cases {
        let header = open(file).header().clone();
        let dtype = header.y.dtype;
        let size = dtype.size() as usize;
        let clean = open(file).view(range.0, range.1, width, Some(0)).unwrap();
        assert_eq!(clean.mode, ViewMode::Approximate, "{name}");
        let level = clean.level.unwrap();
        let info = &header.levels[level];
        assert!(info.records > 20, "{name}");
        let skip = if name.starts_with("explicit") { 24 } else { 0 };
        // The first, last, min and max of record `r`, as doubles.
        let fields = |r: u64| -> [f64; 4] {
            let at = (info.offset + r * header.record_bytes) as usize + skip;
            let mut out = [0.0; 4];
            for (i, value) in out.iter_mut().enumerate() {
                *value = dtype.decode(&file[at + i * size..]);
            }
            out
        };
        let with_fields = |r: u64, values: [f64; 4]| -> Vec<u8> {
            let at = (info.offset + r * header.record_bytes) as usize + skip;
            let mut bytes = Vec::new();
            for v in values {
                dtype.encode(v, &mut bytes);
            }
            let mut bad = (*file).clone();
            bad[at..at + 4 * size].copy_from_slice(&bytes);
            bad
        };
        for r in [0, 7, info.records - 1] {
            let [first, last, min, max] = fields(r);
            assert!(min <= first && first <= max && min <= last && last <= max);
            let mut broken: Vec<(&str, [f64; 4])> = vec![
                ("min above max", [first, last, max + 2.0, min - 2.0]),
                ("first above max", [max + 3.0, last, min, max]),
                ("first below min", [min - 3.0, last, min, max]),
                ("last above max", [first, max + 3.0, min, max]),
                ("last below min", [first, min - 3.0, min, max]),
            ];
            if dtype == Dtype::F32 || dtype == Dtype::F64 {
                broken.extend([
                    ("NaN first", [f64::NAN, last, min, max]),
                    ("NaN last", [first, f64::NAN, min, max]),
                    ("NaN min", [first, last, f64::NAN, max]),
                    ("NaN max", [first, last, min, f64::NAN]),
                    ("infinite max", [first, last, min, f64::INFINITY]),
                    ("infinite min", [first, last, f64::NEG_INFINITY, max]),
                    (
                        "infinite first and max",
                        [f64::INFINITY, last, min, f64::INFINITY],
                    ),
                    (
                        "infinite last and min",
                        [first, f64::NEG_INFINITY, f64::NEG_INFINITY, max],
                    ),
                ]);
            }
            for (what, values) in broken {
                let bad = with_fields(r, values);
                let what = format!("{name}, record {r}: {what}");
                assert_rejected(&bad, level, range, width, &what);
            }
        }
        // The checks cost nothing extra: only records a query reads are
        // looked at, so a view elsewhere on the level still answers.
        if !name.starts_with("explicit") {
            let [first, last, min, max] = fields(0);
            let bad = with_fields(0, [first, last, max + 2.0, min - 2.0]);
            let elsewhere = Aligned {
                level,
                first_bucket: 5,
                buckets_per_column: 1,
            };
            let mut reader = Reader::open(bad.as_slice()).unwrap();
            let got = reader.view_aligned(&elsewhere, 8).unwrap();
            let want = open(file).view_aligned(&elsewhere, 8).unwrap();
            assert_eq!(got.y, want.y, "{name}");
        }
    }
}

#[test]
fn verify_notices_a_changed_record_and_a_changed_sample() {
    for file in [uniform_sample(), explicit_sample()] {
        let header = open(&file).header().clone();
        let clean = verify(
            &mut open(&file),
            &VerifyOptions {
                viewports: 5,
                seed: 9,
                ladder_base: Some(64),
            },
        )
        .unwrap();
        assert!(clean.ok(), "{:?}", clean.problems);
        // Flip a bit in the last byte of the first level section.
        let level = &header.levels[0];
        let mut bad = file.clone();
        bad[(level.offset + level.byte_length) as usize - 1] ^= 0x40;
        let report = verify(
            &mut open(&bad),
            &VerifyOptions {
                viewports: 0,
                seed: 9,
                ladder_base: Some(64),
            },
        )
        .unwrap();
        assert!(!report.ok());
        // Flip a bit in the first raw sample (the `first` of every level's first bucket).
        let mut bad = file.clone();
        bad[header.y.offset as usize + 1] ^= 0x10;
        let report = verify(
            &mut open(&bad),
            &VerifyOptions {
                viewports: 0,
                seed: 9,
                ladder_base: Some(64),
            },
        )
        .unwrap();
        assert!(!report.ok());
        // A different ladder is only a problem when the default one is required.
        let other = BuildOptions {
            base: 32,
            ..BuildOptions::default()
        };
        let based = uniform_file(&series(700, 1, Dtype::I32), Dtype::I32, 10.0, 0.5, &other);
        assert!(!verify(
            &mut open(&based),
            &VerifyOptions {
                viewports: 0,
                seed: 1,
                ladder_base: Some(64)
            }
        )
        .unwrap()
        .ok());
        assert!(verify(
            &mut open(&based),
            &VerifyOptions {
                viewports: 0,
                seed: 1,
                ladder_base: None
            }
        )
        .unwrap()
        .ok());
    }
}
