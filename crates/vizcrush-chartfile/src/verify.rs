//! Whole-file verification: every level record re-derived from the raw
//! columns by definition, and random viewports of each kind compared with the
//! brute-force reference.

use crate::error::{Error, Result};
use crate::fixture::Mulberry32;
use crate::header::{Mode, XInfo};
use crate::reader::{Aligned, Columns, Reader, Record, Source, View, ViewMode};
use crate::reference::{
    choose_level, d0_from_counts, explicit_edges, reference_polyline, reference_uniform_ladder,
    uniform_edges, RefScan,
};

/// What to check.
#[derive(Clone, Debug)]
pub struct VerifyOptions {
    /// Random viewports per kind (aligned, narrow, wide).
    pub viewports: u64,
    pub seed: u32,
    /// Also require the default ladder of this base (§2.3); `None` accepts any ladder.
    pub ladder_base: Option<u64>,
}

impl Default for VerifyOptions {
    fn default() -> Self {
        VerifyOptions {
            viewports: 100,
            seed: 1,
            ladder_base: Some(64),
        }
    }
}

/// Outcome of [`verify`].
#[derive(Clone, Debug, Default)]
pub struct VerifyReport {
    pub points: u64,
    pub levels: usize,
    /// Level records compared with the raw columns.
    pub records: u64,
    /// Viewports compared, by the mode the reader answered in.
    pub aligned: u64,
    pub raw: u64,
    pub approximate: u64,
    /// Human-readable mismatches (the first few) and their total number.
    pub problems: Vec<String>,
    pub problem_count: u64,
}

impl VerifyReport {
    pub fn ok(&self) -> bool {
        self.problem_count == 0
    }

    fn problem(&mut self, message: String) {
        self.problem_count += 1;
        if self.problems.len() < 20 {
            self.problems.push(message);
        }
    }
}

const CHUNK: u64 = 1 << 16;

/// Sequential access to one level's stored records.
struct Cursor {
    level: usize,
    next: u64,
    total: u64,
    buf: Vec<Record>,
    pos: usize,
}

impl Cursor {
    fn new(level: usize, total: u64) -> Cursor {
        Cursor {
            level,
            next: 0,
            total,
            buf: Vec::new(),
            pos: 0,
        }
    }

    fn take<S: Source>(&mut self, reader: &mut Reader<S>) -> Result<Option<Record>> {
        if self.pos == self.buf.len() {
            if self.next >= self.total {
                return Ok(None);
            }
            let end = (self.next + 4096).min(self.total);
            self.buf = reader.read_records(self.level, self.next, end)?;
            self.pos = 0;
            self.next = end;
        }
        let record = self.buf[self.pos];
        self.pos += 1;
        Ok(Some(record))
    }

    fn consumed(&self) -> u64 {
        self.next - (self.buf.len() - self.pos) as u64
    }
}

fn same(a: f64, b: f64) -> bool {
    a.to_bits() == b.to_bits()
}

/// Check a file: header against the raw columns, every level record, the
/// directories, optionally the default ladder, then random viewports.
pub fn verify<S: Source>(reader: &mut Reader<S>, options: &VerifyOptions) -> Result<VerifyReport> {
    let mut report = VerifyReport {
        points: reader.header().count,
        levels: reader.header().levels.len(),
        ..Default::default()
    };
    let levels = match reader.header().mode {
        Mode::Uniform => verify_uniform_levels(reader, options, &mut report),
        Mode::Explicit => verify_explicit_levels(reader, options, &mut report),
    };
    rejected(&mut report, levels)?;
    let mut rng = Mulberry32(options.seed);
    for _ in 0..options.viewports {
        let viewports = aligned_viewport(reader, &mut rng, &mut report)
            .and_then(|()| range_viewport(reader, &mut rng, false, &mut report))
            .and_then(|()| range_viewport(reader, &mut rng, true, &mut report));
        if rejected(&mut report, viewports)? {
            break;
        }
    }
    Ok(report)
}

/// A file the reader refuses as corrupt is a finding of the check, not a
/// failure to run it. Returns whether that happened.
fn rejected(report: &mut VerifyReport, result: Result<()>) -> Result<bool> {
    match result {
        Ok(()) => Ok(false),
        Err(Error::Format(message)) => {
            report.problem(format!("the reader rejects the file: {message}"));
            Ok(true)
        }
        Err(other) => Err(other),
    }
}

fn check_extremes(
    report: &mut VerifyReport,
    what: &str,
    stored: (f64, f64),
    actual: Option<(f64, f64)>,
) {
    if let Some((min, max)) = actual {
        if stored.0 != min || stored.1 != max {
            report.problem(format!(
                "header {what}.min/{what}.max are {}/{} but the raw column has {min}/{max}",
                stored.0, stored.1
            ));
        }
    }
}

fn verify_uniform_levels<S: Source>(
    reader: &mut Reader<S>,
    options: &VerifyOptions,
    report: &mut VerifyReport,
) -> Result<()> {
    let header = reader.header().clone();
    let n = header.count;
    if let Some(base) = options.ladder_base {
        let expected = reference_uniform_ladder(n, base);
        let stored: Vec<u64> = header.levels.iter().map(|l| l.bucket as u64).collect();
        if expected != stored {
            report.problem(format!(
                "levels {stored:?} are not the default base-{base} ladder {expected:?}"
            ));
        }
    }
    struct State {
        bucket: u64,
        acc: Option<[f64; 4]>,
        cursor: Cursor,
        index: u64,
    }
    let mut states: Vec<State> = header
        .levels
        .iter()
        .enumerate()
        .map(|(i, l)| State {
            bucket: l.bucket as u64,
            acc: None,
            cursor: Cursor::new(i, l.records),
            index: 0,
        })
        .collect();
    let mut extremes: Option<(f64, f64)> = None;
    let mut c0 = 0u64;
    while c0 < n {
        let c1 = (c0 + CHUNK).min(n);
        let ys = reader.read_y(c0, c1)?;
        for (i, &v) in ys.iter().enumerate() {
            if !v.is_finite() {
                report.problem(format!("y[{}] is not finite", c0 + i as u64));
            }
            extremes = Some(match extremes {
                None => (v, v),
                Some((min, max)) => (if v < min { v } else { min }, if v > max { v } else { max }),
            });
        }
        for state in &mut states {
            let mut i = c0;
            while i < c1 {
                let bucket_end = (i / state.bucket + 1) * state.bucket;
                let seg_end = bucket_end.min(c1);
                let seg = &ys[(i - c0) as usize..(seg_end - c0) as usize];
                let mut acc = state.acc.unwrap_or([seg[0], seg[0], seg[0], seg[0]]);
                for &v in seg {
                    if v < acc[2] {
                        acc[2] = v;
                    }
                    if v > acc[3] {
                        acc[3] = v;
                    }
                }
                acc[1] = seg[seg.len() - 1];
                i = seg_end;
                if i == bucket_end || i == n {
                    state.acc = None;
                    match state.cursor.take(reader)? {
                        Some(r) => {
                            report.records += 1;
                            if !(same(r.first, acc[0])
                                && same(r.last, acc[1])
                                && same(r.min, acc[2])
                                && same(r.max, acc[3]))
                            {
                                report.problem(format!(
                                    "level bucket={} record {}: stored [{}, {}, {}, {}], raw column gives {:?}",
                                    state.bucket, state.index, r.first, r.last, r.min, r.max, acc
                                ));
                            }
                        }
                        None => report
                            .problem(format!("level bucket={} has too few records", state.bucket)),
                    }
                    state.index += 1;
                } else {
                    state.acc = Some(acc);
                }
            }
        }
        c0 = c1;
    }
    for state in &states {
        if state.cursor.consumed() != state.cursor.total {
            report.problem(format!(
                "level bucket={} has records beyond the last bucket",
                state.bucket
            ));
        }
    }
    check_extremes(report, "y", (header.y.min, header.y.max), extremes);
    Ok(())
}

fn verify_explicit_levels<S: Source>(
    reader: &mut Reader<S>,
    options: &VerifyOptions,
    report: &mut VerifyReport,
) -> Result<()> {
    let header = reader.header().clone();
    let n = header.count;
    let origin = header.origin.unwrap_or(0.0);
    let (x_min, x_max) = match header.x {
        XInfo::Explicit { min, max, .. } => (min, max),
        XInfo::Uniform { .. } => (0.0, 0.0),
    };
    struct Open {
        k: f64,
        x_first: f64,
        x_last: f64,
        start: u64,
        acc: [f64; 4],
    }
    struct State {
        d: f64,
        open: Option<Open>,
        cursor: Cursor,
        index: u64,
        dir: Vec<f64>,
        stride: u64,
    }
    fn close<S: Source>(
        state: &mut State,
        reader: &mut Reader<S>,
        report: &mut VerifyReport,
    ) -> Result<()> {
        let open = match state.open.take() {
            Some(open) => open,
            None => return Ok(()),
        };
        match state.cursor.take(reader)? {
            Some(r) => {
                report.records += 1;
                let good = same(r.x_first, open.x_first)
                    && same(r.x_last, open.x_last)
                    && same(r.start, open.start as f64)
                    && same(r.first, open.acc[0])
                    && same(r.last, open.acc[1])
                    && same(r.min, open.acc[2])
                    && same(r.max, open.acc[3]);
                if !good {
                    report.problem(format!(
                        "level bucket={} record {}: stored {:?}, raw columns give xFirst={} xLast={} start={} {:?}",
                        state.d, state.index, r, open.x_first, open.x_last, open.start, open.acc
                    ));
                }
                if state.index.is_multiple_of(state.stride) {
                    let slot = state.index.checked_div(state.stride).unwrap_or(0);
                    let entry = usize::try_from(slot).ok().and_then(|at| state.dir.get(at));
                    if entry.map(|v| same(*v, open.x_first)) != Some(true) {
                        report.problem(format!(
                            "level bucket={} directory entry {slot} is wrong",
                            state.d
                        ));
                    }
                }
            }
            None => report.problem(format!("level bucket={} has too few records", state.d)),
        }
        state.index += 1;
        Ok(())
    }

    let mut states = Vec::new();
    for (i, level) in header.levels.iter().enumerate() {
        let dir = reader.directory(i)?.to_vec();
        let stride = level.dir.as_ref().map(|d| d.stride).unwrap_or(1);
        states.push(State {
            d: level.bucket,
            open: None,
            cursor: Cursor::new(i, level.records),
            index: 0,
            dir,
            stride,
        });
    }

    // Default-ladder check: bucket counts of span / 2^p for p = 1..52, by definition.
    let span = x_max - x_min;
    let ladder = options.ladder_base.is_some() && n > 0 && span > 0.0;
    let mut widths = [0f64; 53];
    let mut last_k = [f64::NAN; 53];
    let mut counts = [0u64; 53];
    for (p, width) in widths.iter_mut().enumerate().skip(1) {
        *width = span / (1u64 << p) as f64;
    }

    let mut y_extremes: Option<(f64, f64)> = None;
    let mut first_x = None;
    let mut previous_x = f64::NEG_INFINITY;
    let mut c0 = 0u64;
    while c0 < n {
        let c1 = (c0 + CHUNK).min(n);
        let xs = reader.read_x(c0, c1)?;
        let ys = reader.read_y(c0, c1)?;
        for (i, (&x, &y)) in xs.iter().zip(&ys).enumerate() {
            let at = c0 + i as u64;
            if !x.is_finite() || !y.is_finite() {
                report.problem(format!("point {at} is not finite"));
            }
            if x < previous_x {
                report.problem(format!("x[{at}] is smaller than the value before it"));
            }
            previous_x = x;
            first_x.get_or_insert(x);
            y_extremes = Some(match y_extremes {
                None => (y, y),
                Some((min, max)) => (if y < min { y } else { min }, if y > max { y } else { max }),
            });
            if ladder {
                for p in 1..=52 {
                    if widths[p] > 0.0 {
                        let k = ((x - x_min) / widths[p]).floor();
                        if at == 0 || k != last_k[p] {
                            counts[p] += 1;
                            last_k[p] = k;
                        }
                    }
                }
            }
        }
        for state in &mut states {
            for (i, (&x, &y)) in xs.iter().zip(&ys).enumerate() {
                let k = ((x - origin) / state.d).floor();
                match &mut state.open {
                    Some(open) if open.k == k => {
                        open.x_last = x;
                        open.acc[1] = y;
                        if y < open.acc[2] {
                            open.acc[2] = y;
                        }
                        if y > open.acc[3] {
                            open.acc[3] = y;
                        }
                    }
                    _ => {
                        close(state, reader, report)?;
                        state.open = Some(Open {
                            k,
                            x_first: x,
                            x_last: x,
                            start: c0 + i as u64,
                            acc: [y, y, y, y],
                        });
                    }
                }
            }
        }
        c0 = c1;
    }
    for state in &mut states {
        close(state, reader, report)?;
        if state.cursor.consumed() != state.cursor.total {
            report.problem(format!(
                "level bucket={} has records beyond the last bucket",
                state.d
            ));
        }
    }
    check_extremes(report, "y", (header.y.min, header.y.max), y_extremes);
    if n > 0 {
        check_extremes(
            report,
            "x",
            (x_min, x_max),
            first_x.map(|first| (first, previous_x)),
        );
    }

    if let Some(base) = options.ladder_base {
        let mut expected: Vec<f64> = Vec::new();
        if ladder {
            if let Some(d0) = d0_from_counts(&widths, &counts, n.div_ceil(base)) {
                for first in [d0, 1.5 * d0] {
                    let mut width = first;
                    // A width has two or more non-empty buckets exactly when it
                    // does not exceed the span (x_0 is in bucket 0, x_{n-1} is not).
                    while width <= span {
                        expected.push(width);
                        width *= 2.0;
                    }
                }
            }
            expected.sort_by(|a, b| b.total_cmp(a));
            // Two widths that round to the same double are one level.
            expected.dedup();
        }
        let stored: Vec<f64> = header.levels.iter().map(|l| l.bucket).collect();
        let matches = stored.len() == expected.len()
            && stored.iter().zip(&expected).all(|(a, b)| same(*a, *b));
        if !matches || (n > 0 && !same(origin, x_min)) {
            report.problem(format!(
                "levels {stored:?} with origin {origin} are not the default base-{base} ladder {expected:?} with origin {x_min}"
            ));
        }
    }
    Ok(())
}

/// A draw in `[0, 1)` with 53 random bits.
fn unit(rng: &mut Mulberry32) -> f64 {
    let hi = u64::from(rng.next_u32() >> 6);
    let lo = u64::from(rng.next_u32() >> 5);
    ((hi << 27) | lo) as f64 / (1u64 << 53) as f64
}

fn below(rng: &mut Mulberry32, bound: u64) -> u64 {
    if bound == 0 {
        return 0;
    }
    ((u64::from(rng.next_u32()) << 32) | u64::from(rng.next_u32())) % bound
}

/// Feed raw points `[i0, i1)` to a reference scan.
fn feed<S: Source>(reader: &mut Reader<S>, scan: &mut RefScan, i0: u64, i1: u64) -> Result<()> {
    let explicit = reader.header().mode == Mode::Explicit;
    let mut i = i0;
    while i < i1 {
        let end = (i + CHUNK).min(i1);
        let ys = reader.read_y(i, end)?;
        if explicit {
            let xs = reader.read_x(i, end)?;
            for (offset, (x, y)) in xs.into_iter().zip(ys).enumerate() {
                scan.feed(i + offset as u64, x, y);
            }
        } else {
            for (offset, y) in ys.into_iter().enumerate() {
                scan.feed(i + offset as u64, 0.0, y);
            }
        }
        i = end;
    }
    Ok(())
}

/// First point index for which `holds(x)` is true, given that it is false for
/// a prefix and true for the rest.
fn first_index<S: Source>(reader: &mut Reader<S>, holds: impl Fn(f64) -> bool) -> Result<u64> {
    let mut lo = 0u64;
    let mut hi = reader.header().count;
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        let x = reader.read_x(mid, mid + 1)?;
        if holds(x[0]) {
            hi = mid;
        } else {
            lo = mid + 1;
        }
    }
    Ok(lo)
}

fn compare(
    report: &mut VerifyReport,
    what: &str,
    view: &View,
    mode: ViewMode,
    level: Option<usize>,
    expected: &Columns,
) {
    match view.mode {
        ViewMode::Aligned => report.aligned += 1,
        ViewMode::Raw => report.raw += 1,
        ViewMode::Approximate => report.approximate += 1,
    }
    if view.mode != mode || view.level != level || view.exact != (mode != ViewMode::Approximate) {
        report.problem(format!(
            "{what}: answered as {} on level {:?} (exact={}), expected {} on level {:?}",
            view.mode.name(),
            view.level,
            view.exact,
            mode.name(),
            level
        ));
        return;
    }
    if !view.columns.same_as(expected) {
        let j = (0..expected.width())
            .find(|j| {
                view.columns.count[*j] != expected.count[*j]
                    || !same(view.columns.first[*j], expected.first[*j])
                    || !same(view.columns.last[*j], expected.last[*j])
                    || !same(view.columns.min[*j], expected.min[*j])
                    || !same(view.columns.max[*j], expected.max[*j])
                    || !same(view.columns.x_first[*j], expected.x_first[*j])
                    || !same(view.columns.x_last[*j], expected.x_last[*j])
            })
            .unwrap_or(0);
        report.problem(format!(
            "{what}: column {j} differs from brute force: got count={} first={} last={} min={} max={} x={}..{}, expected count={} first={} last={} min={} max={} x={}..{}",
            view.columns.count[j],
            view.columns.first[j],
            view.columns.last[j],
            view.columns.min[j],
            view.columns.max[j],
            view.columns.x_first[j],
            view.columns.x_last[j],
            expected.count[j],
            expected.first[j],
            expected.last[j],
            expected.min[j],
            expected.max[j],
            expected.x_first[j],
            expected.x_last[j],
        ));
        return;
    }
    let (xs, ys) = reference_polyline(expected);
    let same_line = xs.len() == view.x.len()
        && ys.len() == view.y.len()
        && xs.iter().zip(&view.x).all(|(a, b)| same(*a, *b))
        && ys.iter().zip(&view.y).all(|(a, b)| same(*a, *b));
    if !same_line {
        report.problem(format!("{what}: the polyline differs from brute force"));
    }
}

fn aligned_viewport<S: Source>(
    reader: &mut Reader<S>,
    rng: &mut Mulberry32,
    report: &mut VerifyReport,
) -> Result<()> {
    let header = reader.header().clone();
    if header.levels.is_empty() {
        return Ok(());
    }
    let level = below(rng, header.levels.len() as u64) as usize;
    let m = [1u64, 1, 1, 2, 3, 7][below(rng, 6) as usize];
    let width = 1 + below(rng, 2000);
    let total = width * m;
    let info = &header.levels[level];
    let n = header.count;
    match header.x {
        XInfo::Uniform { start, step } => {
            let bucket = info.bucket as u64;
            let k0 = below(rng, info.records + total + 2) as i64 - total as i64 - 1;
            let aligned = Aligned {
                level,
                first_bucket: k0,
                buckets_per_column: m,
            };
            let view = reader.view_aligned(&aligned, width)?;
            let mut scan = RefScan::uniform_aligned(start, step, bucket, k0, m, width);
            let lo = (k0.max(0) as u64).saturating_mul(bucket).min(n);
            let hi = ((k0 + total as i64).max(0) as u64)
                .saturating_mul(bucket)
                .min(n);
            feed(reader, &mut scan, lo, hi)?;
            let what = format!("aligned viewport level={level} firstBucket={k0} bucketsPerColumn={m} width={width}");
            compare(
                report,
                &what,
                &view,
                ViewMode::Aligned,
                Some(level),
                &scan.finish(),
            );
        }
        XInfo::Explicit { max, .. } => {
            let origin = header.origin.unwrap_or(0.0);
            let d = info.bucket;
            let buckets = (((max - origin) / d).floor().max(0.0) as u64)
                .saturating_add(1)
                .min(1 << 60);
            let k0 = below(rng, buckets + total + 2) as i64 - total as i64 - 1;
            let aligned = Aligned {
                level,
                first_bucket: k0,
                buckets_per_column: m,
            };
            let view = reader.view_aligned(&aligned, width)?;
            let mut scan = RefScan::explicit_aligned(origin, d, k0, m, width);
            let end = k0 + total as i64;
            let lo = first_index(reader, |x| ((x - origin) / d).floor() >= k0 as f64)?;
            let hi = first_index(reader, |x| ((x - origin) / d).floor() >= end as f64)?;
            feed(reader, &mut scan, lo, hi.max(lo))?;
            let what = format!("aligned viewport level={level} firstBucket={k0} bucketsPerColumn={m} width={width}");
            compare(
                report,
                &what,
                &view,
                ViewMode::Aligned,
                Some(level),
                &scan.finish(),
            );
        }
    }
    Ok(())
}

fn range_viewport<S: Source>(
    reader: &mut Reader<S>,
    rng: &mut Mulberry32,
    wide: bool,
    report: &mut VerifyReport,
) -> Result<()> {
    let header = reader.header().clone();
    let n = header.count;
    let width = 1 + below(rng, 2000);
    // Mostly the default raw limit, sometimes an explicit one.
    let raw_limit = if below(rng, 4) == 0 {
        Some(below(rng, 200 * width))
    } else {
        None
    };
    let limit = raw_limit.unwrap_or(64 * width);
    let buckets: Vec<f64> = header.levels.iter().map(|l| l.bucket).collect();
    match header.x {
        XInfo::Uniform { start, step } => {
            // Viewport length in samples, then a left edge that may hang off either end.
            let length = if wide {
                let lo = 64.0 * width as f64;
                let hi = (2.0 * n as f64).max(2.0 * lo);
                lo * (hi / lo).powf(unit(rng))
            } else {
                1.0 + unit(rng) * (64.0 * width as f64 - 1.0)
            };
            let left = unit(rng) * (n as f64 + length) - length;
            let x_min = start + left * step;
            let x_max = start + (left + length) * step;
            if !(x_min.is_finite() && x_max.is_finite() && x_max > x_min) {
                return Ok(());
            }
            let view = reader.view(x_min, x_max, width, raw_limit)?;
            let (edges, spc) = uniform_edges(start, step, x_min, x_max, width);
            let clip = |b: f64| -> u64 {
                if b >= n as f64 {
                    n
                } else if b > 0.0 {
                    b as u64
                } else {
                    0
                }
            };
            let (b0, b1) = (clip(edges[0]), clip(edges[width as usize]));
            let what = format!("viewport xMin={x_min} xMax={x_max} width={width} rawLimit={limit}");
            let level = if b1.saturating_sub(b0) <= limit {
                None
            } else {
                choose_level(&buckets, spc)
            };
            let mut approximate = None;
            if let Some(level) = level {
                // Whole buckets, from the one holding sample b_0 to the last
                // one starting before b_width.
                let bucket = buckets[level] as u64;
                let mut scan = RefScan::uniform_edges(start, step, edges.clone(), Some(bucket));
                let lo = b0 / bucket * bucket;
                let hi = b1.div_ceil(bucket).saturating_mul(bucket).min(n);
                feed(reader, &mut scan, lo, hi.max(lo))?;
                // `None` when a bucket is too wide for its column: raw instead.
                approximate = scan.finish_approximate().map(|columns| (level, columns));
            }
            if let Some((level, columns)) = approximate {
                compare(
                    report,
                    &what,
                    &view,
                    ViewMode::Approximate,
                    Some(level),
                    &columns,
                );
            } else {
                let mut scan = RefScan::uniform_edges(start, step, edges, None);
                feed(reader, &mut scan, b0, b1.max(b0))?;
                compare(report, &what, &view, ViewMode::Raw, None, &scan.finish());
            }
        }
        XInfo::Explicit { min, max, .. } => {
            if n == 0 {
                return Ok(());
            }
            let span = max - min;
            let (x_min, x_max) = if wide || span <= 0.0 {
                let length = if span > 0.0 {
                    span * 1.3 * 10f64.powf(-4.0 * unit(rng))
                } else {
                    1.0 + unit(rng)
                };
                let left =
                    min - 0.15 * length + unit(rng) * (span + 0.3 * length - length).max(0.0);
                (left, left + length)
            } else {
                let a = below(rng, n);
                let b = (a + 1 + below(rng, 64 * width)).min(n - 1);
                let xa = reader.read_x(a, a + 1)?[0];
                let xb = reader.read_x(b, b + 1)?[0];
                let length = if xb > xa {
                    (xb - xa) * (0.5 + unit(rng))
                } else {
                    1.0
                };
                let left = xa - length * unit(rng) * if below(rng, 8) == 0 { 1.0 } else { 0.01 };
                (left, left + length)
            };
            if !(x_min.is_finite() && x_max.is_finite() && x_max > x_min) {
                return Ok(());
            }
            let view = reader.view(x_min, x_max, width, raw_limit)?;
            let (edges, column) = explicit_edges(x_min, x_max, width);
            let (e0, e1) = (edges[0], edges[width as usize]);
            let i0 = first_index(reader, |x| x >= e0)?;
            let i1 = first_index(reader, |x| x >= e1)?.max(i0);
            let what = format!("viewport xMin={x_min} xMax={x_max} width={width} rawLimit={limit}");
            let level = if i1 - i0 <= limit {
                None
            } else {
                choose_level(&buckets, column)
            };
            let mut approximate = None;
            if let Some(level) = level {
                let origin = header.origin.unwrap_or(0.0);
                let d = buckets[level];
                let index = move |x: f64| ((x - origin) / d).floor();
                // Start at the first point of the bucket holding point i0, end
                // after the last point of the bucket holding point i1 - 1.
                let k_first = index(reader.read_x(i0, i0 + 1)?[0]);
                let lo = first_index(reader, |x| index(x) >= k_first)?;
                let k_last = index(reader.read_x(i1 - 1, i1)?[0]);
                let hi = first_index(reader, |x| index(x) > k_last)?;
                let mut scan = RefScan::explicit_edges(edges.clone(), Some((origin, d)));
                feed(reader, &mut scan, lo, hi.max(lo))?;
                // `None` when a bucket is too wide for its column: raw instead.
                approximate = scan.finish_approximate().map(|columns| (level, columns));
            }
            if let Some((level, columns)) = approximate {
                compare(
                    report,
                    &what,
                    &view,
                    ViewMode::Approximate,
                    Some(level),
                    &columns,
                );
            } else {
                let mut scan = RefScan::explicit_edges(edges, None);
                feed(reader, &mut scan, i0, i1)?;
                compare(report, &what, &view, ViewMode::Raw, None, &scan.finish());
            }
        }
    }
    Ok(())
}
