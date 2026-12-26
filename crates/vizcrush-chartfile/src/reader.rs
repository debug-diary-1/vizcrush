//! Reader: header parsing and validation, `snap`, and viewport answers
//! (aligned, raw, approximate) as specified in §3 of the format.

use std::io::{self, Read, Seek, SeekFrom};

use crate::dtype::Dtype;
use crate::error::{format_err, invalid, Error, Result};
use crate::header::{Header, Mode, XInfo, MAGIC, MAX_HEADER, PREAMBLE, VERSION};

/// Random-access bytes. Implemented for files, byte slices and vectors.
pub trait Source {
    /// Total length in bytes.
    fn size(&mut self) -> io::Result<u64>;
    /// Fill `buf` from `offset`. The range is always inside `size()`.
    fn read_at(&mut self, offset: u64, buf: &mut [u8]) -> io::Result<()>;
}

/// Adapter for anything that is `Read + Seek`, such as a `File`.
pub struct SeekSource<R>(pub R);

impl<R: Read + Seek> Source for SeekSource<R> {
    fn size(&mut self) -> io::Result<u64> {
        self.0.seek(SeekFrom::End(0))
    }

    fn read_at(&mut self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        self.0.seek(SeekFrom::Start(offset))?;
        self.0.read_exact(buf)
    }
}

fn slice_read(data: &[u8], offset: u64, buf: &mut [u8]) -> io::Result<()> {
    let start = usize::try_from(offset).ok().filter(|s| *s <= data.len());
    match start.and_then(|s| data.get(s..s.checked_add(buf.len())?)) {
        Some(src) => {
            buf.copy_from_slice(src);
            Ok(())
        }
        None => Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "read past the end",
        )),
    }
}

impl Source for &[u8] {
    fn size(&mut self) -> io::Result<u64> {
        Ok(<[u8]>::len(self) as u64)
    }

    fn read_at(&mut self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        slice_read(self, offset, buf)
    }
}

impl Source for Vec<u8> {
    fn size(&mut self) -> io::Result<u64> {
        Ok(Vec::len(self) as u64)
    }

    fn read_at(&mut self, offset: u64, buf: &mut [u8]) -> io::Result<()> {
        slice_read(self, offset, buf)
    }
}

/// How a viewport was answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ViewMode {
    Aligned,
    Raw,
    Approximate,
}

impl ViewMode {
    pub fn name(self) -> &'static str {
        match self {
            ViewMode::Aligned => "aligned",
            ViewMode::Raw => "raw",
            ViewMode::Approximate => "approximate",
        }
    }
}

/// Per-column M4 values. Every array has one entry per pixel column; an empty
/// column has `count == 0` and NaN elsewhere.
#[derive(Clone, Debug, PartialEq)]
pub struct Columns {
    pub x_first: Vec<f64>,
    pub x_last: Vec<f64>,
    pub first: Vec<f64>,
    pub last: Vec<f64>,
    pub min: Vec<f64>,
    pub max: Vec<f64>,
    pub count: Vec<u64>,
}

/// One bucket's or one point's contribution to a column.
#[derive(Clone, Copy, Debug)]
pub struct Piece {
    pub x_first: f64,
    pub x_last: f64,
    pub first: f64,
    pub last: f64,
    pub min: f64,
    pub max: f64,
    pub count: u64,
}

impl Piece {
    pub fn point(x: f64, y: f64) -> Piece {
        Piece {
            x_first: x,
            x_last: x,
            first: y,
            last: y,
            min: y,
            max: y,
            count: 1,
        }
    }
}

impl Columns {
    pub fn new(width: usize) -> Columns {
        Columns {
            x_first: vec![f64::NAN; width],
            x_last: vec![f64::NAN; width],
            first: vec![f64::NAN; width],
            last: vec![f64::NAN; width],
            min: vec![f64::NAN; width],
            max: vec![f64::NAN; width],
            count: vec![0; width],
        }
    }

    pub fn width(&self) -> usize {
        self.count.len()
    }

    /// Append `piece` (which follows everything already in column `j`).
    #[inline]
    pub fn add(&mut self, j: usize, piece: &Piece) {
        if self.count[j] == 0 {
            self.x_first[j] = piece.x_first;
            self.first[j] = piece.first;
            self.min[j] = piece.min;
            self.max[j] = piece.max;
        } else {
            if piece.min < self.min[j] {
                self.min[j] = piece.min;
            }
            if piece.max > self.max[j] {
                self.max[j] = piece.max;
            }
        }
        self.x_last[j] = piece.x_last;
        self.last[j] = piece.last;
        self.count[j] += piece.count;
    }

    /// The canonical polyline of spec §3.4.
    pub fn polyline(&self) -> (Vec<f64>, Vec<f64>) {
        let mut x = Vec::new();
        let mut y = Vec::new();
        for j in 0..self.width() {
            match self.count[j] {
                0 => {}
                1 => {
                    x.push(self.x_first[j]);
                    y.push(self.first[j]);
                }
                _ => {
                    let x_mid = self.x_first[j] + (self.x_last[j] - self.x_first[j]) / 2.0;
                    x.extend_from_slice(&[self.x_first[j], x_mid, x_mid, self.x_last[j]]);
                    y.extend_from_slice(&[self.first[j], self.min[j], self.max[j], self.last[j]]);
                }
            }
        }
        (x, y)
    }

    /// Bitwise comparison (so NaN placeholders and signed zeros count).
    pub fn same_as(&self, other: &Columns) -> bool {
        fn same(a: &[f64], b: &[f64]) -> bool {
            a.len() == b.len() && a.iter().zip(b).all(|(p, q)| p.to_bits() == q.to_bits())
        }
        self.count == other.count
            && same(&self.x_first, &other.x_first)
            && same(&self.x_last, &other.x_last)
            && same(&self.first, &other.first)
            && same(&self.last, &other.last)
            && same(&self.min, &other.min)
            && same(&self.max, &other.max)
    }
}

/// An answered viewport.
#[derive(Clone, Debug)]
pub struct View {
    pub mode: ViewMode,
    /// True for aligned and raw answers.
    pub exact: bool,
    /// Index into `header.levels` of the level used, if any.
    pub level: Option<usize>,
    /// Canonical polyline (§3.4).
    pub x: Vec<f64>,
    pub y: Vec<f64>,
    pub columns: Columns,
    /// Reads issued and bytes fetched for this answer.
    pub requests: u64,
    pub bytes: u64,
}

/// An aligned viewport: whole buckets of one level (§3.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Aligned {
    pub level: usize,
    pub first_bucket: i64,
    pub buckets_per_column: u64,
}

/// Result of [`Reader::snap`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Snap {
    pub x_min: f64,
    pub x_max: f64,
    pub width: u64,
    pub aligned: Aligned,
}

/// One level record, decoded. In uniform mode `x_first`, `x_last` and `start`
/// are derived from the record's position.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Record {
    pub x_first: f64,
    pub x_last: f64,
    pub start: f64,
    pub first: f64,
    pub last: f64,
    pub min: f64,
    pub max: f64,
}

/// Largest `width` a viewport may ask for.
pub const MAX_WIDTH: u64 = 1 << 24;
const CHUNK_BYTES: u64 = 1 << 20;

/// `Math.round`: nearest integer, halves towards positive infinity.
pub fn round_half_up(v: f64) -> f64 {
    let f = v.floor();
    if v - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

/// Bucket index of `x` at width `d` (spec §1), in that exact order of operations.
#[inline]
pub fn bucket_index(x: f64, origin: f64, d: f64) -> f64 {
    ((x - origin) / d).floor()
}

/// A chart file opened for reading.
pub struct Reader<S: Source> {
    src: S,
    len: u64,
    header: Header,
    header_json: String,
    requests: u64,
    bytes: u64,
    dirs: Vec<Option<Vec<f64>>>,
}

impl<S: Source> Reader<S> {
    /// Read and validate the header.
    pub fn open(mut src: S) -> Result<Reader<S>> {
        let len = src.size()?;
        if len < PREAMBLE {
            return format_err("not a chart file: shorter than 16 bytes");
        }
        let mut pre = [0u8; 16];
        src.read_at(0, &mut pre)?;
        if pre[..8] != MAGIC {
            return format_err("not a chart file: bad magic bytes");
        }
        let version = u32::from_le_bytes([pre[8], pre[9], pre[10], pre[11]]);
        if version != VERSION {
            return format_err(format!("unsupported format version {version}"));
        }
        let header_len = u64::from(u32::from_le_bytes([pre[12], pre[13], pre[14], pre[15]]));
        if header_len > len - PREAMBLE {
            return format_err("truncated file: the header runs past the end");
        }
        if header_len > MAX_HEADER {
            return format_err("header is larger than 64 MiB");
        }
        let mut raw = zeroed(header_len)?;
        src.read_at(PREAMBLE, &mut raw)?;
        let header_json = match String::from_utf8(raw) {
            Ok(text) => text,
            Err(_) => return format_err("header is not valid UTF-8"),
        };
        if header_json.starts_with('\u{feff}') {
            return format_err("header starts with a byte-order mark");
        }
        let header = Header::parse(&header_json)?;
        header.validate(len, header_len)?;
        let dirs = vec![None; header.levels.len()];
        Ok(Reader {
            src,
            len,
            header,
            header_json,
            requests: 2,
            bytes: PREAMBLE + header_len,
            dirs,
        })
    }

    pub fn header(&self) -> &Header {
        &self.header
    }

    /// The header bytes exactly as stored.
    pub fn header_json(&self) -> &str {
        &self.header_json
    }

    /// File length in bytes.
    pub fn file_len(&self) -> u64 {
        self.len
    }

    /// Reads issued and bytes fetched since the file was opened.
    pub fn cost(&self) -> (u64, u64) {
        (self.requests, self.bytes)
    }

    fn fetch(&mut self, offset: u64, len: u64) -> Result<Vec<u8>> {
        match offset.checked_add(len) {
            Some(end) if end <= self.len => {}
            _ => return format_err("read outside the file"),
        }
        let mut buf = zeroed(len)?;
        self.src.read_at(offset, &mut buf)?;
        self.requests += 1;
        self.bytes += len;
        Ok(buf)
    }

    fn check_range(&self, i0: u64, i1: u64) -> Result<()> {
        if i0 > i1 || i1 > self.header.count {
            return invalid(format!(
                "point range {i0}..{i1} is outside 0..{}",
                self.header.count
            ));
        }
        if i1 - i0 > (1 << 28) {
            return invalid("point range is too large to load at once");
        }
        Ok(())
    }

    /// Raw `y` values `[i0, i1)` as doubles.
    pub fn read_y(&mut self, i0: u64, i1: u64) -> Result<Vec<f64>> {
        self.check_range(i0, i1)?;
        let dtype = self.header.y.dtype;
        let size = dtype.size();
        let raw = self.fetch(self.header.y.offset + i0 * size, (i1 - i0) * size)?;
        let mut out = with_room(i1 - i0)?;
        dtype.decode_into(&raw, &mut out);
        check_finite(&out, i0, "y")?;
        Ok(out)
    }

    /// `x` values `[i0, i1)`: fetched in explicit mode, computed in uniform mode.
    pub fn read_x(&mut self, i0: u64, i1: u64) -> Result<Vec<f64>> {
        self.check_range(i0, i1)?;
        match self.header.x {
            XInfo::Uniform { start, step } => {
                let mut out = with_room(i1 - i0)?;
                out.extend((i0..i1).map(|i| start + i as f64 * step));
                Ok(out)
            }
            XInfo::Explicit { offset, .. } => {
                let raw = self.fetch(offset + i0 * 8, (i1 - i0) * 8)?;
                let mut out = with_room(i1 - i0)?;
                Dtype::F64.decode_into(&raw, &mut out);
                check_finite(&out, i0, "x")?;
                Ok(out)
            }
        }
    }

    /// Decoded records `[r0, r1)` of a level.
    pub fn read_records(&mut self, level: usize, r0: u64, r1: u64) -> Result<Vec<Record>> {
        let info = match self.header.levels.get(level) {
            Some(info) => info.clone(),
            None => return invalid(format!("no level {level}")),
        };
        if r0 > r1 || r1 > info.records {
            return invalid(format!(
                "record range {r0}..{r1} is outside 0..{}",
                info.records
            ));
        }
        let rb = self.header.record_bytes;
        if (r1 - r0) * rb > (1 << 31) {
            return invalid("record range is too large to load at once");
        }
        let raw = self.fetch(info.offset + r0 * rb, (r1 - r0) * rb)?;
        let dtype = self.header.y.dtype;
        let size = to_usize(dtype.size())?;
        let record_len = to_usize(rb)?;
        let n = self.header.count;
        let mut out = with_room(r1 - r0)?;
        match self.header.x {
            XInfo::Uniform { start, step } => {
                let bucket = info.bucket as u64;
                for (i, rec) in raw.chunks_exact(record_len).enumerate() {
                    let k = r0 + i as u64;
                    let begin = k * bucket;
                    let end = (begin + bucket).min(n);
                    out.push(Record {
                        x_first: start + begin as f64 * step,
                        x_last: start + (end - 1) as f64 * step,
                        start: begin as f64,
                        first: dtype.decode(rec),
                        last: dtype.decode(&rec[size..]),
                        min: dtype.decode(&rec[2 * size..]),
                        max: dtype.decode(&rec[3 * size..]),
                    });
                }
            }
            XInfo::Explicit { .. } => {
                for rec in raw.chunks_exact(record_len) {
                    out.push(Record {
                        x_first: Dtype::F64.decode(rec),
                        x_last: Dtype::F64.decode(&rec[8..]),
                        start: Dtype::F64.decode(&rec[16..]),
                        first: dtype.decode(&rec[24..]),
                        last: dtype.decode(&rec[24 + size..]),
                        min: dtype.decode(&rec[24 + 2 * size..]),
                        max: dtype.decode(&rec[24 + 3 * size..]),
                    });
                }
            }
        }
        Ok(out)
    }

    /// The directory of an explicit level (loaded once, then cached).
    pub fn directory(&mut self, level: usize) -> Result<&[f64]> {
        if level >= self.dirs.len() {
            return invalid(format!("no level {level}"));
        }
        if self.dirs[level].is_none() {
            let dir = match &self.header.levels[level].dir {
                Some(dir) => dir.clone(),
                None => return invalid("uniform levels have no directory"),
            };
            let raw = self.fetch(dir.offset, dir.byte_length)?;
            let mut values = with_room(dir.byte_length / 8)?;
            Dtype::F64.decode_into(&raw, &mut values);
            // The search over the directory is only sound when it is sorted.
            if values.iter().any(|x| !x.is_finite()) {
                return format_err("corrupt file: a level directory has a non-finite entry");
            }
            if values.windows(2).any(|pair| pair[1] < pair[0]) {
                return format_err("corrupt file: a level directory is not in increasing order");
            }
            self.dirs[level] = Some(values);
        }
        Ok(self.dirs[level].as_deref().unwrap_or(&[]))
    }

    fn check_viewport(&self, x_min: f64, x_max: f64, width: u64) -> Result<()> {
        if !x_min.is_finite() || !x_max.is_finite() {
            return invalid("xMin and xMax must be finite");
        }
        if x_max <= x_min {
            return invalid("xMax must be greater than xMin");
        }
        check_width(width)
    }

    /// The aligned viewport closest to an arbitrary one (§3.1): one bucket per
    /// column on the level whose bucket is nearest the requested column width
    /// in log scale, left edge rounded to a whole bucket.
    pub fn snap(&self, x_min: f64, x_max: f64, width: u64) -> Result<Snap> {
        self.check_viewport(x_min, x_max, width)?;
        if self.header.levels.is_empty() {
            return invalid("this file has no levels, so no aligned viewport exists");
        }
        let (column, left, unit, base) = match self.header.x {
            XInfo::Uniform { start, step } => (
                ((x_max - x_min) / step) / width as f64,
                (x_min - start) / step,
                step,
                start,
            ),
            XInfo::Explicit { .. } => {
                let origin = self.header.origin.unwrap_or(0.0);
                ((x_max - x_min) / width as f64, x_min - origin, 1.0, origin)
            }
        };
        // Nearest in log scale without logarithms: the smallest ratio wins,
        // the coarser level on a tie (levels are stored coarsest first).
        let mut best = 0usize;
        let mut best_ratio = f64::INFINITY;
        for (i, level) in self.header.levels.iter().enumerate() {
            let ratio = if level.bucket > column {
                level.bucket / column
            } else {
                column / level.bucket
            };
            if ratio < best_ratio {
                best_ratio = ratio;
                best = i;
            }
        }
        let bucket = self.header.levels[best].bucket;
        let k0 = round_half_up(left / bucket);
        if !k0.is_finite() || k0.abs() > 9_007_199_254_740_992.0 {
            return invalid("the viewport is too far from the data to snap");
        }
        let (snapped_min, snapped_max) = match self.header.mode {
            Mode::Uniform => (
                base + (k0 * bucket) * unit,
                base + ((k0 + width as f64) * bucket) * unit,
            ),
            Mode::Explicit => (base + k0 * bucket, base + (k0 + width as f64) * bucket),
        };
        Ok(Snap {
            x_min: snapped_min,
            x_max: snapped_max,
            width,
            aligned: Aligned {
                level: best,
                first_bucket: k0 as i64,
                buckets_per_column: 1,
            },
        })
    }

    /// The `x` interval of an aligned viewport (§3.1).
    pub fn aligned_interval(&self, aligned: &Aligned, width: u64) -> Result<(f64, f64)> {
        let level = match self.header.levels.get(aligned.level) {
            Some(level) => level,
            None => return invalid(format!("no level {}", aligned.level)),
        };
        let k0 = aligned.first_bucket as f64;
        let k1 = k0 + width as f64 * aligned.buckets_per_column as f64;
        Ok(match self.header.x {
            XInfo::Uniform { start, step } => (
                start + (k0 * level.bucket) * step,
                start + (k1 * level.bucket) * step,
            ),
            XInfo::Explicit { .. } => {
                let origin = self.header.origin.unwrap_or(0.0);
                (origin + k0 * level.bucket, origin + k1 * level.bucket)
            }
        })
    }

    fn finish(
        &self,
        mode: ViewMode,
        level: Option<usize>,
        columns: Columns,
        before: (u64, u64),
    ) -> View {
        let (x, y) = columns.polyline();
        View {
            mode,
            exact: mode != ViewMode::Approximate,
            level,
            x,
            y,
            columns,
            requests: self.requests - before.0,
            bytes: self.bytes - before.1,
        }
    }

    /// Answer an aligned viewport exactly from whole stored buckets (§3.1).
    pub fn view_aligned(&mut self, aligned: &Aligned, width: u64) -> Result<View> {
        check_width(width)?;
        if aligned.buckets_per_column == 0 {
            return invalid("bucketsPerColumn must be at least 1");
        }
        if aligned.level >= self.header.levels.len() {
            return invalid(format!(
                "no level {} (the file has {} levels)",
                aligned.level,
                self.header.levels.len()
            ));
        }
        let before = (self.requests, self.bytes);
        let mut columns = Columns::new(to_usize(width)?);
        let k0 = i128::from(aligned.first_bucket);
        let m = i128::from(aligned.buckets_per_column);
        let k_end = k0 + i128::from(width) * m;
        match self.header.mode {
            Mode::Uniform => {
                let records = i128::from(self.header.levels[aligned.level].records);
                let r0 = k0.clamp(0, records) as u64;
                let r1 = k_end.clamp(0, records) as u64;
                self.uniform_records(aligned.level, r0, r1, |k, piece| {
                    let j = ((i128::from(k) - k0) / m) as usize;
                    columns.add(j, piece);
                    true
                })?;
            }
            Mode::Explicit => {
                let origin = self.header.origin.unwrap_or(0.0);
                let bucket = self.header.levels[aligned.level].bucket;
                let index = move |x: f64| -> i128 { bucket_index(x, origin, bucket) as i128 };
                let begin = self.directory_start(aligned.level, |x_first| index(x_first) < k0)?;
                self.explicit_records(aligned.level, begin, |piece| {
                    if piece.x_first.is_nan() {
                        return format_err("a level record has a NaN xFirst");
                    }
                    let k = index(piece.x_first);
                    if k < k0 {
                        return Ok(true);
                    }
                    if k >= k_end {
                        return Ok(false);
                    }
                    columns.add(((k - k0) / m) as usize, piece);
                    Ok(true)
                })?;
            }
        }
        Ok(self.finish(ViewMode::Aligned, Some(aligned.level), columns, before))
    }

    /// Answer an arbitrary viewport (§3.2, §3.3). The answer is raw when the
    /// viewport holds at most `raw_limit` points (default `64 * width`), when
    /// the file has no levels, or when a bucket of the chosen level would
    /// reach past the column after the one it starts in; otherwise it is
    /// approximate, from whole buckets of one level.
    pub fn view(
        &mut self,
        x_min: f64,
        x_max: f64,
        width: u64,
        raw_limit: Option<u64>,
    ) -> Result<View> {
        self.check_viewport(x_min, x_max, width)?;
        let raw_limit = raw_limit.unwrap_or(64 * width);
        let before = (self.requests, self.bytes);
        let n = self.header.count;
        match self.header.x {
            XInfo::Uniform { start, step } => {
                let s = (x_min - start) / step;
                let spc = ((x_max - x_min) / step) / width as f64;
                if !s.is_finite() || !spc.is_finite() {
                    return invalid(
                        "the viewport is too large or too far away for this file's step",
                    );
                }
                // b_j = ceil(s + j * spc), clipped to [0, top].
                let clipped = move |j: u64, top: u64| -> u64 {
                    let b = (s + j as f64 * spc).ceil();
                    if b >= top as f64 {
                        top
                    } else if b > 0.0 {
                        b as u64
                    } else {
                        0
                    }
                };
                let held = clipped(width, n).saturating_sub(clipped(0, n));
                if held > raw_limit && !self.header.levels.is_empty() {
                    let level = self.pick_level(spc / 4.0);
                    let bucket = self.header.uniform_bucket(level);
                    // Buckets are taken at their nominal extent [k*S, (k+1)*S), so the
                    // edges are clipped to the level (0 … records * S), not to n.
                    let top = self.header.levels[level].records * bucket;
                    let edge = move |j: u64| clipped(j, top);
                    // Every bucket overlapping the viewport: (k+1)*S > b_0 and k*S < b_width.
                    let r0 = edge(0) / bucket;
                    let r1 = edge(width).div_ceil(bucket);
                    let mut columns = Columns::new(to_usize(width)?);
                    // A bucket goes to the column where it starts; one that starts
                    // before the viewport stays in column 0.
                    let mut j = 0u64;
                    let mut next = edge(1);
                    let mut fits = true;
                    self.uniform_records(level, r0, r1, |k, piece| {
                        while j + 1 < width && k * bucket >= next {
                            j += 1;
                            next = edge(j + 1);
                        }
                        // The bucket's last sample must lie in column j or j + 1.
                        let last = k * bucket + piece.count - 1;
                        if j + 2 < width && last >= edge(j + 2) {
                            fits = false;
                            return false;
                        }
                        columns.add(j as usize, piece);
                        true
                    })?;
                    if fits {
                        return Ok(self.finish(
                            ViewMode::Approximate,
                            Some(level),
                            columns,
                            before,
                        ));
                    }
                }
                let edge = move |j: u64| clipped(j, n);
                let mut columns = Columns::new(to_usize(width)?);
                let (b0, b1) = (edge(0), edge(width));
                let mut j = 0u64;
                let mut next = edge(1);
                let mut i = b0;
                while i < b1 {
                    let end = (i + CHUNK_BYTES / 8).min(b1);
                    let ys = self.read_y(i, end)?;
                    for y in ys {
                        while i >= next {
                            j += 1;
                            next = edge(j + 1);
                        }
                        columns.add(j as usize, &Piece::point(start + i as f64 * step, y));
                        i += 1;
                    }
                }
                Ok(self.finish(ViewMode::Raw, None, columns, before))
            }
            XInfo::Explicit { .. } => {
                let column_width = (x_max - x_min) / width as f64;
                if !column_width.is_finite() {
                    return invalid("the viewport is too large");
                }
                let edge = move |j: u64| -> f64 { x_min + j as f64 * column_width };
                let (e0, e1) = (edge(0), edge(width));
                let i0 = self.lower_bound_x(e0)?;
                let i1 = self.lower_bound_x(e1)?.max(i0);
                if i1 - i0 > raw_limit && !self.header.levels.is_empty() {
                    let level = self.pick_level(column_width / 4.0);
                    let begin = self.directory_start(level, |x_first| x_first < e0)?;
                    let mut columns = Columns::new(to_usize(width)?);
                    let mut j = 0u64;
                    let mut next = edge(1);
                    let mut fits = true;
                    self.explicit_records(level, begin, |piece| {
                        if piece.x_first.is_nan() || piece.x_last.is_nan() {
                            return format_err("a level record has a NaN x");
                        }
                        // Records overlapping the viewport: xLast >= e_0 and xFirst < e_width.
                        if piece.x_last < e0 {
                            return Ok(true);
                        }
                        if piece.x_first >= e1 {
                            return Ok(false);
                        }
                        // One that starts before the viewport stays in column 0.
                        while j + 1 < width && piece.x_first >= next {
                            j += 1;
                            next = edge(j + 1);
                        }
                        // The bucket's last point must lie in column j or j + 1.
                        if j + 2 < width && piece.x_last >= edge(j + 2) {
                            fits = false;
                            return Ok(false);
                        }
                        columns.add(j as usize, piece);
                        Ok(true)
                    })?;
                    if fits {
                        return Ok(self.finish(
                            ViewMode::Approximate,
                            Some(level),
                            columns,
                            before,
                        ));
                    }
                }
                let mut columns = Columns::new(to_usize(width)?);
                let mut j = 0u64;
                let mut next = edge(1);
                let mut i = i0;
                while i < i1 {
                    let end = (i + CHUNK_BYTES / 8).min(i1);
                    let xs = self.read_x(i, end)?;
                    let ys = self.read_y(i, end)?;
                    for (x, y) in xs.into_iter().zip(ys) {
                        while j + 1 < width && x >= next {
                            j += 1;
                            next = edge(j + 1);
                        }
                        columns.add(j as usize, &Piece::point(x, y));
                    }
                    i = end;
                }
                Ok(self.finish(ViewMode::Raw, None, columns, before))
            }
        }
    }

    /// Level for an approximate answer (§3.3): the coarsest with
    /// `bucket <= limit`, else the finest. The file must have levels.
    fn pick_level(&self, limit: f64) -> usize {
        self.header
            .levels
            .iter()
            .position(|level| level.bucket <= limit)
            .unwrap_or(self.header.levels.len().saturating_sub(1))
    }

    /// Visit uniform records `[r0, r1)` in order as column pieces, until
    /// `visit` returns `false`.
    fn uniform_records(
        &mut self,
        level: usize,
        r0: u64,
        r1: u64,
        mut visit: impl FnMut(u64, &Piece) -> bool,
    ) -> Result<()> {
        let bucket = self.header.uniform_bucket(level);
        let n = self.header.count;
        let per_chunk = (CHUNK_BYTES / self.header.record_bytes).max(1);
        let mut r = r0;
        while r < r1 {
            let end = (r + per_chunk).min(r1);
            let records = self.read_records(level, r, end)?;
            for rec in &records {
                check_values(rec)?;
            }
            for (i, rec) in records.iter().enumerate() {
                let k = r + i as u64;
                let begin = k * bucket;
                let count = (begin + bucket).min(n) - begin;
                let piece = Piece {
                    x_first: rec.x_first,
                    x_last: rec.x_last,
                    first: rec.first,
                    last: rec.last,
                    min: rec.min,
                    max: rec.max,
                    count,
                };
                if !visit(k, &piece) {
                    return Ok(());
                }
            }
            r = end;
        }
        Ok(())
    }

    /// First record worth scanning when looking for the first record that
    /// fails `before`: the directory entry just before the first failing one.
    fn directory_start(&mut self, level: usize, before: impl Fn(f64) -> bool) -> Result<u64> {
        let stride = self.header.levels[level]
            .dir
            .as_ref()
            .map(|d| d.stride)
            .unwrap_or(1);
        let dir = self.directory(level)?;
        let passing = dir.partition_point(|x_first| before(*x_first)) as u64;
        Ok(passing.saturating_sub(1) * stride)
    }

    /// Visit explicit records from `begin` on, each with its point count,
    /// until `visit` returns `false` or the level ends.
    fn explicit_records(
        &mut self,
        level: usize,
        begin: u64,
        mut visit: impl FnMut(&Piece) -> Result<bool>,
    ) -> Result<()> {
        let total = self.header.levels[level].records;
        let n = self.header.count as f64;
        let mut per_chunk = 1024u64;
        let mut r = begin;
        let mut previous: Option<Record> = None;
        while r < total {
            let end = (r + per_chunk).min(total);
            let records = self.read_records(level, r, end)?;
            self.check_explicit_records(level, r, &records)?;
            for rec in &records {
                // A record's point count is the next record's start minus its own.
                let valid = rec.start >= 0.0 && rec.start < n && rec.start.fract() == 0.0;
                if !valid {
                    return format_err("a level record has an invalid start index");
                }
                if let Some(prev) = previous {
                    if rec.start <= prev.start {
                        return format_err("level record start indices do not increase");
                    }
                    // Two buckets never share an x, so the order is strict.
                    if rec.x_first <= prev.x_last {
                        return format_err(
                            "corrupt file: level records are not in increasing x order",
                        );
                    }
                    if !visit(&piece_of(&prev, (rec.start - prev.start) as u64))? {
                        return Ok(());
                    }
                }
                previous = Some(*rec);
            }
            r = end;
            per_chunk = (per_chunk * 2).min(16384);
        }
        if let Some(prev) = previous {
            visit(&piece_of(&prev, (n - prev.start) as u64))?;
        }
        Ok(())
    }

    /// What can be checked on explicit records `[r0, ..)` as they are read:
    /// their own fields, and the directory entry of every record that has
    /// one (the directory is loaded before any record is searched for).
    fn check_explicit_records(&self, level: usize, r0: u64, records: &[Record]) -> Result<()> {
        let stride = match &self.header.levels[level].dir {
            Some(dir) => dir.stride.max(1),
            None => 1,
        };
        let directory = self.dirs.get(level).and_then(|dir| dir.as_deref());
        for (i, rec) in records.iter().enumerate() {
            check_values(rec)?;
            if !rec.x_first.is_finite() || !rec.x_last.is_finite() || rec.x_last < rec.x_first {
                return format_err("corrupt file: a level record has an invalid xFirst or xLast");
            }
            let index = r0 + i as u64;
            if let (Some(directory), true) = (directory, index.is_multiple_of(stride)) {
                let entry = usize::try_from(index / stride)
                    .ok()
                    .and_then(|at| directory.get(at));
                if entry != Some(&rec.x_first) {
                    return format_err(
                        "corrupt file: a level directory entry is not the xFirst of its record",
                    );
                }
            }
        }
        Ok(())
    }

    /// Index of the first point with `x >= value` (explicit mode).
    fn lower_bound_x(&mut self, value: f64) -> Result<u64> {
        let mut lo = 0u64;
        let mut hi = self.header.count;
        while hi - lo > 1024 {
            let mid = lo + (hi - lo) / 2;
            let x = self.read_x(mid, mid + 1)?;
            if x[0] < value {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let block = self.read_x(lo, hi)?;
        Ok(lo + block.partition_point(|x| *x < value) as u64)
    }
}

/// A length or count taken from a file, as a `usize`. It may not fit this
/// platform's address space (wasm32): that is an error, never a truncation.
fn to_usize(value: u64) -> Result<usize> {
    match usize::try_from(value) {
        Ok(value) => Ok(value),
        Err(_) => invalid("that range is too large to load on this platform"),
    }
}

/// A zero-filled buffer of `len` bytes, or an error when it cannot be
/// addressed or allocated here.
fn zeroed(len: u64) -> Result<Vec<u8>> {
    let len = to_usize(len)?;
    let mut buf: Vec<u8> = Vec::new();
    if buf.try_reserve_exact(len).is_err() {
        return invalid("not enough memory to load that range");
    }
    buf.resize(len, 0);
    Ok(buf)
}

/// An empty vector with room for `count` items, or an error when that many
/// cannot be addressed or allocated here.
fn with_room<T>(count: u64) -> Result<Vec<T>> {
    let count = to_usize(count)?;
    let mut out = Vec::new();
    if out.try_reserve_exact(count).is_err() {
        return invalid("not enough memory to load that range");
    }
    Ok(out)
}

/// A stored value that is not finite is damage (§2.3): no writer produces
/// one. `first` is the index of `values[0]` in its raw column.
fn check_finite(values: &[f64], first: u64, column: &str) -> Result<()> {
    match values.iter().position(|v| !v.is_finite()) {
        None => Ok(()),
        Some(at) => format_err(format!(
            "corrupt file: {column}[{}] is not finite",
            first + at as u64
        )),
    }
}

/// The `y` fields of a level record, in either mode: finite, `min <= max`,
/// and `first` and `last` inside `[min, max]`. A record that fails cannot
/// have come from a builder, and would draw a wrong or broken column.
fn check_values(rec: &Record) -> Result<()> {
    if !rec.min.is_finite() || !rec.max.is_finite() {
        return format_err("corrupt file: a level record has a non-finite min or max");
    }
    if rec.max < rec.min {
        return format_err("corrupt file: a level record has min greater than max");
    }
    // Written so that a NaN `first` or `last` fails too.
    let inside = |v: f64| rec.min <= v && v <= rec.max;
    if !inside(rec.first) || !inside(rec.last) {
        return format_err("corrupt file: a level record has first or last outside min..max");
    }
    Ok(())
}

fn piece_of(rec: &Record, count: u64) -> Piece {
    Piece {
        x_first: rec.x_first,
        x_last: rec.x_last,
        first: rec.first,
        last: rec.last,
        min: rec.min,
        max: rec.max,
        count,
    }
}

fn check_width(width: u64) -> Result<()> {
    if width == 0 || width > MAX_WIDTH {
        return Err(Error::Invalid(format!(
            "width must be between 1 and {MAX_WIDTH}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{to_usize, with_room, zeroed};

    #[test]
    fn lengths_from_a_file_never_truncate() {
        assert_eq!(to_usize(0).unwrap(), 0);
        assert_eq!(to_usize(4096).unwrap(), 4096);
        assert_eq!(zeroed(5).unwrap(), vec![0u8; 5]);
        assert!(zeroed(0).unwrap().is_empty());
        let room: Vec<f64> = with_room(3).unwrap();
        assert!(room.is_empty() && room.capacity() >= 3);
        // More than any address space holds: an error, not an abort and not
        // a short buffer.
        assert!(zeroed(u64::MAX).is_err());
        assert!(zeroed(1 << 63).is_err());
        assert!(with_room::<f64>(u64::MAX / 2).is_err());
        assert!(with_room::<u8>(u64::MAX).is_err());
        // On a 32-bit target (wasm32) 2^32 + 16 used to become 16.
        #[cfg(target_pointer_width = "32")]
        {
            assert!(to_usize((1 << 32) + 16).is_err());
            assert!(zeroed((1 << 32) + 16).is_err());
        }
    }
}
