//! Regressions from review: private spill storage, the header size limit,
//! ladders over subnormal spans, and non-finite values in the raw columns.

mod common;

use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use common::{bits, encode, explicit_file, f64_bytes, open, series, uniform_file};
use vizcrush_chartfile::header::MAX_HEADER;
use vizcrush_chartfile::reference::{reference_d0, reference_explicit_ladder};
use vizcrush_chartfile::verify::{verify, VerifyOptions};
use vizcrush_chartfile::{build_explicit, build_uniform, BuildOptions, Dtype, Reader, ViewMode};

/// The smallest positive double.
const TINY: f64 = 5e-324;

fn fresh_dir(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("review-{name}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// An input column that looks into the spill root once the builder has read
/// most of it, and notes what it finds there and how it is protected.
struct Spy {
    inner: Cursor<Vec<u8>>,
    after: u64,
    root: PathBuf,
    /// (path relative to the root, permission bits)
    seen: Vec<(String, u32)>,
}

impl Spy {
    fn new(bytes: Vec<u8>, root: &Path) -> Spy {
        let after = bytes.len() as u64 * 3 / 4;
        Spy {
            inner: Cursor::new(bytes),
            after,
            root: root.to_path_buf(),
            seen: Vec::new(),
        }
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::symlink_metadata(path)
            .unwrap()
            .permissions()
            .mode()
            & 0o7777
    }

    #[cfg(not(unix))]
    fn mode(_path: &Path) -> u32 {
        0
    }

    fn look(&mut self) {
        for name in entries(&self.root) {
            let dir = self.root.join(&name);
            self.seen.push((name.clone(), Spy::mode(&dir)));
            for file in entries(&dir) {
                self.seen
                    .push((format!("{name}/{file}"), Spy::mode(&dir.join(&file))));
            }
        }
    }
}

impl Read for Spy {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        // Look on every read that reaches the last quarter until something
        // is there (the first such read may come before anything spills).
        if self.seen.is_empty() && self.inner.position() + buf.len() as u64 >= self.after {
            self.look();
        }
        self.inner.read(buf)
    }
}

impl Seek for Spy {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.inner.seek(pos)
    }
}

fn assert_private(seen: &[(String, u32)]) {
    let dirs: Vec<_> = seen
        .iter()
        .filter(|(name, _)| !name.contains('/'))
        .collect();
    let files: Vec<_> = seen.iter().filter(|(name, _)| name.contains('/')).collect();
    assert_eq!(dirs.len(), 1, "{seen:?}");
    assert!(dirs[0].0.starts_with(".vzc-spill-"), "{seen:?}");
    assert!(!files.is_empty(), "nothing had spilled: {seen:?}");
    #[cfg(unix)]
    {
        assert_eq!(dirs[0].1, 0o700, "{seen:?}");
        for (name, mode) in files {
            assert_eq!(*mode, 0o600, "{name}");
        }
    }
}

#[test]
fn spill_storage_is_private_and_removed_on_success_and_on_error() {
    let n = 200_000usize;
    // Success, uniform mode.
    let root = fresh_dir("spill-uniform");
    let options = BuildOptions {
        temp_dir: Some(root.clone()),
        spill_bytes: 1024,
        ..BuildOptions::default()
    };
    let ys = series(n, 5, Dtype::I32);
    let mut y = Spy::new(encode(&ys, Dtype::I32), &root);
    let mut out = Vec::new();
    build_uniform(&mut y, Dtype::I32, 0.0, 1.0, &options, &mut out).unwrap();
    assert_private(&y.seen);
    assert_eq!(entries(&root), Vec::<String>::new());
    // The spilled levels are the ones a build in memory writes.
    assert!(out == uniform_file(&ys, Dtype::I32, 0.0, 1.0, &BuildOptions::default()));

    // Success, explicit mode.
    let root = fresh_dir("spill-explicit");
    let options = BuildOptions {
        temp_dir: Some(root.clone()),
        spill_bytes: 1024,
        ..BuildOptions::default()
    };
    let xs: Vec<f64> = (0..n).map(|i| i as f64 * 0.5).collect();
    let mut y = Spy::new(encode(&ys, Dtype::I32), &root);
    let mut out = Vec::new();
    build_explicit(
        &mut Cursor::new(f64_bytes(&xs)),
        &mut y,
        Dtype::I32,
        &options,
        &mut out,
    )
    .unwrap();
    assert_private(&y.seen);
    assert_eq!(entries(&root), Vec::<String>::new());
    assert!(out == explicit_file(&xs, &ys, Dtype::I32, &BuildOptions::default()));

    // Failure after levels have spilled: a NaN near the end of a column
    // long enough to be read in several pieces.
    let n = 700_000usize;
    let root = fresh_dir("spill-error");
    let options = BuildOptions {
        temp_dir: Some(root.clone()),
        spill_bytes: 1024,
        ..BuildOptions::default()
    };
    let mut ys = series(n, 6, Dtype::F32);
    ys[n - 10] = f64::NAN;
    let mut y = Spy::new(encode(&ys, Dtype::F32), &root);
    let mut out = Vec::new();
    let error = build_uniform(&mut y, Dtype::F32, 0.0, 1.0, &options, &mut out).unwrap_err();
    assert!(error.to_string().contains("not finite"), "{error}");
    assert_private(&y.seen);
    assert_eq!(entries(&root), Vec::<String>::new());
    assert!(out.is_empty());
}

#[test]
fn the_header_is_at_most_64_mib() {
    let max = MAX_HEADER as usize;
    assert_eq!(max, 64 << 20);
    let ys = series(300, 2, Dtype::I16);
    let build = |value_len: usize| {
        let options = BuildOptions {
            meta: Some(vec![("note".into(), "m".repeat(value_len))]),
            ..BuildOptions::default()
        };
        let mut out = Vec::new();
        let result = build_uniform(
            &mut Cursor::new(encode(&ys, Dtype::I16)),
            Dtype::I16,
            0.0,
            1.0,
            &options,
            &mut out,
        );
        (result, out)
    };
    // Find the metadata that makes the header exactly 64 MiB long (the
    // offsets in the header grow with it, so home in on it).
    // Start a little short: the first guess ignores the longer offsets.
    let (small, _) = build(100);
    let mut value_len = max - (small.unwrap().header_json.len() - 100) - 64;
    let mut exact = None;
    for _ in 0..4 {
        let (result, out) = build(value_len);
        let header_len = result.unwrap().header_json.len();
        if header_len == max {
            exact = Some(out);
            break;
        }
        value_len = value_len + max - header_len;
    }
    // At the limit: built, and the reader takes it.
    let file = exact.expect("a header of exactly 64 MiB");
    let reader = Reader::open(file.as_slice()).unwrap();
    assert_eq!(reader.header().count, 300);
    drop(reader);
    drop(file);
    // One byte more: refused, with nothing written.
    let (result, out) = build(value_len + 1);
    let message = result.unwrap_err().to_string();
    assert!(message.contains("64 MiB"), "{message}");
    assert!(out.is_empty(), "{} bytes were written", out.len());
    // Metadata that is too long by itself is refused before the input is read.
    let (result, out) = build(max + 1);
    assert!(result.unwrap_err().to_string().contains("64 MiB"));
    assert!(out.is_empty());
    let options = BuildOptions {
        meta: Some(vec![("k".repeat(max), "v".into())]),
        ..BuildOptions::default()
    };
    let mut out = Vec::new();
    let result = build_explicit(
        &mut Cursor::new(f64_bytes(&[1.0, 2.0])),
        &mut Cursor::new(encode(&[1.0, 2.0], Dtype::F64)),
        Dtype::F64,
        &options,
        &mut out,
    );
    assert!(result.unwrap_err().to_string().contains("64 MiB"));
    assert!(out.is_empty());
}

/// Build an explicit f64 file from `xs` (in units of the smallest double),
/// check the reader and `verify` accept it, and return its level widths in
/// the same units, coarsest first.
fn tiny_ladder(units: &[u64], base: u64) -> Vec<f64> {
    let xs: Vec<f64> = units.iter().map(|u| *u as f64 * TINY).collect();
    let ys: Vec<f64> = (0..xs.len()).map(|i| ((i * 7) % 13) as f64).collect();
    let options = BuildOptions {
        base,
        ..BuildOptions::default()
    };
    let file = explicit_file(&xs, &ys, Dtype::F64, &options);
    let mut reader = match Reader::open(file.as_slice()) {
        Ok(reader) => reader,
        Err(error) => panic!("the reader rejects the built file: {error}"),
    };
    let widths: Vec<f64> = reader.header().levels.iter().map(|l| l.bucket).collect();
    assert!(
        widths.windows(2).all(|pair| pair[0] > pair[1]),
        "{widths:?}"
    );
    assert_eq!(bits(&widths), bits(&reference_explicit_ladder(&xs, base)));
    let report = verify(
        &mut reader,
        &VerifyOptions {
            viewports: 40,
            seed: 3,
            ladder_base: Some(base),
        },
    )
    .unwrap();
    assert!(report.ok(), "{:?}", report.problems);
    widths.iter().map(|w| w / TINY).collect()
}

#[test]
fn two_widths_that_round_to_the_same_double_are_one_level() {
    // 127 zeros and one point at twice the smallest double: D0 is the
    // smallest double, 1.5 * D0 rounds to 2 * D0, and so does the second
    // width of the first chain. The width is kept once.
    let mut units = vec![0u64; 127];
    units.push(2);
    assert_eq!(tiny_ladder(&units, 64), vec![2.0, 1.0]);
    // A longer ladder on the smallest double: points at 0 … 7 units with a
    // limit of 256 / 32 = 8 buckets. D0 is one unit, the first chain is 1, 2
    // and 4 units, and the second chain (2, 4) repeats it entirely.
    let units: Vec<u64> = (0..256).map(|i| (i / 32) as u64).collect();
    assert_eq!(tiny_ladder(&units, 32), vec![4.0, 2.0, 1.0]);
    // Nothing collides one step up: points at 0, 3, 6 and 9 units give
    // D0 = 2 units and 1.5 * D0 = 3 units.
    let units: Vec<u64> = (0..256).map(|i| (i / 64) as u64 * 3).collect();
    assert_eq!(tiny_ladder(&units, 64), vec![8.0, 6.0, 4.0, 3.0, 2.0]);
}

#[test]
fn the_search_for_p_stops_at_the_first_width_that_fails() {
    // 256 points at 0, 2, 3, 8, 9 and 12 times the smallest double, limit
    // ceil(256 / 64) = 4 buckets. span / 2^p for p = 1, 2, 3, 4 is 6, 3, 2
    // and 1 units (1.5 and 0.75 round), with 3, 5, 4 and 6 non-empty
    // buckets, and span / 2^5 rounds to zero. The count is not monotonic
    // here, and the rule does not look past the first failure: P = 1,
    // D0 = 6 units, not the 2 units of p = 3 that would also fit.
    let places = [0u64, 2, 3, 8, 9, 12];
    let units: Vec<u64> = (0..256).map(|i| places[i * 6 / 256]).collect();
    let xs: Vec<f64> = units.iter().map(|u| *u as f64 * TINY).collect();
    assert_eq!(reference_d0(&xs, 64), Some(6.0 * TINY));
    assert_eq!(tiny_ladder(&units, 64), vec![12.0, 9.0, 6.0]);

    // A width that rounds to zero fails, and ends the search.
    // Span of one unit: span / 2 is zero, so there is no P and no level.
    let units: Vec<u64> = (0..200).map(|i| u64::from(i >= 100)).collect();
    assert_eq!(tiny_ladder(&units, 64), Vec::<f64>::new());
    // Span of four units, points at both ends: p = 1 and p = 2 give two
    // buckets each, p = 3 is zero. P = 2, and the smallest p with as many
    // buckets is 1: D0 = 2 units.
    let units: Vec<u64> = (0..256).map(|i| if i < 128 { 0 } else { 4 }).collect();
    let xs: Vec<f64> = units.iter().map(|u| *u as f64 * TINY).collect();
    assert_eq!(reference_d0(&xs, 64), Some(2.0 * TINY));
    assert_eq!(tiny_ladder(&units, 64), vec![4.0, 3.0, 2.0]);
    // With base 2 the limit is generous and only the zero width stops the
    // search: every positive width was tried.
    let units: Vec<u64> = (0..64).map(|i| (i / 4) as u64).collect();
    let xs: Vec<f64> = units.iter().map(|u| *u as f64 * TINY).collect();
    assert_eq!(reference_d0(&xs, 2), Some(TINY));
}

fn poke_f64(file: &mut [u8], offset: u64, value: f64) {
    let at = offset as usize;
    file[at..at + 8].copy_from_slice(&value.to_le_bytes());
}

fn rejection<T>(result: vizcrush_chartfile::Result<T>, what: &str) -> String {
    match result {
        Err(error) => {
            let message = error.to_string();
            assert!(message.contains("corrupt file"), "{what}: {message}");
            message
        }
        Ok(_) => panic!("{what}: answered"),
    }
}

#[test]
fn non_finite_values_in_the_raw_columns_are_rejected() {
    // Two points, no levels, the first sample replaced by NaN: the header
    // extremes are still finite, so the file opens.
    let clean = uniform_file(&[1.0, 2.0], Dtype::F64, 0.0, 1.0, &BuildOptions::default());
    assert!(open(&clean).header().levels.is_empty());
    assert_eq!(
        open(&clean).view(0.0, 2.0, 1, None).unwrap().mode,
        ViewMode::Raw
    );
    let y_offset = open(&clean).header().y.offset;
    for bad_value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let mut bad = clean.clone();
        poke_f64(&mut bad, y_offset, bad_value);
        let message = rejection(open(&bad).view(0.0, 2.0, 1, None), "two points");
        assert!(message.contains("y[0]"), "{message}");
        rejection(open(&bad).read_y(0, 2), "read_y");
        // The other sample alone is still readable.
        assert_eq!(open(&bad).read_y(1, 2).unwrap(), vec![2.0]);
        let report = verify(&mut open(&bad), &VerifyOptions::default()).unwrap();
        assert!(!report.ok());
    }

    // Files with levels, in both modes and both float types: raw views that
    // cover the damaged sample are refused, others still answer.
    let n = 5000usize;
    let xs: Vec<f64> = (0..n).map(|i| 100.0 + i as f64).collect();
    for dtype in [Dtype::F32, Dtype::F64] {
        let ys = series(n, 8, dtype);
        let uniform = uniform_file(&ys, dtype, 100.0, 1.0, &BuildOptions::default());
        let explicit = explicit_file(&xs, &ys, dtype, &BuildOptions::default());
        for (name, clean) in [("uniform", &uniform), ("explicit", &explicit)] {
            let header = open(clean).header().clone();
            assert!(!header.levels.is_empty());
            let size = dtype.size();
            for bad_value in [f64::NAN, f64::INFINITY] {
                let what = format!("{name} {dtype} {bad_value}");
                let mut bad = (*clean).clone();
                let at = (header.y.offset + 1234 * size) as usize;
                let mut bytes = Vec::new();
                dtype.encode(bad_value, &mut bytes);
                bad[at..at + bytes.len()].copy_from_slice(&bytes);
                // x = 1334 is point 1234.
                let message = rejection(open(&bad).view(1330.0, 1340.0, 5, None), &what);
                assert!(message.contains("y[1234]"), "{what}: {message}");
                let elsewhere = open(&bad).view(2000.0, 2040.0, 5, None).unwrap();
                assert_eq!(elsewhere.mode, ViewMode::Raw, "{what}");
                let want = open(clean).view(2000.0, 2040.0, 5, None).unwrap();
                assert_eq!(bits(&elsewhere.y), bits(&want.y), "{what}");
                let report = verify(
                    &mut open(&bad),
                    &VerifyOptions {
                        viewports: 5,
                        seed: 2,
                        ladder_base: Some(64),
                    },
                )
                .unwrap();
                assert!(!report.ok(), "{what}: verify missed it");
            }
        }
        // A damaged x in explicit mode: in a raw view, and where the search
        // for the viewport's first point lands.
        let header = open(&explicit).header().clone();
        let x_offset = match header.x {
            vizcrush_chartfile::XInfo::Explicit { offset, .. } => offset,
            _ => panic!("explicit expected"),
        };
        for bad_value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut bad = explicit.clone();
            poke_f64(&mut bad, x_offset + 8 * 1234, bad_value);
            let what = format!("explicit {dtype} x {bad_value}");
            let message = rejection(open(&bad).view(1330.0, 1340.0, 5, None), &what);
            assert!(message.contains("x[1234]"), "{what}: {message}");
            let report = verify(&mut open(&bad), &VerifyOptions::default()).unwrap();
            assert!(!report.ok(), "{what}: verify missed it");
            // The midpoint of the column is the first value the search reads.
            let mut bad = explicit.clone();
            poke_f64(&mut bad, x_offset + 8 * (n as u64 / 2), bad_value);
            rejection(open(&bad).view(1330.0, 1340.0, 5, None), &what);
        }
    }
}
