//! The `.vzc` header: model, canonical writer, parser, validation and layout.

use crate::dtype::Dtype;
use crate::error::{format_err, Error, Result};
use crate::json::{self, Json};

/// First eight bytes of every chart file.
pub const MAGIC: [u8; 8] = [0x89, b'V', b'Z', b'C', 0x0D, 0x0A, 0x1A, 0x0A];
/// The only format version this crate reads and writes.
pub const VERSION: u32 = 1;
/// Directory stride the builder writes.
pub const DIR_STRIDE: u64 = 512;
/// Counts, offsets and lengths stay below this (2^53).
pub const MAX_SAFE: u64 = 1 << 53;
/// Bytes before the header JSON (magic, version, header length).
pub const PREAMBLE: u64 = 16;
/// Longest header in bytes (§2.3): a writer refuses to produce a longer one
/// and a reader refuses to load one.
pub const MAX_HEADER: u64 = 64 << 20;

/// How `x` is stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Uniform,
    Explicit,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Mode::Uniform => "uniform",
            Mode::Explicit => "explicit",
        }
    }
}

/// The header's `x` member.
#[derive(Clone, Debug, PartialEq)]
pub enum XInfo {
    Uniform {
        start: f64,
        step: f64,
    },
    Explicit {
        min: f64,
        max: f64,
        offset: u64,
        byte_length: u64,
    },
}

/// The header's `y` member.
#[derive(Clone, Debug, PartialEq)]
pub struct YInfo {
    pub dtype: Dtype,
    pub min: f64,
    pub max: f64,
    pub offset: u64,
    pub byte_length: u64,
}

/// Directory of an explicit level.
#[derive(Clone, Debug, PartialEq)]
pub struct DirInfo {
    pub offset: u64,
    pub byte_length: u64,
    pub stride: u64,
}

/// One entry of the header's `levels`.
#[derive(Clone, Debug, PartialEq)]
pub struct LevelInfo {
    /// Bucket size in samples (uniform, an integer) or width in `x` units (explicit).
    pub bucket: f64,
    pub records: u64,
    pub offset: u64,
    pub byte_length: u64,
    pub dir: Option<DirInfo>,
}

/// A parsed or to-be-written header.
#[derive(Clone, Debug, PartialEq)]
pub struct Header {
    pub mode: Mode,
    pub count: u64,
    pub x: XInfo,
    /// Explicit mode only.
    pub origin: Option<f64>,
    pub y: YInfo,
    pub record_bytes: u64,
    /// Coarsest first.
    pub levels: Vec<LevelInfo>,
    /// `None` when the header has no `meta` member.
    pub meta: Option<Vec<(String, String)>>,
}

/// Size of one level record.
pub fn record_bytes(mode: Mode, dtype: Dtype) -> u64 {
    match mode {
        Mode::Uniform => 4 * dtype.size(),
        Mode::Explicit => align8(24 + 4 * dtype.size()),
    }
}

/// Round up to a multiple of 8.
pub fn align8(v: u64) -> u64 {
    v.saturating_add(7) & !7
}

impl Header {
    /// Serialise exactly as `JSON.stringify` would write the header object.
    pub fn to_json(&self) -> String {
        let mut o = String::with_capacity(256 + self.levels.len() * 96);
        o.push_str("{\"format\":\"vzc\",\"version\":1,\"mode\":");
        json::write_string(&mut o, self.mode.name());
        o.push_str(",\"count\":");
        json::write_u64(&mut o, self.count);
        o.push_str(",\"x\":{");
        match &self.x {
            XInfo::Uniform { start, step } => {
                o.push_str("\"start\":");
                json::write_number(&mut o, *start);
                o.push_str(",\"step\":");
                json::write_number(&mut o, *step);
            }
            XInfo::Explicit {
                min,
                max,
                offset,
                byte_length,
            } => {
                o.push_str("\"dtype\":\"f64\",\"min\":");
                json::write_number(&mut o, *min);
                o.push_str(",\"max\":");
                json::write_number(&mut o, *max);
                o.push_str(",\"offset\":");
                json::write_u64(&mut o, *offset);
                o.push_str(",\"byteLength\":");
                json::write_u64(&mut o, *byte_length);
            }
        }
        o.push('}');
        if let Some(origin) = self.origin {
            o.push_str(",\"origin\":");
            json::write_number(&mut o, origin);
        }
        o.push_str(",\"y\":{\"dtype\":");
        json::write_string(&mut o, self.y.dtype.name());
        o.push_str(",\"min\":");
        json::write_number(&mut o, self.y.min);
        o.push_str(",\"max\":");
        json::write_number(&mut o, self.y.max);
        o.push_str(",\"offset\":");
        json::write_u64(&mut o, self.y.offset);
        o.push_str(",\"byteLength\":");
        json::write_u64(&mut o, self.y.byte_length);
        o.push_str("},\"recordBytes\":");
        json::write_u64(&mut o, self.record_bytes);
        o.push_str(",\"levels\":[");
        for (i, level) in self.levels.iter().enumerate() {
            if i > 0 {
                o.push(',');
            }
            o.push_str("{\"bucket\":");
            json::write_number(&mut o, level.bucket);
            o.push_str(",\"records\":");
            json::write_u64(&mut o, level.records);
            o.push_str(",\"offset\":");
            json::write_u64(&mut o, level.offset);
            o.push_str(",\"byteLength\":");
            json::write_u64(&mut o, level.byte_length);
            if let Some(dir) = &level.dir {
                o.push_str(",\"dir\":{\"offset\":");
                json::write_u64(&mut o, dir.offset);
                o.push_str(",\"byteLength\":");
                json::write_u64(&mut o, dir.byte_length);
                o.push_str(",\"stride\":");
                json::write_u64(&mut o, dir.stride);
                o.push('}');
            }
            o.push('}');
        }
        o.push(']');
        if let Some(meta) = &self.meta {
            o.push_str(",\"meta\":{");
            for (i, (key, value)) in meta.iter().enumerate() {
                if i > 0 {
                    o.push(',');
                }
                json::write_string(&mut o, key);
                o.push(':');
                json::write_string(&mut o, value);
            }
            o.push('}');
        }
        o.push('}');
        o
    }

    /// Place every section (packed, 8-byte aligned, in file order) and return
    /// the header JSON. Section byte lengths must already be set.
    ///
    /// The header's own length moves the offsets it contains, so this iterates
    /// from an empty header to the least fixed point.
    pub fn assign_offsets(&mut self) -> Result<String> {
        let mut header_len = 0u64;
        for _ in 0..64 {
            let mut pos = align8(PREAMBLE + header_len);
            for level in &mut self.levels {
                level.offset = pos;
                pos = align8(pos + level.byte_length);
            }
            for level in &mut self.levels {
                if let Some(dir) = &mut level.dir {
                    dir.offset = pos;
                    pos = align8(pos + dir.byte_length);
                }
            }
            if let XInfo::Explicit {
                offset,
                byte_length,
                ..
            } = &mut self.x
            {
                *offset = pos;
                pos = align8(pos + *byte_length);
            }
            self.y.offset = pos;
            if pos.saturating_add(self.y.byte_length) >= MAX_SAFE {
                return Err(Error::Invalid(
                    "the file would be 2^53 bytes or larger".into(),
                ));
            }
            let text = self.to_json();
            if text.len() as u64 == header_len {
                return Ok(text);
            }
            header_len = text.len() as u64;
        }
        Err(Error::Invalid("header layout did not settle".into()))
    }

    /// Parse header JSON. Structural checks only; see [`Header::validate`].
    pub fn parse(text: &str) -> Result<Header> {
        let root = json::parse(text)
            .map_err(|e| Error::Format(format!("header is not valid JSON: {e}")))?;
        if !matches!(root, Json::Obj(_)) {
            return format_err("header is not a JSON object");
        }
        match root.get("format").and_then(Json::as_str) {
            Some("vzc") => {}
            _ => return format_err("header \"format\" is not \"vzc\""),
        }
        match root.get("version").and_then(Json::as_f64) {
            Some(1.0) => {}
            Some(v) => return format_err(format!("unsupported header version {v}")),
            None => return format_err("header has no \"version\""),
        }
        let mode = match root.get("mode").and_then(Json::as_str) {
            Some("uniform") => Mode::Uniform,
            Some("explicit") => Mode::Explicit,
            Some(other) => return format_err(format!("unknown mode {other:?}")),
            None => return format_err("header has no \"mode\""),
        };
        let count = uint(&root, "count", "header")?;
        let empty = count == 0;

        let x_obj = member(&root, "x", "header")?;
        let x = match mode {
            Mode::Uniform => XInfo::Uniform {
                start: number(x_obj, "start", "x")?,
                step: number(x_obj, "step", "x")?,
            },
            Mode::Explicit => {
                match x_obj.get("dtype").and_then(Json::as_str) {
                    Some("f64") => {}
                    _ => return format_err("x.dtype must be \"f64\""),
                }
                XInfo::Explicit {
                    min: extreme(x_obj, "min", "x", empty)?,
                    max: extreme(x_obj, "max", "x", empty)?,
                    offset: uint(x_obj, "offset", "x")?,
                    byte_length: uint(x_obj, "byteLength", "x")?,
                }
            }
        };
        let origin = match mode {
            Mode::Uniform => None,
            Mode::Explicit => Some(extreme(&root, "origin", "header", empty)?),
        };

        let y_obj = member(&root, "y", "header")?;
        let dtype = match y_obj
            .get("dtype")
            .and_then(Json::as_str)
            .and_then(Dtype::parse)
        {
            Some(d) => d,
            None => return format_err("y.dtype must be one of i16, i32, f32, f64"),
        };
        let y = YInfo {
            dtype,
            min: extreme(y_obj, "min", "y", empty)?,
            max: extreme(y_obj, "max", "y", empty)?,
            offset: uint(y_obj, "offset", "y")?,
            byte_length: uint(y_obj, "byteLength", "y")?,
        };
        let record_bytes = uint(&root, "recordBytes", "header")?;

        let mut levels = Vec::new();
        match root.get("levels") {
            Some(Json::Arr(items)) => {
                for item in items {
                    let dir = match (mode, item.get("dir")) {
                        (Mode::Uniform, _) => None,
                        (Mode::Explicit, Some(d @ Json::Obj(_))) => Some(DirInfo {
                            offset: uint(d, "offset", "dir")?,
                            byte_length: uint(d, "byteLength", "dir")?,
                            stride: uint(d, "stride", "dir")?,
                        }),
                        (Mode::Explicit, _) => return format_err("explicit level has no \"dir\""),
                    };
                    levels.push(LevelInfo {
                        bucket: number(item, "bucket", "level")?,
                        records: uint(item, "records", "level")?,
                        offset: uint(item, "offset", "level")?,
                        byte_length: uint(item, "byteLength", "level")?,
                        dir,
                    });
                }
            }
            _ => return format_err("header has no \"levels\" array"),
        }

        let meta = match root.get("meta") {
            Some(Json::Obj(members)) => {
                // Values are strings by the format; anything else is ignored like an unknown key.
                Some(
                    members
                        .iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect(),
                )
            }
            _ => None,
        };

        Ok(Header {
            mode,
            count,
            x,
            origin,
            y,
            record_bytes,
            levels,
            meta,
        })
    }

    /// Check the header against the format rules, its own length in bytes
    /// and the length of the file: every section must lie between the end of
    /// the header and the end of the file, and no two may overlap.
    pub fn validate(&self, file_len: u64, header_len: u64) -> Result<()> {
        let n = self.count;
        let data_start = PREAMBLE.saturating_add(header_len);
        // Non-empty sections, for the overlap check at the end.
        let mut sections: Vec<(u64, u64, String)> = Vec::new();
        let mut section = |offset: u64, len: u64, what: &str| -> Result<()> {
            check_section(offset, len, data_start, file_len, what)?;
            if len > 0 {
                sections.push((offset, len, what.to_string()));
            }
            Ok(())
        };
        let size = self.y.dtype.size();
        if self.record_bytes != record_bytes(self.mode, self.y.dtype) {
            return format_err(format!(
                "recordBytes is {} but {} {} records are {} bytes",
                self.record_bytes,
                self.mode.name(),
                self.y.dtype,
                record_bytes(self.mode, self.y.dtype)
            ));
        }
        if Some(self.y.byte_length) != n.checked_mul(size) {
            return format_err("y.byteLength does not match count");
        }
        section(self.y.offset, self.y.byte_length, "raw y")?;
        match &self.x {
            XInfo::Uniform { start, step } => {
                if !start.is_finite() || !step.is_finite() || *step <= 0.0 {
                    return format_err("x.start and x.step must be finite and x.step positive");
                }
                // Every x of the series is finite (§2.3), the last one
                // included: the builder's own check, one multiply and one
                // add in doubles. `n - 1` is below 2^53, so exact.
                if n > 0 && !(start + (n - 1) as f64 * step).is_finite() {
                    return format_err("the last x, x.start + (count - 1) * x.step, is not finite");
                }
            }
            XInfo::Explicit {
                min,
                max,
                offset,
                byte_length,
            } => {
                if Some(*byte_length) != n.checked_mul(8) {
                    return format_err("x.byteLength does not match count");
                }
                section(*offset, *byte_length, "raw x")?;
                if n > 0 && (!min.is_finite() || !max.is_finite() || min > max) {
                    return format_err("x.min and x.max must be finite and ordered");
                }
            }
        }
        if n > 0 && (!self.y.min.is_finite() || !self.y.max.is_finite() || self.y.min > self.y.max)
        {
            return format_err("y.min and y.max must be finite and ordered");
        }
        if let Some(origin) = self.origin {
            if n > 0 && !origin.is_finite() {
                return format_err("origin must be finite");
            }
        }
        let mut previous = f64::INFINITY;
        for (i, level) in self.levels.iter().enumerate() {
            let what = format!("level {i}");
            if !level.bucket.is_finite() || level.bucket <= 0.0 {
                return format_err(format!("{what}: bucket must be positive and finite"));
            }
            if level.bucket >= previous {
                return format_err("levels are not ordered by strictly decreasing bucket");
            }
            previous = level.bucket;
            if Some(level.byte_length) != level.records.checked_mul(self.record_bytes) {
                return format_err(format!("{what}: byteLength does not match records"));
            }
            section(level.offset, level.byte_length, &what)?;
            match self.mode {
                Mode::Uniform => {
                    if level.bucket.fract() != 0.0 || level.bucket >= MAX_SAFE as f64 {
                        return format_err(format!("{what}: uniform bucket must be an integer"));
                    }
                    let bucket = level.bucket as u64;
                    if level.records != n.div_ceil(bucket) {
                        return format_err(format!("{what}: records is not ceil(count / bucket)"));
                    }
                }
                Mode::Explicit => {
                    if level.records == 0 || level.records > n {
                        return format_err(format!("{what}: records must be between 1 and count"));
                    }
                    let dir = match &level.dir {
                        Some(dir) => dir,
                        None => return format_err(format!("{what}: explicit level has no dir")),
                    };
                    if dir.stride == 0 {
                        return format_err(format!("{what}: dir.stride must be at least 1"));
                    }
                    if Some(dir.byte_length) != level.records.div_ceil(dir.stride).checked_mul(8) {
                        return format_err(format!(
                            "{what}: dir.byteLength does not match records"
                        ));
                    }
                    section(dir.offset, dir.byte_length, &format!("{what} directory"))?;
                }
            }
        }
        sections.sort();
        for pair in sections.windows(2) {
            if pair[0].0 + pair[0].1 > pair[1].0 {
                return format_err(format!("{} and {} overlap", pair[0].2, pair[1].2));
            }
        }
        Ok(())
    }

    /// Bucket size of a uniform level in samples.
    pub fn uniform_bucket(&self, level: usize) -> u64 {
        self.levels[level].bucket as u64
    }
}

fn check_section(offset: u64, len: u64, data_start: u64, file_len: u64, what: &str) -> Result<()> {
    if !offset.is_multiple_of(8) {
        return format_err(format!("{what}: offset {offset} is not a multiple of 8"));
    }
    if offset < data_start {
        return format_err(format!(
            "{what}: offset {offset} lies inside the header (which ends at byte {data_start})"
        ));
    }
    match offset.checked_add(len) {
        Some(end) if end <= file_len => Ok(()),
        _ => format_err(format!(
            "{what}: bytes {offset}+{len} lie outside the file ({file_len} bytes)"
        )),
    }
}

fn member<'a>(obj: &'a Json, key: &str, what: &str) -> Result<&'a Json> {
    match obj.get(key) {
        Some(v @ Json::Obj(_)) => Ok(v),
        _ => format_err(format!("{what} has no \"{key}\" object")),
    }
}

fn number(obj: &Json, key: &str, what: &str) -> Result<f64> {
    match obj.get(key).and_then(Json::as_f64) {
        Some(v) => Ok(v),
        None => format_err(format!("{what}.{key} is missing or not a number")),
    }
}

/// A number that may be `null` when the file holds no points.
fn extreme(obj: &Json, key: &str, what: &str, empty: bool) -> Result<f64> {
    match obj.get(key) {
        Some(Json::Num(v)) => Ok(*v),
        Some(Json::Null) | None if empty => Ok(0.0),
        _ => format_err(format!("{what}.{key} is missing or not a number")),
    }
}

fn uint(obj: &Json, key: &str, what: &str) -> Result<u64> {
    match obj.get(key).and_then(Json::as_f64) {
        Some(v) if v >= 0.0 && v.fract() == 0.0 && v < MAX_SAFE as f64 => Ok(v as u64),
        Some(_) => format_err(format!("{what}.{key} is not an integer below 2^53")),
        None => format_err(format!("{what}.{key} is missing or not a number")),
    }
}
