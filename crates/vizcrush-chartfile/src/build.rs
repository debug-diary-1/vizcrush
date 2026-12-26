//! Streaming builder: one pass over `y` (two over `x` in explicit mode) with
//! bounded memory, then header, levels and a straight copy of the raw columns.
//!
//! Every ladder size is updated as the samples stream by. In uniform mode the
//! samples are first reduced to units of `base / 2` samples; the `base * 2^j`
//! sizes are pairs of units merged upwards and the `(3 * base / 2) * 2^j` sizes
//! are triples of units merged upwards. In explicit mode the same two chains
//! are driven by bucket indices: the index at width `D * 2^j` is the index at
//! width `D` shifted right by `j`, because scaling a divisor by a power of two
//! scales the IEEE quotient exactly.
//!
//! Finished records go to a per-level buffer that spills to a temporary file
//! once it grows, so resident memory does not depend on the input size.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use crate::dtype::{Dtype, Sample};
use crate::error::{invalid, Error, Result};
use crate::header::{
    align8, record_bytes, DirInfo, Header, LevelInfo, Mode, XInfo, YInfo, DIR_STRIDE, MAGIC,
    MAX_HEADER, MAX_SAFE, VERSION,
};
use crate::scratch::PrivateDir;

/// Builder settings.
#[derive(Clone, Debug)]
pub struct BuildOptions {
    /// Ladder base `B` (spec §2.3): an even integer from 2 to 2^20.
    pub base: u64,
    /// Header `meta`, in the order to write it. `None` omits the member.
    pub meta: Option<Vec<(String, String)>>,
    /// Where spill files go. Defaults to the system temporary directory.
    pub temp_dir: Option<PathBuf>,
    /// A level is kept in memory until it holds this many bytes.
    pub spill_bytes: usize,
}

impl Default for BuildOptions {
    fn default() -> Self {
        BuildOptions {
            base: 64,
            meta: None,
            temp_dir: None,
            spill_bytes: 256 * 1024,
        }
    }
}

/// What a build produced.
#[derive(Clone, Debug)]
pub struct BuildSummary {
    pub header: Header,
    pub header_json: String,
    /// Total file size.
    pub file_bytes: u64,
    /// Bytes of level records plus directories.
    pub index_bytes: u64,
}

const READ_CHUNK: usize = 1 << 20;
/// Largest ladder base the builder accepts.
pub const MAX_BASE: u64 = 1 << 20;

// ---------------------------------------------------------------------------
// Spill storage
// ---------------------------------------------------------------------------

/// Private directory for spill files, created when the first level
/// outgrows memory and removed on drop, on success and on error alike.
struct SpillDir {
    /// Where to create it; `None` is the system temporary directory, looked
    /// up only when something spills (a platform without one can still
    /// build what fits in memory).
    root: Option<PathBuf>,
    dir: Option<PrivateDir>,
    next: u32,
}

impl SpillDir {
    fn new(root: Option<&Path>) -> SpillDir {
        SpillDir {
            root: root.map(Path::to_path_buf),
            dir: None,
            next: 0,
        }
    }

    fn create_file(&mut self) -> io::Result<File> {
        let dir = match self.dir.take() {
            Some(dir) => dir,
            None => {
                let root = self.root.clone().unwrap_or_else(std::env::temp_dir);
                PrivateDir::create(&root, "spill")?
            }
        };
        let file = dir.create_file(&format!("level-{}.bin", self.next));
        self.dir = Some(dir);
        self.next += 1;
        file
    }
}

/// Bytes of one level: in memory while small, in a file once large.
struct Spill {
    buf: Vec<u8>,
    file: Option<File>,
    bytes: u64,
}

impl Spill {
    fn new() -> Spill {
        Spill {
            buf: Vec::new(),
            file: None,
            bytes: 0,
        }
    }

    /// Move the buffer to disk when it has reached `limit`.
    fn relieve(&mut self, limit: usize, dir: &mut SpillDir) -> io::Result<()> {
        if self.buf.len() < limit {
            return Ok(());
        }
        if self.file.is_none() {
            self.file = Some(dir.create_file()?);
        }
        if let Some(file) = &mut self.file {
            file.write_all(&self.buf)?;
        }
        self.bytes += self.buf.len() as u64;
        self.buf.clear();
        Ok(())
    }

    fn len(&self) -> u64 {
        self.bytes + self.buf.len() as u64
    }

    fn copy_to<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        if let Some(file) = &mut self.file {
            file.seek(SeekFrom::Start(0))?;
            let copied = io::copy(file, out)?;
            if copied != self.bytes {
                return Err(io::Error::other("spill file changed size"));
            }
        }
        out.write_all(&self.buf)
    }
}

/// A finished level waiting to be written.
struct BuiltLevel {
    bucket: f64,
    records: u64,
    spill: Spill,
    dir: Option<Vec<f64>>,
}

// ---------------------------------------------------------------------------
// Uniform mode
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::is_array_index;

    #[test]
    fn array_index_keys_are_recognised() {
        for key in ["0", "7", "12", "4294967294"] {
            assert!(is_array_index(key), "{key}");
        }
        for key in [
            "",
            "00",
            "012",
            "-1",
            "1.5",
            "4294967295",
            "99999999999",
            "1e3",
            "a1",
            " 1",
            "name",
        ] {
            assert!(!is_array_index(key), "{key}");
        }
    }
}

#[derive(Clone, Copy)]
struct Rec<T> {
    first: T,
    last: T,
    min: T,
    max: T,
}

struct ULevel<T> {
    bucket: u64,
    /// Children merged into `pending` so far, and how many complete a record.
    have: u32,
    need: u32,
    pending: Rec<T>,
    records: u64,
    spill: Spill,
}

impl<T: Sample> ULevel<T> {
    #[inline]
    fn emit(&mut self) {
        let r = self.pending;
        r.first.put_le(&mut self.spill.buf);
        r.last.put_le(&mut self.spill.buf);
        r.min.put_le(&mut self.spill.buf);
        r.max.put_le(&mut self.spill.buf);
        self.records += 1;
        self.have = 0;
    }
}

/// One doubling chain of uniform levels, finest first.
struct UChain<T> {
    levels: Vec<ULevel<T>>,
}

impl<T: Sample> UChain<T> {
    /// Levels `first * 2^j` that have at least two buckets (`size < n`).
    fn new(first: u64, first_need: u32, n: u64, zero: T) -> UChain<T> {
        let mut levels = Vec::new();
        let mut bucket = first;
        let mut need = first_need;
        while bucket < n {
            let pending = Rec {
                first: zero,
                last: zero,
                min: zero,
                max: zero,
            };
            levels.push(ULevel {
                bucket,
                have: 0,
                need,
                pending,
                records: 0,
                spill: Spill::new(),
            });
            need = 2;
            bucket = match bucket.checked_mul(2) {
                Some(b) => b,
                None => break,
            };
        }
        UChain { levels }
    }

    /// Feed a finished child record into level `from` and ripple upwards.
    #[inline]
    fn push(&mut self, from: usize, rec: Rec<T>) {
        let mut rec = rec;
        for level in self.levels[from..].iter_mut() {
            if level.have == 0 {
                level.pending = rec;
            } else {
                // Strict comparisons: of equal values the earlier one stays.
                level.pending.last = rec.last;
                if rec.min < level.pending.min {
                    level.pending.min = rec.min;
                }
                if rec.max > level.pending.max {
                    level.pending.max = rec.max;
                }
            }
            level.have += 1;
            if level.have < level.need {
                return;
            }
            level.emit();
            rec = level.pending;
        }
    }

    /// Emit every partial bucket, finest first.
    fn finish(&mut self) {
        for i in 0..self.levels.len() {
            if self.levels[i].have > 0 {
                self.levels[i].emit();
                let rec = self.levels[i].pending;
                self.push(i + 1, rec);
            }
        }
    }

    fn relieve(&mut self, limit: usize, dir: &mut SpillDir) -> io::Result<()> {
        for level in &mut self.levels {
            level.spill.relieve(limit, dir)?;
        }
        Ok(())
    }
}

fn stream_len<S: Seek>(s: &mut S) -> io::Result<u64> {
    let len = s.seek(SeekFrom::End(0))?;
    s.seek(SeekFrom::Start(0))?;
    Ok(len)
}

fn column_count<S: Seek>(s: &mut S, size: u64, what: &str) -> Result<u64> {
    let len = stream_len(s)?;
    if len % size != 0 {
        return invalid(format!(
            "{what}: {len} bytes is not a whole number of {size}-byte values"
        ));
    }
    let n = len / size;
    if n >= MAX_SAFE {
        return invalid(format!("{what}: too many values"));
    }
    Ok(n)
}

/// True for the canonical decimal form of an integer in `0..=4294967294`
/// (an ECMAScript array index): such keys sort first in a JavaScript object.
fn is_array_index(key: &str) -> bool {
    let canonical = !key.is_empty()
        && key.len() <= 10
        && key.bytes().all(|b| b.is_ascii_digit())
        && (key == "0" || !key.starts_with('0'));
    canonical
        && key
            .parse::<u64>()
            .map(|v| v <= 4_294_967_294)
            .unwrap_or(false)
}

/// The ladder base is an even integer from 2 to 2^20 in both modes (§2.3).
fn check_base(base: u64) -> Result<()> {
    if base < 2 || !base.is_multiple_of(2) || base > MAX_BASE {
        return invalid(format!(
            "the ladder base must be an even integer from 2 to {MAX_BASE}"
        ));
    }
    Ok(())
}

/// "The header is at most 64 MiB; a writer refuses metadata that would make
/// it larger" (§2.3).
fn header_too_long<T>() -> Result<T> {
    invalid("the header would be longer than 64 MiB (the format's limit): shorten the metadata")
}

fn check_meta(meta: &Option<Vec<(String, String)>>) -> Result<()> {
    if let Some(entries) = meta {
        // Refuse hopeless metadata before reading any input: the header
        // holds every key and value at least once. The exact check is made
        // on the finished header, before the first byte is written.
        let text: u64 = entries
            .iter()
            .map(|(key, value)| (key.len() + value.len()) as u64)
            .sum();
        if text > MAX_HEADER {
            return header_too_long();
        }
        for (i, (key, _)) in entries.iter().enumerate() {
            if entries[..i].iter().any(|(k, _)| k == key) {
                return invalid(format!("meta key {key:?} is given twice"));
            }
            if is_array_index(key) {
                return invalid(format!(
                    "meta key {key:?} is an array index; a JavaScript object cannot keep its position, so the format forbids it"
                ));
            }
        }
    }
    Ok(())
}

struct UniformLevels<T> {
    levels: Vec<BuiltLevel>,
    min: T,
    max: T,
}

// `T::SIZE` is an associated constant of a generic type, which `as_chunks` cannot take.
#[allow(clippy::chunks_exact_to_as_chunks)]
fn uniform_levels<T: Sample, R: Read>(
    y: &mut R,
    n: u64,
    base: u64,
    zero: T,
    options: &BuildOptions,
    spill_dir: &mut SpillDir,
) -> Result<UniformLevels<T>> {
    let unit = (base / 2) as usize;
    let unit_bytes = unit * T::SIZE;
    let mut chain_a = UChain::<T>::new(base, 2, n, zero);
    let mut chain_b = UChain::<T>::new(base / 2 * 3, 3, n, zero);

    let chunk_len = (READ_CHUNK / unit_bytes).max(1) * unit_bytes;
    let mut buf = vec![0u8; chunk_len];
    let mut remaining = n * T::SIZE as u64;
    let mut done = 0u64;
    let mut global: Option<(T, T)> = None;

    while remaining > 0 {
        let take = remaining.min(chunk_len as u64) as usize;
        y.read_exact(&mut buf[..take])?;
        remaining -= take as u64;
        for block in buf[..take].chunks(unit_bytes) {
            let first = T::read_le(block);
            let last = T::read_le(&block[block.len() - T::SIZE..]);
            let mut min = first;
            let mut max = first;
            let mut finite = true;
            for raw in block.chunks_exact(T::SIZE) {
                let v = T::read_le(raw);
                finite &= v.finite();
                if v < min {
                    min = v;
                }
                if v > max {
                    max = v;
                }
            }
            if !finite {
                let at = block
                    .chunks_exact(T::SIZE)
                    .position(|raw| !T::read_le(raw).finite())
                    .unwrap_or(0);
                return invalid(format!("y[{}] is not finite", done + at as u64));
            }
            done += (block.len() / T::SIZE) as u64;
            global = Some(match global {
                None => (min, max),
                Some((gmin, gmax)) => (
                    if min < gmin { min } else { gmin },
                    if max > gmax { max } else { gmax },
                ),
            });
            let rec = Rec {
                first,
                last,
                min,
                max,
            };
            chain_a.push(0, rec);
            chain_b.push(0, rec);
        }
        chain_a.relieve(options.spill_bytes, spill_dir)?;
        chain_b.relieve(options.spill_bytes, spill_dir)?;
    }
    chain_a.finish();
    chain_b.finish();

    let mut levels = Vec::new();
    for level in chain_a.levels.into_iter().chain(chain_b.levels) {
        if level.records != n.div_ceil(level.bucket) {
            return Err(Error::Io(io::Error::other(
                "internal error: level record count is off",
            )));
        }
        levels.push(BuiltLevel {
            bucket: level.bucket as f64,
            records: level.records,
            spill: level.spill,
            dir: None,
        });
    }
    levels.sort_by(|a, b| b.bucket.total_cmp(&a.bucket));
    let (min, max) = global.unwrap_or((zero, zero));
    Ok(UniformLevels { levels, min, max })
}

/// Build a uniform-mode chart file from a headerless little-endian `y` column.
///
/// `y` is read once from the start to build the levels and once more to copy
/// the raw column; `out` is written strictly front to back.
pub fn build_uniform<R: Read + Seek, W: Write>(
    y: &mut R,
    dtype: Dtype,
    start: f64,
    step: f64,
    options: &BuildOptions,
    out: &mut W,
) -> Result<BuildSummary> {
    check_base(options.base)?;
    if !start.is_finite() || !step.is_finite() || step <= 0.0 {
        return invalid("start and step must be finite and step must be positive");
    }
    check_meta(&options.meta)?;
    let n = column_count(y, dtype.size(), "y column")?;
    if n > 0 && !(start + (n - 1) as f64 * step).is_finite() {
        return invalid("the last x value overflows a double");
    }
    let mut spill_dir = SpillDir::new(options.temp_dir.as_deref());
    let base = options.base;
    let (mut levels, min, max) = match dtype {
        Dtype::I16 => {
            let r = uniform_levels::<i16, R>(y, n, base, 0, options, &mut spill_dir)?;
            (r.levels, r.min.to_f64(), r.max.to_f64())
        }
        Dtype::I32 => {
            let r = uniform_levels::<i32, R>(y, n, base, 0, options, &mut spill_dir)?;
            (r.levels, r.min.to_f64(), r.max.to_f64())
        }
        Dtype::F32 => {
            let r = uniform_levels::<f32, R>(y, n, base, 0.0, options, &mut spill_dir)?;
            (r.levels, r.min.to_f64(), r.max.to_f64())
        }
        Dtype::F64 => {
            let r = uniform_levels::<f64, R>(y, n, base, 0.0, options, &mut spill_dir)?;
            (r.levels, r.min, r.max)
        }
    };
    let mut header = Header {
        mode: Mode::Uniform,
        count: n,
        x: XInfo::Uniform { start, step },
        origin: None,
        y: YInfo {
            dtype,
            min,
            max,
            offset: 0,
            byte_length: n * dtype.size(),
        },
        record_bytes: record_bytes(Mode::Uniform, dtype),
        levels: Vec::new(),
        meta: options.meta.clone(),
    };
    write_file(out, &mut header, &mut levels, None::<&mut R>, y)
}

// ---------------------------------------------------------------------------
// Explicit mode
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct XRec<T> {
    x_first: f64,
    x_last: f64,
    start: u64,
    first: T,
    last: T,
    min: T,
    max: T,
}

struct XLevel<T> {
    bucket: f64,
    /// Bucket index of `pending`.
    idx: u64,
    have: bool,
    pending: XRec<T>,
    records: u64,
    spill: Spill,
    dir: Vec<f64>,
    padding: usize,
}

impl<T: Sample> XLevel<T> {
    fn emit(&mut self) {
        let r = self.pending;
        let buf = &mut self.spill.buf;
        buf.extend_from_slice(&r.x_first.to_le_bytes());
        buf.extend_from_slice(&r.x_last.to_le_bytes());
        buf.extend_from_slice(&(r.start as f64).to_le_bytes());
        r.first.put_le(buf);
        r.last.put_le(buf);
        r.min.put_le(buf);
        r.max.put_le(buf);
        buf.resize(buf.len() + self.padding, 0);
        if self.records.is_multiple_of(DIR_STRIDE) {
            self.dir.push(r.x_first);
        }
        self.records += 1;
    }
}

/// One doubling chain of explicit levels, finest first.
struct XChain<T> {
    levels: Vec<XLevel<T>>,
}

impl<T: Sample> XChain<T> {
    /// Widths `first * 2^j`, up to and including the first one wider than `span`.
    fn new(first: f64, span: f64, zero: T) -> XChain<T> {
        let padding = (record_bytes(Mode::Explicit, T::DTYPE) - 24 - 4 * T::SIZE as u64) as usize;
        let mut levels = Vec::new();
        let mut bucket = first;
        while bucket.is_finite() && bucket > 0.0 {
            let pending = XRec {
                x_first: 0.0,
                x_last: 0.0,
                start: 0,
                first: zero,
                last: zero,
                min: zero,
                max: zero,
            };
            levels.push(XLevel {
                bucket,
                idx: 0,
                have: false,
                pending,
                records: 0,
                spill: Spill::new(),
                dir: Vec::new(),
                padding,
            });
            if bucket > span {
                break;
            }
            bucket *= 2.0;
        }
        XChain { levels }
    }

    /// Add point `i` whose bucket index at the finest width is `k`.
    #[inline(always)]
    fn point(&mut self, k: u64, x: f64, i: u64, y: T) {
        let finest = &mut self.levels[0];
        if finest.have && finest.idx == k {
            finest.pending.x_last = x;
            finest.pending.last = y;
            if y < finest.pending.min {
                finest.pending.min = y;
            }
            if y > finest.pending.max {
                finest.pending.max = y;
            }
        } else {
            self.roll(k, x, i, y);
        }
    }

    /// The finest bucket changed: close it and start a new one.
    fn roll(&mut self, k: u64, x: f64, i: u64, y: T) {
        if self.levels[0].have {
            self.levels[0].emit();
            let rec = self.levels[0].pending;
            let idx = self.levels[0].idx;
            self.offer(1, idx >> 1, rec);
        }
        let finest = &mut self.levels[0];
        finest.pending = XRec {
            x_first: x,
            x_last: x,
            start: i,
            first: y,
            last: y,
            min: y,
            max: y,
        };
        finest.idx = k;
        finest.have = true;
    }

    /// Hand a finished child record (parent bucket index `idx`) to level `from`.
    fn offer(&mut self, from: usize, idx: u64, rec: XRec<T>) {
        let mut idx = idx;
        let mut rec = rec;
        for level in self.levels[from..].iter_mut() {
            if !level.have {
                level.pending = rec;
                level.idx = idx;
                level.have = true;
                return;
            }
            if level.idx == idx {
                level.pending.x_last = rec.x_last;
                level.pending.last = rec.last;
                if rec.min < level.pending.min {
                    level.pending.min = rec.min;
                }
                if rec.max > level.pending.max {
                    level.pending.max = rec.max;
                }
                return;
            }
            // The parent bucket changed too: close it and keep rippling up.
            level.emit();
            let closed = level.pending;
            let closed_idx = level.idx;
            level.pending = rec;
            level.idx = idx;
            rec = closed;
            idx = closed_idx >> 1;
        }
    }

    fn finish(&mut self) {
        for i in 0..self.levels.len() {
            if self.levels[i].have {
                self.levels[i].emit();
                self.levels[i].have = false;
                let rec = self.levels[i].pending;
                let idx = self.levels[i].idx;
                self.offer(i + 1, idx >> 1, rec);
            }
        }
    }

    fn relieve(&mut self, limit: usize, dir: &mut SpillDir) -> io::Result<()> {
        for level in &mut self.levels {
            level.spill.relieve(limit, dir)?;
        }
        Ok(())
    }
}

/// Result of the first pass over `x`.
struct XScan {
    first: f64,
    last: f64,
    span: f64,
    /// Finest ladder width, if the file gets levels at all.
    d0: Option<f64>,
}

/// Validate `x` and apply the `D0` rule of spec §2.3.
fn scan_x<R: Read + Seek>(x: &mut R, n: u64, base: u64) -> Result<XScan> {
    if n == 0 {
        return Ok(XScan {
            first: 0.0,
            last: 0.0,
            span: 0.0,
            d0: None,
        });
    }
    let mut word = [0u8; 8];
    x.seek(SeekFrom::Start(0))?;
    x.read_exact(&mut word)?;
    let first = f64::from_le_bytes(word);
    x.seek(SeekFrom::Start((n - 1) * 8))?;
    x.read_exact(&mut word)?;
    let last = f64::from_le_bytes(word);
    x.seek(SeekFrom::Start(0))?;
    if !first.is_finite() {
        return invalid("x[0] is not finite");
    }
    if !last.is_finite() {
        return invalid(format!("x[{}] is not finite", n - 1));
    }
    let span = last - first;
    if !span.is_finite() {
        return invalid("the x range overflows a double");
    }

    // Width of the finest candidate, span / 2^52. When it is a normal double
    // every span / 2^p is that value times a power of two, so the bucket index
    // at p is the index at 52 shifted right by 52 - p, and one division per
    // point counts the buckets of all 52 widths.
    let two52 = (1u64 << 52) as f64;
    let d52 = span / two52;
    let fast = span > 0.0 && d52 >= f64::MIN_POSITIVE;
    // changes[p]: adjacent pairs whose bucket first differs at width span / 2^p.
    let mut changes = [0u64; 53];
    let mut prev_k = 0u64;
    // Slow path state: previous index per p, and the widths themselves.
    let mut widths = [0f64; 53];
    let mut prev_idx = [0f64; 53];
    let mut counts = [0u64; 53];
    if span > 0.0 && !fast {
        for (p, width) in widths.iter_mut().enumerate().skip(1) {
            *width = span / (1u64 << p) as f64;
        }
    }

    let mut buf = vec![0u8; READ_CHUNK];
    let mut remaining = n * 8;
    let mut index = 0u64;
    let mut prev = first;
    while remaining > 0 {
        let take = remaining.min(READ_CHUNK as u64) as usize;
        x.read_exact(&mut buf[..take])?;
        remaining -= take as u64;
        for raw in buf[..take].as_chunks::<8>().0 {
            let v = f64::from_le_bytes(*raw);
            if !v.is_finite() {
                return invalid(format!("x[{index}] is not finite"));
            }
            if v < prev {
                return invalid(format!(
                    "x[{index}] = {v} is smaller than the value before it; x must not decrease"
                ));
            }
            prev = v;
            if fast {
                // x never drops below x_0, so the quotient is not negative and
                // the cast (which truncates) is its floor.
                let k = ((v - first) / d52) as u64;
                if k != prev_k {
                    let top = 63 - (k ^ prev_k).leading_zeros() as i64;
                    let p = (52 - top).clamp(1, 52) as usize;
                    changes[p] += 1;
                    prev_k = k;
                }
            } else if span > 0.0 {
                for p in 1..=52 {
                    if widths[p] > 0.0 {
                        let k = ((v - first) / widths[p]).floor();
                        if index == 0 || k != prev_idx[p] {
                            counts[p] += 1;
                            prev_idx[p] = k;
                        }
                    }
                }
            }
            index += 1;
        }
    }
    x.seek(SeekFrom::Start(0))?;

    if fast {
        // Turn first-difference tallies into bucket counts.
        let mut c = 1u64;
        for p in 1..=52 {
            c += changes[p];
            counts[p] = c;
            widths[p] = span / (1u64 << p) as f64;
        }
    }
    // P is the largest p whose bucket count fits (the search stops at the
    // first p that fails); D0 is the widest width with as many buckets as P.
    let limit = n.div_ceil(base);
    let mut d0 = None;
    if span > 0.0 {
        let mut top = 0usize;
        for p in 1..=52 {
            if widths[p] > 0.0 && counts[p] <= limit {
                top = p;
            } else {
                break;
            }
        }
        if let Some(p) = (1..=top).find(|p| counts[*p] == counts[top]) {
            d0 = Some(widths[p]);
        }
    }
    Ok(XScan {
        first,
        last,
        span,
        d0,
    })
}

struct ExplicitLevels<T> {
    levels: Vec<BuiltLevel>,
    min: T,
    max: T,
}

// `T::SIZE` is an associated constant of a generic type, which `as_chunks` cannot take.
#[allow(clippy::chunks_exact_to_as_chunks)]
fn explicit_levels<T: Sample, RX: Read, RY: Read>(
    x: &mut RX,
    y: &mut RY,
    n: u64,
    scan: &XScan,
    zero: T,
    options: &BuildOptions,
    spill_dir: &mut SpillDir,
) -> Result<ExplicitLevels<T>> {
    let origin = scan.first;
    let mut chains = scan.d0.map(|d0| {
        (
            XChain::<T>::new(d0, scan.span, zero),
            XChain::<T>::new(1.5 * d0, scan.span, zero),
        )
    });
    let (da, db) = match &chains {
        Some((a, b)) if !a.levels.is_empty() && !b.levels.is_empty() => {
            (a.levels[0].bucket, b.levels[0].bucket)
        }
        _ => {
            chains = None;
            (1.0, 1.0)
        }
    };

    let points = READ_CHUNK / 8;
    let mut xbuf = vec![0u8; points * 8];
    let mut ybuf = vec![0u8; points * T::SIZE];
    let mut remaining = n;
    let mut index = 0u64;
    let mut global: Option<(T, T)> = None;
    while remaining > 0 {
        let take = remaining.min(points as u64) as usize;
        x.read_exact(&mut xbuf[..take * 8])?;
        y.read_exact(&mut ybuf[..take * T::SIZE])?;
        remaining -= take as u64;
        let xs = xbuf[..take * 8].chunks_exact(8);
        let ys = ybuf[..take * T::SIZE].chunks_exact(T::SIZE);
        let (mut min, mut max) = match global {
            Some(g) => g,
            None => {
                let v = T::read_le(&ybuf);
                (v, v)
            }
        };
        let mut finite = true;
        for (xraw, yraw) in xs.zip(ys) {
            let xv = f64::read_le(xraw);
            let yv = T::read_le(yraw);
            finite &= yv.finite();
            if yv < min {
                min = yv;
            }
            if yv > max {
                max = yv;
            }
            if let Some((a, b)) = &mut chains {
                let offset = xv - origin;
                // origin is x_0 and x never decreases, so the quotients are not
                // negative and the casts (which truncate) are their floors.
                a.point((offset / da) as u64, xv, index, yv);
                b.point((offset / db) as u64, xv, index, yv);
            }
            index += 1;
        }
        if !finite {
            let at = ybuf[..take * T::SIZE]
                .chunks_exact(T::SIZE)
                .position(|raw| !T::read_le(raw).finite())
                .unwrap_or(0);
            return invalid(format!(
                "y[{}] is not finite",
                index - take as u64 + at as u64
            ));
        }
        global = Some((min, max));
        if let Some((a, b)) = &mut chains {
            a.relieve(options.spill_bytes, spill_dir)?;
            b.relieve(options.spill_bytes, spill_dir)?;
        }
    }

    let mut levels = Vec::new();
    if let Some((mut a, mut b)) = chains {
        a.finish();
        b.finish();
        for level in a.levels.into_iter().chain(b.levels) {
            // Keep every width with at least two non-empty buckets.
            if level.records >= 2 {
                levels.push(BuiltLevel {
                    bucket: level.bucket,
                    records: level.records,
                    spill: level.spill,
                    dir: Some(level.dir),
                });
            }
        }
    }
    levels.sort_by(|a, b| b.bucket.total_cmp(&a.bucket));
    // Two widths that round to the same double are one level (§2.3). It
    // happens when D0 is the smallest subnormal: 1.5 * D0 rounds to 2 * D0,
    // and the second chain repeats the first. Equal widths give equal
    // records, so either copy will do.
    levels.dedup_by(|later, kept| later.bucket == kept.bucket);
    let (min, max) = global.unwrap_or((zero, zero));
    Ok(ExplicitLevels { levels, min, max })
}

/// Build an explicit-mode chart file from headerless little-endian `x`
/// (`f64`) and `y` columns of the same length.
///
/// `x` is read twice and `y` once to build the levels, then both are copied.
pub fn build_explicit<RX: Read + Seek, RY: Read + Seek, W: Write>(
    x: &mut RX,
    y: &mut RY,
    dtype: Dtype,
    options: &BuildOptions,
    out: &mut W,
) -> Result<BuildSummary> {
    check_base(options.base)?;
    check_meta(&options.meta)?;
    let n = column_count(y, dtype.size(), "y column")?;
    let nx = column_count(x, 8, "x column")?;
    if n != nx {
        return invalid(format!("x has {nx} values but y has {n}"));
    }
    let scan = scan_x(x, n, options.base)?;
    let mut spill_dir = SpillDir::new(options.temp_dir.as_deref());
    let (mut levels, min, max) = match dtype {
        Dtype::I16 => {
            let r = explicit_levels::<i16, RX, RY>(x, y, n, &scan, 0, options, &mut spill_dir)?;
            (r.levels, r.min.to_f64(), r.max.to_f64())
        }
        Dtype::I32 => {
            let r = explicit_levels::<i32, RX, RY>(x, y, n, &scan, 0, options, &mut spill_dir)?;
            (r.levels, r.min.to_f64(), r.max.to_f64())
        }
        Dtype::F32 => {
            let r = explicit_levels::<f32, RX, RY>(x, y, n, &scan, 0.0, options, &mut spill_dir)?;
            (r.levels, r.min.to_f64(), r.max.to_f64())
        }
        Dtype::F64 => {
            let r = explicit_levels::<f64, RX, RY>(x, y, n, &scan, 0.0, options, &mut spill_dir)?;
            (r.levels, r.min, r.max)
        }
    };
    let mut header = Header {
        mode: Mode::Explicit,
        count: n,
        x: XInfo::Explicit {
            min: scan.first,
            max: scan.last,
            offset: 0,
            byte_length: n * 8,
        },
        origin: Some(scan.first),
        y: YInfo {
            dtype,
            min,
            max,
            offset: 0,
            byte_length: n * dtype.size(),
        },
        record_bytes: record_bytes(Mode::Explicit, dtype),
        levels: Vec::new(),
        meta: options.meta.clone(),
    };
    write_file(out, &mut header, &mut levels, Some(x), y)
}

// ---------------------------------------------------------------------------
// File assembly
// ---------------------------------------------------------------------------

fn pad_to<W: Write>(out: &mut W, pos: &mut u64, target: u64) -> Result<()> {
    if target < *pos {
        return Err(Error::Io(io::Error::other(
            "internal error: sections overlap",
        )));
    }
    let zeros = [0u8; 8];
    let mut gap = target - *pos;
    while gap > 0 {
        let step = gap.min(8) as usize;
        out.write_all(&zeros[..step])?;
        gap -= step as u64;
    }
    *pos = target;
    Ok(())
}

fn copy_column<R: Read + Seek, W: Write>(
    src: &mut R,
    len: u64,
    out: &mut W,
    what: &str,
) -> Result<()> {
    src.seek(SeekFrom::Start(0))?;
    let copied = io::copy(&mut src.take(len), out)?;
    if copied != len {
        return Err(Error::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            format!("{what} ended after {copied} of {len} bytes"),
        )));
    }
    Ok(())
}

/// Lay the file out and write it front to back.
fn write_file<RX: Read + Seek, RY: Read + Seek, W: Write>(
    out: &mut W,
    header: &mut Header,
    levels: &mut [BuiltLevel],
    x: Option<&mut RX>,
    y: &mut RY,
) -> Result<BuildSummary> {
    header.levels = levels
        .iter()
        .map(|level| LevelInfo {
            bucket: level.bucket,
            records: level.records,
            offset: 0,
            byte_length: level.spill.len(),
            dir: level.dir.as_ref().map(|d| DirInfo {
                offset: 0,
                byte_length: d.len() as u64 * 8,
                stride: DIR_STRIDE,
            }),
        })
        .collect();
    let text = header.assign_offsets()?;
    // Nothing has been written yet: a refusal leaves `out` untouched.
    let header_len = match u32::try_from(text.len()) {
        Ok(len) if u64::from(len) <= MAX_HEADER => len,
        _ => return header_too_long(),
    };

    out.write_all(&MAGIC)?;
    out.write_all(&VERSION.to_le_bytes())?;
    out.write_all(&header_len.to_le_bytes())?;
    out.write_all(text.as_bytes())?;
    let mut pos = 16 + text.len() as u64;
    let mut index_bytes = 0u64;

    for (level, info) in levels.iter_mut().zip(&header.levels) {
        pad_to(out, &mut pos, info.offset)?;
        level.spill.copy_to(out)?;
        pos += info.byte_length;
        index_bytes += info.byte_length;
    }
    for (level, info) in levels.iter().zip(&header.levels) {
        if let (Some(dir), Some(dir_info)) = (&level.dir, &info.dir) {
            pad_to(out, &mut pos, dir_info.offset)?;
            let mut bytes = Vec::with_capacity(dir.len() * 8);
            for v in dir {
                bytes.extend_from_slice(&v.to_le_bytes());
            }
            out.write_all(&bytes)?;
            pos += dir_info.byte_length;
            index_bytes += dir_info.byte_length;
        }
    }
    if let (
        Some(x),
        XInfo::Explicit {
            offset,
            byte_length,
            ..
        },
    ) = (x, &header.x)
    {
        pad_to(out, &mut pos, *offset)?;
        copy_column(x, *byte_length, out, "x column")?;
        pos += *byte_length;
    }
    pad_to(out, &mut pos, header.y.offset)?;
    copy_column(y, header.y.byte_length, out, "y column")?;
    pos += header.y.byte_length;
    out.flush()?;
    debug_assert_eq!(align8(header.y.offset), header.y.offset);
    Ok(BuildSummary {
        header: header.clone(),
        header_json: text,
        file_bytes: pos,
        index_bytes,
    })
}
