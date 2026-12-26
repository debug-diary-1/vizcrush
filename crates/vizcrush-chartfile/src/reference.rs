//! Brute-force reference: every level record and every viewport answer
//! recomputed from the raw columns by the definitions in the format, point by
//! point. Nothing here shares code with the builder or the reader's viewport
//! paths; tests and `vzc verify` compare the two.

use crate::reader::{Columns, ViewMode};

/// `[first, last, min, max]` of each uniform bucket of `bucket` samples.
pub fn reference_level_uniform(ys: &[f64], bucket: u64) -> Vec<[f64; 4]> {
    let mut out = Vec::new();
    if bucket == 0 {
        return out;
    }
    let mut i = 0usize;
    while i < ys.len() {
        let end = ys
            .len()
            .min(i.saturating_add(usize::try_from(bucket).unwrap_or(usize::MAX)));
        let mut rec = [ys[i], ys[end - 1], ys[i], ys[i]];
        for &v in &ys[i..end] {
            if v < rec[2] {
                rec[2] = v;
            }
            if v > rec[3] {
                rec[3] = v;
            }
        }
        out.push(rec);
        i = end;
    }
    out
}

/// One explicit-mode record, recomputed.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RefRecord {
    pub x_first: f64,
    pub x_last: f64,
    pub start: u64,
    pub first: f64,
    pub last: f64,
    pub min: f64,
    pub max: f64,
}

/// Non-empty buckets of width `d` from `origin`, ascending.
pub fn reference_level_explicit(xs: &[f64], ys: &[f64], origin: f64, d: f64) -> Vec<RefRecord> {
    let mut out: Vec<RefRecord> = Vec::new();
    let mut current = f64::NAN;
    for (i, (&x, &y)) in xs.iter().zip(ys).enumerate() {
        let k = ((x - origin) / d).floor();
        match out.last_mut() {
            Some(rec) if k == current => {
                rec.x_last = x;
                rec.last = y;
                if y < rec.min {
                    rec.min = y;
                }
                if y > rec.max {
                    rec.max = y;
                }
            }
            _ => {
                current = k;
                out.push(RefRecord {
                    x_first: x,
                    x_last: x,
                    start: i as u64,
                    first: y,
                    last: y,
                    min: y,
                    max: y,
                });
            }
        }
    }
    out
}

/// Number of non-empty buckets of width `d` from `origin`.
pub fn reference_bucket_count(xs: &[f64], origin: f64, d: f64) -> u64 {
    let mut count = 0u64;
    let mut current = f64::NAN;
    for (i, &x) in xs.iter().enumerate() {
        let k = ((x - origin) / d).floor();
        if i == 0 || k != current {
            count += 1;
            current = k;
        }
    }
    count
}

/// Default uniform ladder (§2.3), coarsest first.
pub fn reference_uniform_ladder(n: u64, base: u64) -> Vec<u64> {
    let mut sizes = Vec::new();
    for first in [base, base / 2 * 3] {
        let mut size = first;
        // ceil(n / size) >= 2 exactly when size < n.
        while size > 0 && n.div_ceil(size) >= 2 {
            sizes.push(size);
            size = match size.checked_mul(2) {
                Some(s) => s,
                None => break,
            };
        }
    }
    sizes.sort_unstable_by(|a, b| b.cmp(a));
    sizes
}

/// `D0` of the default explicit ladder (§2.3), straight from its definition.
pub fn reference_d0(xs: &[f64], base: u64) -> Option<f64> {
    let n = xs.len() as u64;
    if n == 0 {
        return None;
    }
    let origin = xs[0];
    let span = xs[xs.len() - 1] - origin;
    if span.is_nan() || span <= 0.0 {
        return None;
    }
    let widths: Vec<f64> = (0..=52u32).map(|p| span / (1u64 << p) as f64).collect();
    let counts: Vec<u64> = widths
        .iter()
        .map(|width| {
            if *width > 0.0 {
                reference_bucket_count(xs, origin, *width)
            } else {
                u64::MAX
            }
        })
        .collect();
    d0_from_counts(&widths, &counts, n.div_ceil(base))
}

/// The `D0` rule given `widths[p] = span / 2^p` and their bucket counts
/// `counts[p]` for `p = 0 … 52` (entry 0 is unused): `P` is the largest `p`
/// with `counts[p] <= limit`, searching upwards from 1 and stopping at the
/// first failure; `D0` is the width of the smallest `p` with
/// `counts[p] == counts[P]`.
pub fn d0_from_counts(widths: &[f64], counts: &[u64], limit: u64) -> Option<f64> {
    let mut top = None;
    for p in 1..=52 {
        if widths[p] > 0.0 && counts[p] <= limit {
            top = Some(p);
        } else {
            break;
        }
    }
    let top = top?;
    (1..=top)
        .find(|p| counts[*p] == counts[top])
        .map(|p| widths[p])
}

/// Default explicit ladder (§2.3), coarsest first.
pub fn reference_explicit_ladder(xs: &[f64], base: u64) -> Vec<f64> {
    let mut widths = Vec::new();
    let d0 = match reference_d0(xs, base) {
        Some(d0) => d0,
        None => return widths,
    };
    let origin = xs[0];
    let span = xs[xs.len() - 1] - origin;
    for first in [d0, 1.5 * d0] {
        let mut width = first;
        // Any width above the span has a single bucket; go a little past it anyway.
        while width.is_finite() && width <= 4.0 * span {
            if reference_bucket_count(xs, origin, width) >= 2 {
                widths.push(width);
            }
            width *= 2.0;
        }
    }
    widths.sort_by(|a, b| b.total_cmp(a));
    // Two widths that round to the same double are one level.
    widths.dedup();
    widths
}

/// Uniform column edges `b_j = ceil(s + j * spc)`, unclipped, and `spc` (§3.2).
pub fn uniform_edges(start: f64, step: f64, x_min: f64, x_max: f64, width: u64) -> (Vec<f64>, f64) {
    let s = (x_min - start) / step;
    let spc = ((x_max - x_min) / step) / width as f64;
    (
        (0..=width).map(|j| (s + j as f64 * spc).ceil()).collect(),
        spc,
    )
}

/// Explicit column edges `e_j = xMin + j * ((xMax - xMin) / width)` and the column width (§3.2).
pub fn explicit_edges(x_min: f64, x_max: f64, width: u64) -> (Vec<f64>, f64) {
    let column = (x_max - x_min) / width as f64;
    (
        (0..=width).map(|j| x_min + j as f64 * column).collect(),
        column,
    )
}

/// Index of the level §3.3 uses for columns `column` wide: the coarsest with
/// `bucket <= column / 4`, else the finest. `None` when there are no levels.
pub fn choose_level(buckets: &[f64], column: f64) -> Option<usize> {
    for (i, bucket) in buckets.iter().enumerate() {
        if *bucket <= column / 4.0 {
            return Some(i);
        }
    }
    buckets.len().checked_sub(1)
}

/// Column of a point at `v` (a sample index or an `x`): the largest `j` with
/// `edges[j] <= v`, clamped to the first and last column (§3.3).
fn clamped_column(edges: &[f64], v: f64) -> usize {
    let width = edges.len() - 1;
    let below = edges[..width].partition_point(|e| *e <= v);
    below.saturating_sub(1)
}

/// Column `j` with `edges[j] <= v < edges[j + 1]`, if any.
fn column_between(edges: &[f64], v: f64) -> Option<usize> {
    // Edges never decrease, so the ones at or below `v` form a prefix.
    let below = edges.partition_point(|e| *e <= v);
    if below == 0 || below >= edges.len() {
        None
    } else {
        Some(below - 1)
    }
}

enum Rule {
    UniformAligned {
        bucket: u64,
        k0: i64,
        m: u64,
    },
    UniformEdges {
        edges: Vec<f64>,
        bucket: Option<u64>,
    },
    ExplicitAligned {
        origin: f64,
        d: f64,
        k0: i64,
        m: u64,
    },
    ExplicitEdges {
        edges: Vec<f64>,
        level: Option<(f64, f64)>,
    },
}

#[derive(Clone, Copy)]
struct Cell {
    x_first: f64,
    x_last: f64,
    first: f64,
    last: f64,
    min: f64,
    max: f64,
    count: u64,
}

/// Point-by-point viewport reduction. Feed points in index order.
pub struct RefScan {
    rule: Rule,
    uniform: Option<(f64, f64)>,
    cells: Vec<Option<Cell>>,
    /// §3.3: the bucket being collected (its index and its reduction so far).
    pending: Option<(f64, Cell)>,
    /// §3.3: sample index of the first and last point of that bucket.
    pending_span: (u64, u64),
    /// §3.3: a drawn bucket reached past the column after the one it starts in.
    too_wide: bool,
}

impl RefScan {
    fn new(rule: Rule, uniform: Option<(f64, f64)>, width: u64) -> RefScan {
        RefScan {
            rule,
            uniform,
            cells: vec![None; width as usize],
            pending: None,
            pending_span: (0, 0),
            too_wide: false,
        }
    }

    /// §3.1, uniform: column `j` is buckets `[k0 + j*m, k0 + (j+1)*m)` of `bucket` samples.
    pub fn uniform_aligned(
        start: f64,
        step: f64,
        bucket: u64,
        k0: i64,
        m: u64,
        width: u64,
    ) -> RefScan {
        RefScan::new(
            Rule::UniformAligned { bucket, k0, m },
            Some((start, step)),
            width,
        )
    }

    /// §3.2 (`bucket` is `None`) or §3.3 (whole buckets of `bucket` samples), uniform.
    pub fn uniform_edges(start: f64, step: f64, edges: Vec<f64>, bucket: Option<u64>) -> RefScan {
        let width = edges.len().saturating_sub(1) as u64;
        RefScan::new(
            Rule::UniformEdges { edges, bucket },
            Some((start, step)),
            width,
        )
    }

    /// §3.1, explicit: points whose bucket index lies in the column's range.
    pub fn explicit_aligned(origin: f64, d: f64, k0: i64, m: u64, width: u64) -> RefScan {
        RefScan::new(Rule::ExplicitAligned { origin, d, k0, m }, None, width)
    }

    /// §3.2 (`level` is `None`) or §3.3 (whole buckets of `(origin, d)`), explicit.
    ///
    /// For §3.3 feed whole buckets: start at the first point of a bucket and
    /// stop after the last point of one.
    pub fn explicit_edges(edges: Vec<f64>, level: Option<(f64, f64)>) -> RefScan {
        let width = edges.len().saturating_sub(1) as u64;
        RefScan::new(Rule::ExplicitEdges { edges, level }, None, width)
    }

    /// Add point `i`. `x` is ignored in uniform mode, where it is `start + i * step`.
    pub fn feed(&mut self, i: u64, x: f64, y: f64) {
        let width = self.cells.len() as i128;
        let x = match self.uniform {
            Some((start, step)) => start + i as f64 * step,
            None => x,
        };
        let point = Cell {
            x_first: x,
            x_last: x,
            first: y,
            last: y,
            min: y,
            max: y,
            count: 1,
        };
        // §3.3 works on whole buckets: collect the bucket, place it when it ends.
        let key = match &self.rule {
            Rule::UniformEdges {
                bucket: Some(size), ..
            } => Some((i / size) as f64),
            Rule::ExplicitEdges {
                level: Some((origin, d)),
                ..
            } => Some(((x - origin) / d).floor()),
            _ => None,
        };
        if let Some(key) = key {
            match &mut self.pending {
                Some((current, cell)) if *current == key => {
                    absorb(cell, &point);
                    self.pending_span.1 = i;
                }
                _ => {
                    self.place_pending();
                    self.pending = Some((key, point));
                    self.pending_span = (i, i);
                }
            }
            return;
        }
        let column = match &self.rule {
            Rule::UniformAligned { bucket, k0, m } => {
                let rel = i128::from(i / bucket) - i128::from(*k0);
                let j = rel.div_euclid(i128::from(*m));
                (j >= 0 && j < width).then_some(j as usize)
            }
            Rule::UniformEdges { edges, .. } => column_between(edges, i as f64),
            Rule::ExplicitAligned { origin, d, k0, m } => {
                let k = ((x - origin) / d).floor();
                let rel = k as i128 - i128::from(*k0);
                let j = rel.div_euclid(i128::from(*m));
                (j >= 0 && j < width).then_some(j as usize)
            }
            Rule::ExplicitEdges { edges, .. } => column_between(edges, x),
        };
        if let Some(j) = column {
            self.merge(j, &point);
        }
    }

    /// §3.3: a finished bucket is drawn when it overlaps the viewport, in the
    /// column where it starts, or in column 0 when it starts before the viewport.
    fn place_pending(&mut self) {
        let (key, cell) = match self.pending.take() {
            Some(pending) => pending,
            None => return,
        };
        // (drawn, where the bucket starts, its first and last point) by the rule.
        let (edges, drawn, begin, ends) = match &self.rule {
            Rule::UniformEdges {
                edges,
                bucket: Some(size),
            } => {
                // The bucket's nominal extent is [k*S, (k+1)*S); its points are
                // the samples actually present.
                let begin = key * *size as f64;
                let end = (key + 1.0) * *size as f64;
                let drawn = end > edges[0] && begin < edges[edges.len() - 1];
                let ends = (self.pending_span.0 as f64, self.pending_span.1 as f64);
                (edges, drawn, begin, ends)
            }
            Rule::ExplicitEdges {
                edges,
                level: Some(_),
            } => {
                let drawn = cell.x_last >= edges[0] && cell.x_first < edges[edges.len() - 1];
                (edges, drawn, cell.x_first, (cell.x_first, cell.x_last))
            }
            _ => return,
        };
        if !drawn {
            return;
        }
        // A drawn bucket may reach at most into the column after its own.
        if clamped_column(edges, ends.1) > clamped_column(edges, ends.0) + 1 {
            self.too_wide = true;
        }
        let j = if begin < edges[0] {
            0
        } else {
            match column_between(edges, begin) {
                Some(j) => j,
                None => return,
            }
        };
        self.merge(j, &cell);
    }

    fn merge(&mut self, j: usize, piece: &Cell) {
        match &mut self.cells[j] {
            Some(cell) => absorb(cell, piece),
            empty => *empty = Some(*piece),
        }
    }

    /// The per-column arrays of a §3.3 scan, or `None` when a drawn bucket
    /// reaches past the column after the one it starts in (the viewport is
    /// then answered raw).
    pub fn finish_approximate(mut self) -> Option<Columns> {
        self.place_pending();
        if self.too_wide {
            None
        } else {
            Some(self.finish())
        }
    }

    /// The per-column arrays.
    pub fn finish(mut self) -> Columns {
        self.place_pending();
        let mut columns = Columns::new(self.cells.len());
        for (j, cell) in self.cells.iter().enumerate() {
            if let Some(cell) = cell {
                columns.x_first[j] = cell.x_first;
                columns.x_last[j] = cell.x_last;
                columns.first[j] = cell.first;
                columns.last[j] = cell.last;
                columns.min[j] = cell.min;
                columns.max[j] = cell.max;
                columns.count[j] = cell.count;
            }
        }
        columns
    }
}

/// Append `piece` (later points) to `cell`. Strict comparisons: of equal
/// values the earlier one stays.
fn absorb(cell: &mut Cell, piece: &Cell) {
    cell.x_last = piece.x_last;
    cell.last = piece.last;
    if piece.min < cell.min {
        cell.min = piece.min;
    }
    if piece.max > cell.max {
        cell.max = piece.max;
    }
    cell.count += piece.count;
}

/// The canonical polyline of §3.4, written out independently of the reader.
pub fn reference_polyline(columns: &Columns) -> (Vec<f64>, Vec<f64>) {
    let mut xs = Vec::new();
    let mut ys = Vec::new();
    for j in 0..columns.count.len() {
        if columns.count[j] == 1 {
            xs.push(columns.x_first[j]);
            ys.push(columns.first[j]);
        } else if columns.count[j] >= 2 {
            let mid = columns.x_first[j] + (columns.x_last[j] - columns.x_first[j]) / 2.0;
            xs.push(columns.x_first[j]);
            ys.push(columns.first[j]);
            xs.push(mid);
            ys.push(columns.min[j]);
            xs.push(mid);
            ys.push(columns.max[j]);
            xs.push(columns.x_last[j]);
            ys.push(columns.last[j]);
        }
    }
    (xs, ys)
}

/// Brute-force M4 of a whole series under an arbitrary column assignment.
pub fn reference_m4(
    xs: &[f64],
    ys: &[f64],
    width: usize,
    mut column_of: impl FnMut(usize, f64) -> Option<usize>,
) -> Columns {
    let mut columns = Columns::new(width);
    for (i, (&x, &y)) in xs.iter().zip(ys).enumerate() {
        if let Some(j) = column_of(i, x).filter(|j| *j < width) {
            if columns.count[j] == 0 {
                columns.x_first[j] = x;
                columns.first[j] = y;
                columns.min[j] = y;
                columns.max[j] = y;
            }
            if y < columns.min[j] {
                columns.min[j] = y;
            }
            if y > columns.max[j] {
                columns.max[j] = y;
            }
            columns.x_last[j] = x;
            columns.last[j] = y;
            columns.count[j] += 1;
        }
    }
    columns
}

/// Aligned uniform viewport over a whole in-memory series.
pub fn reference_uniform_aligned(
    ys: &[f64],
    start: f64,
    step: f64,
    bucket: u64,
    k0: i64,
    m: u64,
    width: u64,
) -> Columns {
    let mut scan = RefScan::uniform_aligned(start, step, bucket, k0, m, width);
    for (i, &y) in ys.iter().enumerate() {
        scan.feed(i as u64, 0.0, y);
    }
    scan.finish()
}

/// Aligned explicit viewport over a whole in-memory series.
pub fn reference_explicit_aligned(
    xs: &[f64],
    ys: &[f64],
    origin: f64,
    d: f64,
    k0: i64,
    m: u64,
    width: u64,
) -> Columns {
    let mut scan = RefScan::explicit_aligned(origin, d, k0, m, width);
    for (i, (&x, &y)) in xs.iter().zip(ys).enumerate() {
        scan.feed(i as u64, x, y);
    }
    scan.finish()
}

#[allow(clippy::too_many_arguments)]
/// Arbitrary uniform viewport over a whole in-memory series: decides between
/// raw and approximate exactly as §3.2 and §3.3 say (including the fall back
/// to raw when a drawn bucket is too wide for its column). `buckets` are the level
/// sizes, coarsest first. Returns the mode, the level index used, and the columns.
pub fn reference_uniform_view(
    ys: &[f64],
    start: f64,
    step: f64,
    buckets: &[f64],
    x_min: f64,
    x_max: f64,
    width: u64,
    raw_limit: u64,
) -> (ViewMode, Option<usize>, Columns) {
    let (edges, spc) = uniform_edges(start, step, x_min, x_max, width);
    let held = (0..ys.len())
        .filter(|i| edges[0] <= *i as f64 && (*i as f64) < edges[width as usize])
        .count() as u64;
    let level = if held <= raw_limit {
        None
    } else {
        choose_level(buckets, spc)
    };
    if let Some(level) = level {
        let bucket = Some(buckets[level] as u64);
        let mut scan = RefScan::uniform_edges(start, step, edges.clone(), bucket);
        for (i, &y) in ys.iter().enumerate() {
            scan.feed(i as u64, 0.0, y);
        }
        if let Some(columns) = scan.finish_approximate() {
            return (ViewMode::Approximate, Some(level), columns);
        }
    }
    let mut scan = RefScan::uniform_edges(start, step, edges, None);
    for (i, &y) in ys.iter().enumerate() {
        scan.feed(i as u64, 0.0, y);
    }
    (ViewMode::Raw, None, scan.finish())
}

#[allow(clippy::too_many_arguments)]
/// Arbitrary explicit viewport over a whole in-memory series; see
/// [`reference_uniform_view`]. `buckets` are the level widths, coarsest first.
pub fn reference_explicit_view(
    xs: &[f64],
    ys: &[f64],
    origin: f64,
    buckets: &[f64],
    x_min: f64,
    x_max: f64,
    width: u64,
    raw_limit: u64,
) -> (ViewMode, Option<usize>, Columns) {
    let (edges, column) = explicit_edges(x_min, x_max, width);
    let held = xs
        .iter()
        .filter(|x| edges[0] <= **x && **x < edges[width as usize])
        .count() as u64;
    let level = if held <= raw_limit {
        None
    } else {
        choose_level(buckets, column)
    };
    if let Some(level) = level {
        let mut scan = RefScan::explicit_edges(edges.clone(), Some((origin, buckets[level])));
        for (i, (&x, &y)) in xs.iter().zip(ys).enumerate() {
            scan.feed(i as u64, x, y);
        }
        if let Some(columns) = scan.finish_approximate() {
            return (ViewMode::Approximate, Some(level), columns);
        }
    }
    let mut scan = RefScan::explicit_edges(edges, None);
    for (i, (&x, &y)) in xs.iter().zip(ys).enumerate() {
        scan.feed(i as u64, x, y);
    }
    (ViewMode::Raw, None, scan.finish())
}
