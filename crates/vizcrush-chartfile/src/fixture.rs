//! Deterministic test data, reproducible in any language.
//!
//! The generator is mulberry32. `u` below is one draw divided by 2^32. The
//! exact recipes are in the crate README so the TypeScript side can mirror them.

use std::io::{self, Write};

/// The mulberry32 generator.
#[derive(Clone, Debug)]
pub struct Mulberry32(pub u32);

impl Mulberry32 {
    pub fn next_u32(&mut self) -> u32 {
        self.0 = self.0.wrapping_add(0x6D2B_79F5);
        let mut t = self.0;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        t ^ (t >> 14)
    }

    /// A draw in `[0, 1)`: `next_u32() / 2^32`.
    pub fn next_f64(&mut self) -> f64 {
        f64::from(self.next_u32()) / 4_294_967_296.0
    }
}

/// Which series to generate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FixtureKind {
    /// `i32` sine plus noise with rare spikes; uniform `x`.
    UniformI32,
    /// `f64` random walk; uniform `x`.
    UniformF64,
    /// `f64` random walk over an `x` column with bursts and gaps.
    ExplicitF64,
    /// `f64` random walk over integer `x` where about 99% of the points
    /// repeat the previous `x` (far fewer distinct `x` than `n / 64`).
    ExplicitDupF64,
}

impl FixtureKind {
    pub fn parse(name: &str) -> Option<FixtureKind> {
        match name {
            "uniform-i32" => Some(FixtureKind::UniformI32),
            "uniform-f64" => Some(FixtureKind::UniformF64),
            "explicit-f64" => Some(FixtureKind::ExplicitF64),
            "explicit-dup-f64" => Some(FixtureKind::ExplicitDupF64),
            _ => None,
        }
    }

    pub fn has_x(self) -> bool {
        matches!(self, FixtureKind::ExplicitF64 | FixtureKind::ExplicitDupF64)
    }
}

/// `Math.round`: halves go towards positive infinity.
fn round_half_up(v: f64) -> f64 {
    let f = v.floor();
    if v - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

/// Write `count` points as headerless little-endian columns. `x` is written
/// only for the explicit kinds.
pub fn write_fixture<WX: Write, WY: Write>(
    kind: FixtureKind,
    count: u64,
    seed: u32,
    x: &mut WX,
    y: &mut WY,
) -> io::Result<()> {
    let mut rng = Mulberry32(seed);
    let mut xbuf: Vec<u8> = Vec::with_capacity(1 << 16);
    let mut ybuf: Vec<u8> = Vec::with_capacity(1 << 16);
    let mut walk = 0.0f64;
    let mut position = 1.7e12f64;
    for i in 0..count {
        match kind {
            FixtureKind::UniformI32 => {
                let u = rng.next_f64();
                let value =
                    round_half_up(1000.0 * (i as f64 / 50.0).sin() + 400.0 * (u - 0.5)) as i32;
                let spike = rng.next_u32().is_multiple_of(5000);
                let value = if spike { 30000 } else { value };
                ybuf.extend_from_slice(&value.to_le_bytes());
            }
            FixtureKind::UniformF64 => {
                let u = rng.next_f64();
                walk += u - 0.5;
                ybuf.extend_from_slice(&walk.to_le_bytes());
            }
            FixtureKind::ExplicitF64 => {
                let u = rng.next_f64();
                let u2 = rng.next_f64();
                position += if u < 0.02 { 1000.0 * u2 } else { u2 };
                let u3 = rng.next_f64();
                walk += u3 - 0.5;
                xbuf.extend_from_slice(&position.to_le_bytes());
                ybuf.extend_from_slice(&walk.to_le_bytes());
            }
            FixtureKind::ExplicitDupF64 => {
                let u = rng.next_f64();
                let u2 = rng.next_f64();
                if u >= 0.99 {
                    position += 1.0 + (20.0 * u2).floor();
                }
                let u3 = rng.next_f64();
                walk += u3 - 0.5;
                xbuf.extend_from_slice(&position.to_le_bytes());
                ybuf.extend_from_slice(&walk.to_le_bytes());
            }
        }
        if ybuf.len() >= 1 << 16 {
            y.write_all(&ybuf)?;
            ybuf.clear();
            x.write_all(&xbuf)?;
            xbuf.clear();
        }
    }
    y.write_all(&ybuf)?;
    x.write_all(&xbuf)?;
    y.flush()?;
    x.flush()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mulberry32_matches_the_javascript_original() {
        // First outputs of the well-known JavaScript mulberry32 for seed 1 and seed 0.
        let mut rng = Mulberry32(1);
        assert_eq!(
            [rng.next_u32(), rng.next_u32(), rng.next_u32()],
            [2693262067, 11749833, 2265367787]
        );
        let mut rng = Mulberry32(0);
        assert_eq!(rng.next_u32(), 1144304738);
    }

    #[test]
    fn fixtures_are_deterministic() {
        let mut y1 = Vec::new();
        let mut y2 = Vec::new();
        write_fixture(FixtureKind::UniformI32, 1000, 7, &mut io::sink(), &mut y1).unwrap();
        write_fixture(FixtureKind::UniformI32, 1000, 7, &mut io::sink(), &mut y2).unwrap();
        assert_eq!(y1, y2);
        assert_eq!(y1.len(), 4000);
        let mut x = Vec::new();
        let mut y = Vec::new();
        write_fixture(FixtureKind::ExplicitF64, 500, 3, &mut x, &mut y).unwrap();
        assert_eq!((x.len(), y.len()), (4000, 4000));
        let xs: Vec<f64> = x
            .as_chunks::<8>()
            .0
            .iter()
            .map(|c| f64::from_le_bytes(*c))
            .collect();
        assert!(xs.windows(2).all(|w| w[0] <= w[1]));
        assert!(xs[0] > 1.7e12);
    }
}
