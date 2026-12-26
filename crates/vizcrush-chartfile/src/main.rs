//! `vzc`: build, inspect, query and verify `.vzc` chart files.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use vizcrush_chartfile::csv::{csv_to_columns, CsvOptions};
use vizcrush_chartfile::fixture::{write_fixture, FixtureKind};
use vizcrush_chartfile::json::{write_number, write_string};
use vizcrush_chartfile::scratch::PrivateDir;
use vizcrush_chartfile::verify::{verify, VerifyOptions};
use vizcrush_chartfile::{
    build_explicit, build_uniform, Aligned, BuildOptions, BuildSummary, Dtype, Error, Reader,
    SeekSource, Source, View,
};

const USAGE: &str = "\
vzc: build, inspect, query and verify .vzc chart files

USAGE
  vzc build --y <raw file> --dtype <i16|i32|f32|f64> (--start <num> --step <num> | --x <raw f64 file>)
            [--base 64] [--meta key=value ...] [--temp-dir <dir>] [--verify] -o <out.vzc>
  vzc build --csv <file> --y-col <N> [--x-col <N>] [--start <num> --step <num>] [--dtype f64]
            [--has-header] [--base 64] [--meta key=value ...] [--temp-dir <dir>] [--verify]
            -o <out.vzc>
  vzc info <file.vzc>
  vzc snap <file.vzc> --x-min <A> --x-max <B> --width <W>
  vzc query <file.vzc> --x-min <A> --x-max <B> --width <W> [--raw-limit <N>]
  vzc query <file.vzc> --level <L> --first-bucket <K> --buckets-per-column <M> --width <W>
  vzc verify <file.vzc> [--viewports 100] [--seed 1] [--base 64 | --any-ladder]
  vzc fixture --kind <uniform-i32|uniform-f64|explicit-f64|explicit-dup-f64> --count <N> --seed <S> --out-prefix <P>

Raw files are headerless little-endian arrays. CSV columns are numbered from 0.
--level is an index into the header's \"levels\" (0 is the coarsest).
build writes a new file and renames it over the output when it is complete;
--verify also checks the new file first and keeps the old one if it fails.
Exit status: 0 success, 1 failure, 2 usage error.";

/// A failed command: a usage error (exit 2) or a runtime failure (exit 1).
#[derive(Debug)]
enum Failure {
    Usage(String),
    Run(String),
}

impl From<Error> for Failure {
    fn from(e: Error) -> Self {
        Failure::Run(e.to_string())
    }
}

impl From<io::Error> for Failure {
    fn from(e: io::Error) -> Self {
        Failure::Run(format!("I/O error: {e}"))
    }
}

/// A request the file cannot answer because of its arguments is a usage error.
fn request_error(e: Error) -> Failure {
    match e {
        Error::Invalid(message) => Failure::Usage(message),
        other => other.into(),
    }
}

fn usage<T>(message: impl Into<String>) -> Result<T, Failure> {
    Err(Failure::Usage(message.into()))
}

/// `--base`: an even integer from 2 to 2^20 in both modes (spec §2.3).
fn check_base(base: u64) -> Result<(), Failure> {
    if base < 2 || !base.is_multiple_of(2) || base > vizcrush_chartfile::build::MAX_BASE {
        return usage("--base must be an even integer from 2 to 1048576");
    }
    Ok(())
}

/// Parsed command line: positionals and `--name value` options in order.
struct Args {
    positional: Vec<String>,
    options: Vec<(String, String)>,
}

impl Args {
    /// `valued` options take the next argument (or `--name=value`); `flags` take none.
    fn parse(raw: &[String], valued: &[&str], flags: &[&str]) -> Result<Args, Failure> {
        let mut args = Args {
            positional: Vec::new(),
            options: Vec::new(),
        };
        let mut i = 0;
        while i < raw.len() {
            let arg = &raw[i];
            i += 1;
            let is_option = arg.starts_with("--")
                || (arg.starts_with('-') && arg.len() == 2 && !arg.as_bytes()[1].is_ascii_digit());
            if !is_option {
                args.positional.push(arg.clone());
                continue;
            }
            let (name, inline) = match arg.split_once('=') {
                Some((name, value)) if arg.starts_with("--") => {
                    (name.to_string(), Some(value.to_string()))
                }
                _ => (arg.clone(), None),
            };
            let name = if name == "-o" {
                "--out".to_string()
            } else {
                name
            };
            if flags.contains(&name.as_str()) {
                if inline.is_some() {
                    return usage(format!("option {name} takes no value"));
                }
                args.options.push((name, String::new()));
            } else if valued.contains(&name.as_str()) {
                let value = match inline {
                    Some(value) => value,
                    None => {
                        let value = raw.get(i).cloned();
                        i += 1;
                        match value {
                            Some(value) => value,
                            None => return usage(format!("option {name} needs a value")),
                        }
                    }
                };
                args.options.push((name, value));
            } else {
                return usage(format!("unknown option {arg}"));
            }
        }
        Ok(args)
    }

    fn all(&self, name: &str) -> Vec<&str> {
        self.options
            .iter()
            .filter(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
            .collect()
    }

    fn get(&self, name: &str) -> Result<Option<&str>, Failure> {
        let values = self.all(name);
        match values.len() {
            0 => Ok(None),
            1 => Ok(Some(values[0])),
            _ => usage(format!("option {name} is given more than once")),
        }
    }

    fn has(&self, name: &str) -> bool {
        self.options.iter().any(|(n, _)| n == name)
    }

    fn required(&self, name: &str) -> Result<&str, Failure> {
        match self.get(name)? {
            Some(value) => Ok(value),
            None => usage(format!("missing required option {name}")),
        }
    }

    fn number(&self, name: &str) -> Result<Option<f64>, Failure> {
        match self.get(name)? {
            None => Ok(None),
            Some(text) => match text.parse::<f64>() {
                Ok(v) if v.is_finite() => Ok(Some(v)),
                _ => usage(format!("option {name}: {text:?} is not a finite number")),
            },
        }
    }

    fn required_number(&self, name: &str) -> Result<f64, Failure> {
        match self.number(name)? {
            Some(v) => Ok(v),
            None => usage(format!("missing required option {name}")),
        }
    }

    fn unsigned(&self, name: &str) -> Result<Option<u64>, Failure> {
        match self.get(name)? {
            None => Ok(None),
            Some(text) => match text.parse::<u64>() {
                Ok(v) => Ok(Some(v)),
                Err(_) => usage(format!(
                    "option {name}: {text:?} is not a non-negative integer"
                )),
            },
        }
    }

    /// An option that must fit a narrower integer: out of range is a usage
    /// error, never a wrapped value.
    fn narrow<T: TryFrom<u64>>(&self, name: &str) -> Result<Option<T>, Failure> {
        match self.unsigned(name)? {
            None => Ok(None),
            Some(v) => match T::try_from(v) {
                Ok(v) => Ok(Some(v)),
                Err(_) => usage(format!("option {name}: {v} is too large")),
            },
        }
    }

    fn required_narrow<T: TryFrom<u64>>(&self, name: &str) -> Result<T, Failure> {
        match self.narrow(name)? {
            Some(v) => Ok(v),
            None => usage(format!("missing required option {name}")),
        }
    }

    fn required_unsigned(&self, name: &str) -> Result<u64, Failure> {
        match self.unsigned(name)? {
            Some(v) => Ok(v),
            None => usage(format!("missing required option {name}")),
        }
    }

    fn one_file(&self, what: &str) -> Result<&str, Failure> {
        match self.positional.as_slice() {
            [path] => Ok(path),
            [] => usage(format!("missing {what}")),
            _ => usage(format!(
                "expected one {what}, got {}",
                self.positional.len()
            )),
        }
    }
}

fn open_reader(path: &str) -> Result<Reader<SeekSource<File>>, Failure> {
    let file = File::open(path).map_err(|e| Failure::Run(format!("cannot open {path}: {e}")))?;
    Reader::open(SeekSource(file)).map_err(|e| Failure::Run(format!("{path}: {e}")))
}

fn open_input(path: &str) -> Result<File, Failure> {
    File::open(path).map_err(|e| Failure::Run(format!("cannot open {path}: {e}")))
}

fn dtype_option(args: &Args, default: Option<Dtype>) -> Result<Dtype, Failure> {
    match (args.get("--dtype")?, default) {
        (Some(name), _) => match Dtype::parse(name) {
            Some(dtype) => Ok(dtype),
            None => usage(format!(
                "option --dtype: {name:?} is not one of i16, i32, f32, f64"
            )),
        },
        (None, Some(dtype)) => Ok(dtype),
        (None, None) => usage("missing required option --dtype"),
    }
}

/// Canonical form of a path whose last component may not exist yet.
fn resolved(path: &Path) -> Option<PathBuf> {
    if let Ok(full) = fs::canonicalize(path) {
        return Some(full);
    }
    let name = path.file_name()?;
    let parent = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    Some(fs::canonicalize(parent).ok()?.join(name))
}

/// Whether two paths name the same file: the same canonical path, or (on
/// Unix) the same inode of the same device, which also catches hard links.
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (fs::metadata(a), fs::metadata(b)) {
            if a.dev() == b.dev() && a.ino() == b.ino() {
                return true;
            }
        }
    }
    match (resolved(a), resolved(b)) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// Writing the chart over one of its own inputs would destroy the input
/// before it is read: refuse, before anything is opened for writing.
fn refuse_overwriting_input(out: &Path, option: &str, input: &Path) -> Result<(), Failure> {
    if same_file(out, input) {
        return usage(format!(
            "the output {} is the {option} input; choose another output file",
            out.display()
        ));
    }
    Ok(())
}

/// The chart being written. It goes to a new file next to its destination
/// and is renamed into place once complete, so a failed build neither
/// leaves half a chart behind nor damages a file that was already there.
///
/// - No file, or a regular file, at the destination: staged beside it. If
///   the staging file cannot be created the build stops; the destination is
///   never written in place.
/// - A symbolic link: staged beside the file the link names and renamed
///   onto that file, so the link stays. The file must exist.
/// - A device, a pipe or another special file (also behind a link, such as
///   `/dev/stdout`): written in place, because there is nothing to rename
///   onto and nothing to lose.
struct Output {
    file: File,
    /// The staging file, when the chart is staged.
    temp: Option<PathBuf>,
    /// The file the staging file is renamed onto.
    target: PathBuf,
}

/// Staging names tried beside a destination before giving up.
const STAGE_ATTEMPTS: u32 = 64;

/// Create `path` for the chart: exclusively (never an existing file, never
/// through a link) and, when it will replace a file, with that file's
/// permission bits from the first moment, so that a chart nobody else may
/// read is not readable while it is written.
fn create_staging_file(path: &Path, replaces: Option<&fs::Metadata>) -> io::Result<File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    if let Some(existing) = replaces {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        options.mode(existing.permissions().mode() & 0o777);
    }
    #[cfg(not(unix))]
    let _ = replaces;
    options.open(path)
}

/// Create a staging file beside `target`, which it will replace.
fn stage(target: &Path, replaces: Option<&fs::Metadata>) -> io::Result<(File, PathBuf)> {
    let name = target
        .file_name()
        .ok_or_else(|| io::Error::other("the path has no file name"))?;
    let dir = match target.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    for attempt in 0..STAGE_ATTEMPTS {
        let mut temp_name = OsString::from(".");
        temp_name.push(name);
        temp_name.push(format!(".tmp-{}-{attempt}", std::process::id()));
        let temp = dir.join(temp_name);
        match create_staging_file(&temp, replaces) {
            Ok(file) => {
                // The creation mode is cut down by the umask and carries no
                // special bits: now give the file exactly the permissions
                // of the one it replaces. It can only have been narrower.
                if let Some(existing) = replaces {
                    let _ = fs::set_permissions(&temp, existing.permissions());
                }
                return Ok((file, temp));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "every temporary name beside it is taken",
    ))
}

/// Where the chart for a destination is written.
enum Placement {
    /// In a new file beside `target`, renamed onto it at the end. `replaces`
    /// describes the file that is there now, if any.
    Staged {
        target: PathBuf,
        replaces: Option<fs::Metadata>,
    },
    /// Straight into the destination: a device, a pipe, another special file.
    InPlace,
}

/// Decide where the chart for `dest` goes from what is there now. Nothing
/// is opened: opening a pipe for writing waits for a reader, and a command
/// line that turns out to be wrong must not wait for anything.
fn placement(dest: &Path) -> Result<Placement, Failure> {
    let cannot = |why: String| Failure::Run(format!("cannot create {}: {why}", dest.display()));
    match fs::symlink_metadata(dest) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Placement::Staged {
            target: dest.to_path_buf(),
            replaces: None,
        }),
        Err(e) => Err(cannot(e.to_string())),
        Ok(meta) if meta.file_type().is_file() => Ok(Placement::Staged {
            target: dest.to_path_buf(),
            replaces: Some(meta),
        }),
        Ok(meta) if meta.file_type().is_symlink() => {
            let named = fs::metadata(dest).map_err(|e| {
                cannot(format!(
                    "it is a symbolic link and the file it names cannot be used ({e})"
                ))
            })?;
            if named.is_dir() {
                return Err(cannot("it names a directory".to_string()));
            }
            if !named.is_file() {
                return Ok(Placement::InPlace);
            }
            let target = fs::canonicalize(dest)
                .map_err(|e| cannot(format!("the symbolic link cannot be resolved ({e})")))?;
            Ok(Placement::Staged {
                target,
                replaces: Some(named),
            })
        }
        Ok(meta) if meta.is_dir() => Err(cannot("it is a directory".to_string())),
        Ok(_) => Ok(Placement::InPlace),
    }
}

impl Output {
    /// Open the output for `dest`. With `must_stage` (the chart will be
    /// read back before it is put in place) a destination that is written
    /// in place is refused, before it is opened.
    fn create(dest: &Path, must_stage: bool) -> Result<Output, Failure> {
        let (target, replaces) = match placement(dest)? {
            Placement::Staged { target, replaces } => (target, replaces),
            Placement::InPlace if must_stage => return usage(NOT_STAGED),
            Placement::InPlace => {
                let file = File::create(dest)
                    .map_err(|e| Failure::Run(format!("cannot create {}: {e}", dest.display())))?;
                return Ok(Output {
                    file,
                    temp: None,
                    target: dest.to_path_buf(),
                });
            }
        };
        match stage(&target, replaces.as_ref()) {
            Ok((file, temp)) => Ok(Output {
                file,
                temp: Some(temp),
                target,
            }),
            // No falling back to writing in place: that would truncate the
            // chart that is there before the new one is known to be good.
            Err(e) => Err(Failure::Run(format!(
                "cannot create a temporary file beside {}: {e}{}",
                target.display(),
                if replaces.is_some() {
                    "; the existing file was left as it was"
                } else {
                    ""
                }
            ))),
        }
    }

    /// The chart is written: check it if asked, then put it in place.
    fn finish(mut self, check: Option<&VerifyOptions>) -> Result<(), Failure> {
        if let Some(options) = check {
            let staged = match &self.temp {
                Some(temp) => temp.clone(),
                None => return Err(Failure::Run(NOT_STAGED.to_string())),
            };
            let file = File::open(&staged)
                .map_err(|e| Failure::Run(format!("cannot read the new chart back: {e}")))?;
            let label = format!("{} (not yet in place)", self.target.display());
            let outcome = Reader::open(SeekSource(file))
                .map_err(Failure::from)
                .and_then(|mut reader| checked(&mut reader, options, &label));
            if let Err(failure) = outcome {
                let why = match failure {
                    Failure::Usage(message) | Failure::Run(message) => message,
                };
                // Dropping `self` removes the staging file.
                return Err(Failure::Run(format!(
                    "the new chart did not verify ({why}); {} was left as it was",
                    self.target.display()
                )));
            }
        }
        if let Some(temp) = self.temp.take() {
            if let Err(e) = fs::rename(&temp, &self.target) {
                let _ = fs::remove_file(&temp);
                return Err(Failure::Run(format!(
                    "cannot move the finished chart to {}: {e}",
                    self.target.display()
                )));
            }
        }
        Ok(())
    }
}

const NOT_STAGED: &str =
    "--verify needs an output that is a regular file: a device or a pipe cannot be read back";

impl Drop for Output {
    fn drop(&mut self) {
        // Not committed: the build failed, so the partial file goes.
        if let Some(temp) = self.temp.take() {
            let _ = fs::remove_file(temp);
        }
    }
}

fn cmd_build(raw: &[String]) -> Result<(), Failure> {
    let args = Args::parse(
        raw,
        &[
            "--y",
            "--x",
            "--dtype",
            "--start",
            "--step",
            "--base",
            "--meta",
            "--temp-dir",
            "--out",
            "--csv",
            "--x-col",
            "--y-col",
        ],
        &["--has-header", "--verify"],
    )?;
    if !args.positional.is_empty() {
        return usage(format!("unexpected argument {:?}", args.positional[0]));
    }
    let out_path = PathBuf::from(args.required("--out")?);
    // --verify reads the new chart back, which a device or a pipe does not
    // allow: say so now, before any input is read or the output is opened.
    let verify_new = args.has("--verify");
    if verify_new && matches!(placement(&out_path)?, Placement::InPlace) {
        return usage(NOT_STAGED);
    }
    let mut options = BuildOptions::default();
    if let Some(base) = args.unsigned("--base")? {
        check_base(base)?;
        options.base = base;
    }
    let mut meta = Vec::new();
    for entry in args.all("--meta") {
        match entry.split_once('=') {
            Some((key, value)) => meta.push((key.to_string(), value.to_string())),
            None => return usage(format!("option --meta: {entry:?} is not key=value")),
        }
    }
    if !meta.is_empty() {
        options.meta = Some(meta);
    }
    let temp_dir = match args.get("--temp-dir")? {
        Some(dir) => PathBuf::from(dir),
        None => match out_path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent.to_path_buf(),
            _ => PathBuf::from("."),
        },
    };
    options.temp_dir = Some(temp_dir.clone());

    let start = args.number("--start")?;
    let step = args.number("--step")?;
    let uniform = match (start, step) {
        (Some(start), Some(step)) => Some((start, step)),
        (None, None) => None,
        _ => return usage("--start and --step go together"),
    };

    // Columns converted from a CSV live in a private directory, removed
    // when this function returns, however it returns.
    let mut scratch: Option<PrivateDir> = None;
    let (y_path, x_path, dtype) = if let Some(csv_path) = args.get("--csv")? {
        if args.has("--y") || args.has("--x") {
            return usage("--csv cannot be combined with --y or --x");
        }
        let x_col: Option<usize> = args.narrow("--x-col")?;
        let y_col: usize = args.required_narrow("--y-col")?;
        let dtype = dtype_option(&args, Some(Dtype::F64))?;
        if x_col.is_some() == uniform.is_some() {
            return usage("give either --x-col (explicit x) or --start and --step (uniform x)");
        }
        let csv_options = CsvOptions {
            x_col,
            y_col,
            has_header: args.has("--has-header"),
            dtype,
        };
        refuse_overwriting_input(&out_path, "--csv", Path::new(csv_path))?;
        let input = BufReader::new(open_input(csv_path)?);
        let dir = PrivateDir::create(&temp_dir, "csv").map_err(|e| {
            Failure::Run(format!(
                "cannot create a scratch directory in {}: {e}",
                temp_dir.display()
            ))
        })?;
        let y_tmp = dir.path().join("y.raw");
        let x_tmp = dir.path().join("x.raw");
        let mut y_out = BufWriter::new(dir.create_file("y.raw")?);
        let mut x_out = BufWriter::new(dir.create_file("x.raw")?);
        scratch = Some(dir);
        csv_to_columns(input, &csv_options, &mut x_out, &mut y_out)
            .map_err(|e| Failure::Run(format!("{csv_path}: {e}")))?;
        y_out.flush()?;
        x_out.flush()?;
        drop(y_out);
        drop(x_out);
        (y_tmp, x_col.map(|_| x_tmp), dtype)
    } else {
        for name in ["--x-col", "--y-col"] {
            if args.has(name) {
                return usage(format!("{name} needs --csv"));
            }
        }
        if args.has("--has-header") {
            return usage("--has-header needs --csv");
        }
        let y_path = PathBuf::from(args.required("--y")?);
        let dtype = dtype_option(&args, None)?;
        let x_path = args.get("--x")?.map(PathBuf::from);
        if x_path.is_some() == uniform.is_some() {
            return usage("give either --x (explicit x) or --start and --step (uniform x)");
        }
        refuse_overwriting_input(&out_path, "--y", &y_path)?;
        if let Some(x_path) = &x_path {
            refuse_overwriting_input(&out_path, "--x", x_path)?;
        }
        (y_path, x_path, dtype)
    };

    let began = Instant::now();
    let mut y_file = open_input(&y_path.to_string_lossy())?;
    let mut x_file = match &x_path {
        Some(x_path) => Some(open_input(&x_path.to_string_lossy())?),
        None => None,
    };
    // --verify re-reads the finished chart before it replaces anything.
    let check = verify_new.then(|| VerifyOptions {
        ladder_base: Some(options.base),
        ..VerifyOptions::default()
    });
    let mut out = Output::create(&out_path, check.is_some())?;
    let summary = match (&mut x_file, uniform) {
        (Some(x_file), _) => build_explicit(x_file, &mut y_file, dtype, &options, &mut out.file)?,
        (None, Some((start, step))) => {
            build_uniform(&mut y_file, dtype, start, step, &options, &mut out.file)?
        }
        (None, None) => {
            return usage("give either --x (explicit x) or --start and --step (uniform x)")
        }
    };
    out.finish(check.as_ref())?;
    drop(scratch);
    report_build(&summary, &out_path, began.elapsed().as_secs_f64());
    Ok(())
}

fn report_build(summary: &BuildSummary, out_path: &Path, seconds: f64) {
    let rows = summary.header.count;
    let raw_y = summary.header.y.byte_length;
    let rate = if seconds > 0.0 {
        rows as f64 / seconds
    } else {
        0.0
    };
    let share = if raw_y > 0 {
        100.0 * summary.index_bytes as f64 / raw_y as f64
    } else {
        0.0
    };
    eprintln!(
        "built {} ({} mode, {})",
        out_path.display(),
        summary.header.mode.name(),
        summary.header.y.dtype
    );
    eprintln!("  rows        {rows}");
    eprintln!(
        "  time        {seconds:.3} s ({:.1} million rows/s)",
        rate / 1e6
    );
    eprintln!("  levels      {}", summary.header.levels.len());
    eprintln!("  header      {} bytes", summary.header_json.len());
    eprintln!(
        "  index       {} bytes ({share:.2}% of raw y)",
        summary.index_bytes
    );
    eprintln!("  raw y       {raw_y} bytes");
    eprintln!("  file        {} bytes", summary.file_bytes);
}

fn cmd_info(raw: &[String]) -> Result<(), Failure> {
    let args = Args::parse(raw, &[], &[])?;
    let reader = open_reader(args.one_file("chart file")?)?;
    let mut text = reader.header_json().to_string();
    text.push('\n');
    emit(&text)
}

fn emit(text: &str) -> Result<(), Failure> {
    let stdout = io::stdout();
    let mut lock = stdout.lock();
    lock.write_all(text.as_bytes())?;
    lock.flush()?;
    Ok(())
}

fn cmd_snap(raw: &[String]) -> Result<(), Failure> {
    let args = Args::parse(raw, &["--x-min", "--x-max", "--width"], &[])?;
    let path = args.one_file("chart file")?;
    let x_min = args.required_number("--x-min")?;
    let x_max = args.required_number("--x-max")?;
    let width = args.required_unsigned("--width")?;
    let reader = open_reader(path)?;
    let snap = reader.snap(x_min, x_max, width).map_err(request_error)?;
    let mut o = String::from("{\"xMin\":");
    write_number(&mut o, snap.x_min);
    o.push_str(",\"xMax\":");
    write_number(&mut o, snap.x_max);
    o.push_str(&format!(
        ",\"width\":{},\"aligned\":{{\"level\":{},\"firstBucket\":{},\"bucketsPerColumn\":{}}}}}\n",
        snap.width, snap.aligned.level, snap.aligned.first_bucket, snap.aligned.buckets_per_column
    ));
    emit(&o)
}

fn view_json(view: &View) -> String {
    let mut o = String::with_capacity(64 + view.x.len() * 24);
    o.push_str("{\"mode\":");
    write_string(&mut o, view.mode.name());
    o.push_str(",\"exact\":");
    o.push_str(if view.exact { "true" } else { "false" });
    for (name, values) in [("x", &view.x), ("y", &view.y)] {
        o.push_str(",\"");
        o.push_str(name);
        o.push_str("\":[");
        for (i, v) in values.iter().enumerate() {
            if i > 0 {
                o.push(',');
            }
            write_number(&mut o, *v);
        }
        o.push(']');
    }
    o.push_str("}\n");
    o
}

fn cmd_query(raw: &[String]) -> Result<(), Failure> {
    let args = Args::parse(
        raw,
        &[
            "--x-min",
            "--x-max",
            "--width",
            "--raw-limit",
            "--level",
            "--first-bucket",
            "--buckets-per-column",
        ],
        &[],
    )?;
    let path = args.one_file("chart file")?;
    let width = args.required_unsigned("--width")?;
    let by_level =
        args.has("--level") || args.has("--first-bucket") || args.has("--buckets-per-column");
    let by_range = args.has("--x-min") || args.has("--x-max") || args.has("--raw-limit");
    // Check the whole command line before touching the file.
    enum Request {
        Aligned(Aligned),
        Range(f64, f64, Option<u64>),
    }
    let request = match (by_level, by_range) {
        (true, true) => return usage(
            "give either --x-min/--x-max or --level/--first-bucket/--buckets-per-column, not both",
        ),
        (false, false) => {
            return usage(
                "give --x-min and --x-max, or --level, --first-bucket and --buckets-per-column",
            )
        }
        (true, false) => {
            let level: usize = args.required_narrow("--level")?;
            let first_text = args.required("--first-bucket")?;
            let first_bucket = match first_text.parse::<i64>() {
                Ok(v) => v,
                Err(_) => {
                    return usage(format!(
                        "option --first-bucket: {first_text:?} is not an integer"
                    ))
                }
            };
            let buckets_per_column = args.required_unsigned("--buckets-per-column")?;
            Request::Aligned(Aligned {
                level,
                first_bucket,
                buckets_per_column,
            })
        }
        (false, true) => Request::Range(
            args.required_number("--x-min")?,
            args.required_number("--x-max")?,
            args.unsigned("--raw-limit")?,
        ),
    };
    let mut reader = open_reader(path)?;
    let view = match request {
        Request::Aligned(aligned) => reader
            .view_aligned(&aligned, width)
            .map_err(request_error)?,
        Request::Range(x_min, x_max, raw_limit) => reader
            .view(x_min, x_max, width, raw_limit)
            .map_err(request_error)?,
    };
    emit(&view_json(&view))
}

fn cmd_verify(raw: &[String]) -> Result<(), Failure> {
    let args = Args::parse(raw, &["--viewports", "--seed", "--base"], &["--any-ladder"])?;
    let path = args.one_file("chart file")?;
    let mut options = VerifyOptions::default();
    if let Some(viewports) = args.unsigned("--viewports")? {
        options.viewports = viewports;
    }
    if let Some(seed) = args.narrow::<u32>("--seed")? {
        options.seed = seed;
    }
    if args.has("--any-ladder") {
        if args.has("--base") {
            return usage("--base and --any-ladder exclude each other");
        }
        options.ladder_base = None;
    } else if let Some(base) = args.unsigned("--base")? {
        check_base(base)?;
        options.ladder_base = Some(base);
    }
    let mut reader = open_reader(path)?;
    checked(&mut reader, &options, path)?;
    emit("ok\n")
}

/// Run `verify`, print what it did and every mismatch to stderr, and fail
/// if there was one.
fn checked<S: Source>(
    reader: &mut Reader<S>,
    options: &VerifyOptions,
    label: &str,
) -> Result<(), Failure> {
    let began = Instant::now();
    let report = verify(reader, options)?;
    eprintln!(
        "{label}: {} points, {} levels, {} records re-derived; viewports checked: {} aligned, {} raw, {} approximate ({:.1} s)",
        report.points,
        report.levels,
        report.records,
        report.aligned,
        report.raw,
        report.approximate,
        began.elapsed().as_secs_f64()
    );
    if report.ok() {
        Ok(())
    } else {
        for problem in &report.problems {
            eprintln!("MISMATCH {problem}");
        }
        Err(Failure::Run(format!("{} mismatches", report.problem_count)))
    }
}

fn cmd_fixture(raw: &[String]) -> Result<(), Failure> {
    let args = Args::parse(raw, &["--kind", "--count", "--seed", "--out-prefix"], &[])?;
    if !args.positional.is_empty() {
        return usage(format!("unexpected argument {:?}", args.positional[0]));
    }
    let kind_name = args.required("--kind")?;
    let kind = match FixtureKind::parse(kind_name) {
        Some(kind) => kind,
        None => {
            return usage(format!(
                "option --kind: {kind_name:?} is not one of uniform-i32, uniform-f64, explicit-f64, explicit-dup-f64"
            ))
        }
    };
    let count = args.required_unsigned("--count")?;
    let seed = args.required_unsigned("--seed")?;
    if seed > u64::from(u32::MAX) {
        return usage("option --seed must fit in 32 bits");
    }
    let prefix = args.required("--out-prefix")?;
    let mut y = BufWriter::new(File::create(format!("{prefix}.y"))?);
    if kind.has_x() {
        let mut x = BufWriter::new(File::create(format!("{prefix}.x"))?);
        write_fixture(kind, count, seed as u32, &mut x, &mut y)?;
    } else {
        write_fixture(kind, count, seed as u32, &mut io::sink(), &mut y)?;
    }
    eprintln!(
        "wrote {count} points to {prefix}.y{}",
        if kind.has_x() {
            format!(" and {prefix}.x")
        } else {
            String::new()
        }
    );
    Ok(())
}

fn run(raw: &[String]) -> Result<(), Failure> {
    let (command, rest) = match raw.split_first() {
        Some(split) => split,
        None => return usage("missing command"),
    };
    match command.as_str() {
        "build" => cmd_build(rest),
        "info" => cmd_info(rest),
        "snap" => cmd_snap(rest),
        "query" => cmd_query(rest),
        "verify" => cmd_verify(rest),
        "fixture" => cmd_fixture(rest),
        "help" | "--help" | "-h" => emit(&format!("{USAGE}\n")),
        other => usage(format!("unknown command {other:?}")),
    }
}

fn main() {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let code = match run(&raw) {
        Ok(()) => 0,
        Err(Failure::Usage(message)) => {
            eprintln!("vzc: {message}\n\n{USAGE}");
            2
        }
        Err(Failure::Run(message)) => {
            eprintln!("vzc: {message}");
            1
        }
    };
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    /// A small valid chart: `count` samples at x = 0, 1, 2, …
    fn chart(count: i32) -> Vec<u8> {
        let y: Vec<u8> = (0..count)
            .flat_map(|v| (v * 3 % 17).to_le_bytes())
            .collect();
        let mut out = Vec::new();
        build_uniform(
            &mut Cursor::new(y),
            Dtype::I32,
            0.0,
            1.0,
            &BuildOptions::default(),
            &mut out,
        )
        .unwrap();
        out
    }

    fn workspace(label: &str) -> PrivateDir {
        PrivateDir::create(&std::env::temp_dir(), label).unwrap()
    }

    fn listing(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn message(failure: Failure) -> String {
        match failure {
            Failure::Usage(message) | Failure::Run(message) => message,
        }
    }

    #[test]
    fn a_destination_is_never_written_in_place_when_staging_fails() {
        let dir = workspace("stage-collide");
        let dest = dir.path().join("out.vzc");
        let old = chart(500);
        fs::write(&dest, &old).unwrap();
        // Every staging name this process would try is taken.
        for attempt in 0..STAGE_ATTEMPTS {
            let name = format!(".out.vzc.tmp-{}-{attempt}", std::process::id());
            fs::write(dir.path().join(name), "someone else's").unwrap();
        }
        let before = listing(dir.path());
        let failure = match Output::create(&dest, false) {
            Err(failure) => message(failure),
            Ok(_) => panic!("the destination was opened"),
        };
        assert!(failure.contains("temporary"), "{failure}");
        assert!(failure.contains("left as it was"), "{failure}");
        // Not truncated, and nothing of anybody's was touched.
        assert_eq!(fs::read(&dest).unwrap(), old);
        assert_eq!(listing(dir.path()), before);
        let name = format!(".out.vzc.tmp-{}-0", std::process::id());
        assert_eq!(
            fs::read_to_string(dir.path().join(name)).unwrap(),
            "someone else's"
        );
        // The same for a destination that does not exist yet.
        let fresh = dir.path().join("new.vzc");
        for attempt in 0..STAGE_ATTEMPTS {
            let name = format!(".new.vzc.tmp-{}-{attempt}", std::process::id());
            fs::write(dir.path().join(name), "taken").unwrap();
        }
        assert!(Output::create(&fresh, false).is_err());
        assert!(!fresh.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_staging_file_has_the_permissions_of_the_file_it_replaces_from_creation() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o7777;
        let dir = workspace("stage-mode");
        // What a plain creation gives here: 0666 less the umask.
        let plain = dir.path().join("plain");
        File::create(&plain).unwrap();
        let default_mode = mode(&plain);
        let masked = |wanted: u32| wanted & !(0o666 & !default_mode);

        for wanted in [0o600, 0o640, 0o400, 0o664] {
            let dest = dir.path().join(format!("dest-{wanted:o}"));
            fs::write(&dest, "old").unwrap();
            fs::set_permissions(&dest, fs::Permissions::from_mode(wanted)).unwrap();
            let existing = fs::metadata(&dest).unwrap();
            // The creation itself, before any later change of mode.
            let temp = dir.path().join(format!("temp-{wanted:o}"));
            let file = create_staging_file(&temp, Some(&existing)).unwrap();
            assert_eq!(mode(&temp), masked(wanted), "created for {wanted:o}");
            assert_eq!(mode(&temp) & !wanted, 0, "wider than the destination");
            drop(file);
            // Exclusive: a second creation under the name fails.
            let again = create_staging_file(&temp, Some(&existing)).unwrap_err();
            assert_eq!(again.kind(), io::ErrorKind::AlreadyExists);
            // The whole staging step ends on exactly the destination's mode.
            let (file, staged) = stage(&dest, Some(&existing)).unwrap();
            assert_eq!(mode(&staged), wanted);
            drop(file);
            fs::remove_file(staged).unwrap();
        }
        // Nothing to replace: created as any new file is.
        let temp = dir.path().join("temp-new");
        create_staging_file(&temp, None).unwrap();
        assert_eq!(mode(&temp), default_mode);
        let (_, staged) = stage(&dir.path().join("new.vzc"), None).unwrap();
        assert_eq!(mode(&staged), default_mode);
    }

    #[test]
    fn a_chart_that_does_not_verify_is_not_put_in_place() {
        let dir = workspace("stage-verify");
        let dest = dir.path().join("out.vzc");
        let old = chart(500);
        fs::write(&dest, &old).unwrap();
        let options = VerifyOptions {
            viewports: 5,
            ..VerifyOptions::default()
        };

        // A new chart with one damaged level record.
        let mut damaged = chart(2000);
        let reader = Reader::open(damaged.as_slice()).unwrap();
        let level = reader.header().levels[0].clone();
        drop(reader);
        damaged[level.offset as usize + 8] ^= 0x7f;
        let mut out = Output::create(&dest, false).unwrap();
        out.file.write_all(&damaged).unwrap();
        let failure = message(out.finish(Some(&options)).unwrap_err());
        assert!(failure.contains("did not verify"), "{failure}");
        assert!(failure.contains("left as it was"), "{failure}");
        assert_eq!(fs::read(&dest).unwrap(), old);
        assert_eq!(listing(dir.path()), vec!["out.vzc".to_string()]);

        // Something that is not a chart at all.
        let mut out = Output::create(&dest, false).unwrap();
        out.file.write_all(b"not a chart").unwrap();
        let failure = message(out.finish(Some(&options)).unwrap_err());
        assert!(failure.contains("did not verify"), "{failure}");
        assert_eq!(fs::read(&dest).unwrap(), old);
        assert_eq!(listing(dir.path()), vec!["out.vzc".to_string()]);

        // Without the check the same bytes are put in place: the check is
        // what stopped them.
        let mut out = Output::create(&dest, false).unwrap();
        out.file.write_all(&damaged).unwrap();
        out.finish(None).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), damaged);

        // A good chart passes the check and replaces the damaged one.
        let good = chart(2000);
        let mut out = Output::create(&dest, false).unwrap();
        out.file.write_all(&good).unwrap();
        out.finish(Some(&options)).unwrap();
        assert_eq!(fs::read(&dest).unwrap(), good);
        assert_eq!(listing(dir.path()), vec!["out.vzc".to_string()]);
    }
}
