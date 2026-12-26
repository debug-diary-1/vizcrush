//! The four `y` storage types and their little-endian codecs.

use std::fmt;

/// Storage type of the `y` column.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dtype {
    I16,
    I32,
    F32,
    F64,
}

impl Dtype {
    /// Size of one value in bytes.
    pub fn size(self) -> u64 {
        match self {
            Dtype::I16 => 2,
            Dtype::I32 | Dtype::F32 => 4,
            Dtype::F64 => 8,
        }
    }

    /// Name used in the header and on the command line.
    pub fn name(self) -> &'static str {
        match self {
            Dtype::I16 => "i16",
            Dtype::I32 => "i32",
            Dtype::F32 => "f32",
            Dtype::F64 => "f64",
        }
    }

    pub fn parse(name: &str) -> Option<Dtype> {
        match name {
            "i16" => Some(Dtype::I16),
            "i32" => Some(Dtype::I32),
            "f32" => Some(Dtype::F32),
            "f64" => Some(Dtype::F64),
            _ => None,
        }
    }

    /// Decode one little-endian value. `bytes` must hold at least `size()` bytes.
    pub fn decode(self, bytes: &[u8]) -> f64 {
        match self {
            Dtype::I16 => f64::from(i16::read_le(bytes)),
            Dtype::I32 => f64::from(i32::read_le(bytes)),
            Dtype::F32 => f64::from(f32::read_le(bytes)),
            Dtype::F64 => f64::read_le(bytes),
        }
    }

    /// Decode a whole little-endian array, appending to `out`.
    pub fn decode_into(self, bytes: &[u8], out: &mut Vec<f64>) {
        let size = self.size() as usize;
        out.reserve(bytes.len() / size);
        match self {
            Dtype::I16 => out.extend(bytes.chunks_exact(size).map(|c| f64::from(i16::read_le(c)))),
            Dtype::I32 => out.extend(bytes.chunks_exact(size).map(|c| f64::from(i32::read_le(c)))),
            Dtype::F32 => out.extend(bytes.chunks_exact(size).map(|c| f64::from(f32::read_le(c)))),
            Dtype::F64 => out.extend(bytes.chunks_exact(size).map(f64::read_le)),
        }
    }

    /// Encode `v` (which must be exactly representable) as one value.
    pub fn encode(self, v: f64, out: &mut Vec<u8>) {
        match self {
            Dtype::I16 => (v as i16).put_le(out),
            Dtype::I32 => (v as i32).put_le(out),
            Dtype::F32 => (v as f32).put_le(out),
            Dtype::F64 => v.put_le(out),
        }
    }
}

impl fmt::Display for Dtype {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

/// A `y` sample type the builder can stream.
pub trait Sample: Copy + PartialOrd + 'static {
    const DTYPE: Dtype;
    const SIZE: usize;
    /// Read one little-endian value from the front of `bytes`.
    fn read_le(bytes: &[u8]) -> Self;
    /// Append the little-endian encoding to `out`.
    fn put_le(self, out: &mut Vec<u8>);
    /// Exact conversion to a double.
    fn to_f64(self) -> f64;
    /// False for NaN and infinities (always true for integers).
    fn finite(self) -> bool;
}

macro_rules! impl_sample {
    ($t:ty, $dtype:expr, $size:expr, $finite:expr) => {
        impl Sample for $t {
            const DTYPE: Dtype = $dtype;
            const SIZE: usize = $size;
            #[inline(always)]
            fn read_le(bytes: &[u8]) -> Self {
                let mut raw = [0u8; $size];
                raw.copy_from_slice(&bytes[..$size]);
                <$t>::from_le_bytes(raw)
            }
            #[inline(always)]
            fn put_le(self, out: &mut Vec<u8>) {
                out.extend_from_slice(&self.to_le_bytes());
            }
            #[inline(always)]
            fn to_f64(self) -> f64 {
                f64::from(self)
            }
            #[inline(always)]
            fn finite(self) -> bool {
                let check: fn($t) -> bool = $finite;
                check(self)
            }
        }
    };
}

impl_sample!(i16, Dtype::I16, 2, |_| true);
impl_sample!(i32, Dtype::I32, 4, |_| true);
impl_sample!(f32, Dtype::F32, 4, |v| v.is_finite());
impl_sample!(f64, Dtype::F64, 8, |v| v.is_finite());
