//! Reference builder and reader for the `.vzc` chart file format.
//!
//! The format is specified in `docs/reference/chart-file-format.md`; this
//! crate follows it to the letter and is tested byte for byte against the
//! TypeScript implementation in `packages/chartfile`.
//!
//! - [`build_uniform`] and [`build_explicit`] stream raw columns of any size
//!   into a chart file with bounded memory.
//! - [`Reader`] parses and validates a file and answers viewports (aligned,
//!   raw, approximate) with the canonical M4 polyline.
//! - [`reference`] recomputes levels and viewports from the raw columns by
//!   brute force; [`verify`] runs that comparison over a whole file.

pub mod build;
pub mod csv;
pub mod dtype;
pub mod error;
pub mod fixture;
pub mod header;
pub mod json;
pub mod reader;
pub mod reference;
pub mod scratch;
pub mod verify;

pub use build::{build_explicit, build_uniform, BuildOptions, BuildSummary};
pub use dtype::{Dtype, Sample};
pub use error::{Error, Result};
pub use header::{DirInfo, Header, LevelInfo, Mode, XInfo, YInfo, DIR_STRIDE, MAGIC, VERSION};
pub use reader::{Aligned, Columns, Reader, Record, SeekSource, Snap, Source, View, ViewMode};
