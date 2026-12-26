//! The `vzc` binary end to end.
// The binary only exists on native targets.
#![cfg(not(target_arch = "wasm32"))]

use std::path::PathBuf;
use std::process::{Command, Output};

fn vzc(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_vzc"))
        .args(args)
        .output()
        .expect("run vzc")
}

fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("cli-{name}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A directory that belongs to one test of one run. Its name is new (the
/// creation fails rather than share a directory with another run of this
/// test binary), and dropping it removes it, with whatever a test locked
/// inside it unlocked first: also when the test fails on the way.
struct Workspace {
    dir: PathBuf,
    locked: Vec<PathBuf>,
}

fn workspace(label: &str) -> Workspace {
    let base = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    std::fs::create_dir_all(&base).unwrap();
    for attempt in 0..10_000 {
        let dir = base.join(format!("cli-{label}-{}-{attempt}", std::process::id()));
        match std::fs::create_dir(&dir) {
            Ok(()) => {
                return Workspace {
                    dir,
                    locked: Vec::new(),
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => panic!("cannot create {dir:?}: {e}"),
        }
    }
    panic!("no free workspace name for {label}");
}

impl Workspace {
    /// Take write permission from a directory inside the workspace until
    /// the workspace is dropped.
    #[cfg(unix)]
    fn lock(&mut self, dir: &std::path::Path) {
        self.locked.push(dir.to_path_buf());
        set_mode(dir, 0o555);
    }
}

impl std::ops::Deref for Workspace {
    type Target = std::path::Path;

    fn deref(&self) -> &std::path::Path {
        &self.dir
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        #[cfg(unix)]
        for dir in &self.locked {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755));
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn path(dir: &std::path::Path, name: &str) -> String {
    dir.join(name).to_string_lossy().into_owned()
}

fn stdout(output: &Output) -> String {
    String::from_utf8(output.stdout.clone()).unwrap()
}

fn stderr(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).into_owned()
}

fn ok(args: &[&str]) -> String {
    let output = vzc(args);
    assert!(
        output.status.success(),
        "vzc {args:?} failed: {}",
        stderr(&output)
    );
    stdout(&output)
}

#[test]
fn uniform_fixture_build_info_snap_query_verify() {
    let dir = scratch("uniform");
    let prefix = path(&dir, "fx");
    ok(&[
        "fixture",
        "--kind",
        "uniform-i32",
        "--count",
        "50000",
        "--seed",
        "7",
        "--out-prefix",
        &prefix,
    ]);
    let y = format!("{prefix}.y");
    assert_eq!(std::fs::metadata(&y).unwrap().len(), 200_000);
    let out = path(&dir, "fx.vzc");
    let built = vzc(&[
        "build",
        "--y",
        &y,
        "--dtype",
        "i32",
        "--start",
        "0",
        "--step",
        "0.01",
        "--meta",
        "name=fixture",
        "--meta",
        "xUnit=s",
        "-o",
        &out,
    ]);
    assert!(built.status.success(), "{}", stderr(&built));
    let log = stderr(&built);
    assert!(
        log.contains("rows        50000") && log.contains("rows/s") && log.contains("% of raw y"),
        "{log}"
    );
    assert!(stdout(&built).is_empty());

    let info = ok(&["info", &out]);
    assert!(info.starts_with(r#"{"format":"vzc","version":1,"mode":"uniform","count":50000,"x":{"start":0,"step":0.01},"y":{"dtype":"i32","#), "{info}");
    assert!(
        info.ends_with("\"meta\":{\"name\":\"fixture\",\"xUnit\":\"s\"}}\n"),
        "{info}"
    );

    // 1000 columns of 0.64 s = 64 samples each: the finest level, left edge at bucket 3.
    let snap = ok(&[
        "snap", &out, "--x-min", "1.9", "--x-max", "641.9", "--width", "1000",
    ]);
    let levels = info.matches("\"bucket\":").count();
    assert_eq!(snap, format!("{{\"xMin\":1.92,\"xMax\":641.92,\"width\":1000,\"aligned\":{{\"level\":{},\"firstBucket\":3,\"bucketsPerColumn\":1}}}}\n", levels - 1));

    let aligned = ok(&[
        "query",
        &out,
        "--level",
        &(levels - 1).to_string(),
        "--first-bucket",
        "-1",
        "--buckets-per-column",
        "2",
        "--width",
        "3",
    ]);
    assert!(
        aligned.starts_with(r#"{"mode":"aligned","exact":true,"x":[0,0.315,0.315,0.63,0.64,"#),
        "{aligned}"
    );
    let raw = ok(&[
        "query", &out, "--x-min", "0", "--x-max", "0.05", "--width", "5",
    ]);
    assert!(
        raw.starts_with(r#"{"mode":"raw","exact":true,"x":[0,0.01,0.02,0.03,0.04],"y":["#),
        "{raw}"
    );
    let approximate = ok(&[
        "query", &out, "--x-min", "0", "--x-max", "500", "--width", "10",
    ]);
    assert!(
        approximate.starts_with(r#"{"mode":"approximate","exact":false,"x":[0,"#),
        "{approximate}"
    );
    // With the raw limit at 0 a level is used when one is fine enough for the
    // columns (100 samples here); otherwise the answer is raw all the same.
    let forced = ok(&[
        "query",
        &out,
        "--x-min",
        "0",
        "--x-max",
        "100",
        "--width",
        "100",
        "--raw-limit",
        "0",
    ]);
    assert!(
        forced.starts_with(r#"{"mode":"approximate","exact":false,"#),
        "{forced}"
    );
    let too_fine = ok(&[
        "query",
        &out,
        "--x-min",
        "0",
        "--x-max",
        "0.05",
        "--width",
        "5",
        "--raw-limit",
        "0",
    ]);
    assert_eq!(too_fine, raw);
    let equals_form = ok(&["query", &out, "--x-min=0", "--x-max=0.05", "--width=5"]);
    assert_eq!(equals_form, raw);

    assert_eq!(
        ok(&["verify", &out, "--viewports", "10", "--seed", "3"]),
        "ok\n"
    );
}

#[test]
fn explicit_fixture_and_csv_builds() {
    let dir = scratch("explicit");
    let prefix = path(&dir, "fx");
    ok(&[
        "fixture",
        "--kind",
        "explicit-f64",
        "--count",
        "20000",
        "--seed",
        "11",
        "--out-prefix",
        &prefix,
    ]);
    let out = path(&dir, "fx.vzc");
    ok(&[
        "build",
        "--x",
        &format!("{prefix}.x"),
        "--y",
        &format!("{prefix}.y"),
        "--dtype",
        "f64",
        "-o",
        &out,
    ]);
    let info = ok(&["info", &out]);
    assert!(
        info.contains("\"mode\":\"explicit\"")
            && info.contains("\"origin\":")
            && info.contains("\"stride\":512"),
        "{info}"
    );
    assert_eq!(ok(&["verify", &out, "--viewports", "10"]), "ok\n");
    ok(&[
        "fixture",
        "--kind",
        "uniform-f64",
        "--count",
        "1000",
        "--seed",
        "1",
        "--out-prefix",
        &path(&dir, "walk"),
    ]);
    assert_eq!(std::fs::metadata(path(&dir, "walk.y")).unwrap().len(), 8000);

    // CSV with a header line: explicit x from column 0, y from column 2.
    let mut csv = String::from("time,ignored,value\n");
    for i in 0..500 {
        csv.push_str(&format!(
            "{},x,{}\n",
            1000.0 + f64::from(i) * 0.25,
            (i * 7) % 13
        ));
    }
    let csv_path = path(&dir, "data.csv");
    std::fs::write(&csv_path, &csv).unwrap();
    let explicit = path(&dir, "csv-explicit.vzc");
    ok(&[
        "build",
        "--csv",
        &csv_path,
        "--x-col",
        "0",
        "--y-col",
        "2",
        "--has-header",
        "--dtype",
        "i16",
        "-o",
        &explicit,
    ]);
    let info = ok(&["info", &explicit]);
    assert!(
        info.contains(
            r#""mode":"explicit","count":500,"x":{"dtype":"f64","min":1000,"max":1124.75,"#
        ),
        "{info}"
    );
    assert!(
        info.contains(r#""y":{"dtype":"i16","min":0,"max":12,"#),
        "{info}"
    );
    assert_eq!(ok(&["verify", &explicit, "--viewports", "5"]), "ok\n");
    // The same CSV as a uniform series; dtype defaults to f64.
    let uniform = path(&dir, "csv-uniform.vzc");
    ok(&[
        "build",
        "--csv",
        &csv_path,
        "--y-col",
        "2",
        "--has-header",
        "--start",
        "1000",
        "--step",
        "0.25",
        "-o",
        &uniform,
    ]);
    let info = ok(&["info", &uniform]);
    assert!(info.contains(r#""mode":"uniform","count":500,"x":{"start":1000,"step":0.25},"y":{"dtype":"f64","min":0,"max":12,"#), "{info}");
    // Both describe the same points.
    let a = ok(&[
        "query", &explicit, "--x-min", "1010", "--x-max", "1020", "--width", "8",
    ]);
    let b = ok(&[
        "query", &uniform, "--x-min", "1010", "--x-max", "1020", "--width", "8",
    ]);
    assert_eq!(a, b);
    // The scratch columns are removed.
    let leftovers: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .filter(|n| n.to_string_lossy().starts_with(".vzc-"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");

    // Decreasing or non-finite x is refused with the line number, and no output is left behind.
    for (bad_row, needle) in [
        ("999,x,1\n", "x must not decrease"),
        ("nan,x,1\n", "is not finite"),
        ("1e400,x,1\n", "is not finite"),
    ] {
        let bad_csv = path(&dir, "bad.csv");
        std::fs::write(&bad_csv, format!("{csv}{bad_row}")).unwrap();
        let bad_out = path(&dir, "bad.vzc");
        let output = vzc(&[
            "build",
            "--csv",
            &bad_csv,
            "--x-col",
            "0",
            "--y-col",
            "2",
            "--has-header",
            "-o",
            &bad_out,
        ]);
        assert_eq!(output.status.code(), Some(1));
        assert!(
            stderr(&output).contains("line 502") && stderr(&output).contains(needle),
            "{}",
            stderr(&output)
        );
        assert!(!std::path::Path::new(&bad_out).exists());
    }
}

#[test]
fn usage_errors_exit_with_2_and_failures_with_1() {
    let dir = scratch("usage");
    let y = path(&dir, "y.raw");
    std::fs::write(&y, [0u8; 80]).unwrap();
    let out = path(&dir, "out.vzc");
    let usage: Vec<Vec<&str>> = vec![
        vec![],
        vec!["frobnicate"],
        vec!["build"],
        vec!["build", "--y", &y, "-o", &out],
        vec![
            "build", "--y", &y, "--dtype", "u8", "--start", "0", "--step", "1", "-o", &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "-o", &out,
        ],
        vec!["build", "--y", &y, "--dtype", "i32", "-o", &out],
        vec![
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "--x", &y, "-o",
            &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "i32", "--start", "zero", "--step", "1", "-o", &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "--meta",
            "novalue", "-o", &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "--bogus", "-o",
            &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o",
        ],
        vec!["build", "--csv", &y, "--y-col", "0", "-o", &out],
        // The ladder base is an even integer from 2 to 2^20 in both modes.
        vec![
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "--base", "7",
            "-o", &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "f64", "--x", &y, "--base", "7", "-o", &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "f64", "--x", &y, "--base", "1", "-o", &out,
        ],
        vec![
            "build", "--y", &y, "--dtype", "f64", "--x", &y, "--base", "2097152", "-o", &out,
        ],
        vec!["verify", &out, "--base", "7"],
        // Out of range is an error, not a wrapped value.
        vec!["verify", &out, "--seed", "4294967297"],
        vec!["info"],
        vec!["info", &out, &out],
        vec!["snap", &out, "--x-min", "0"],
        vec!["query", &out],
        vec!["verify", &out, "--viewports", "many"],
        vec![
            "fixture",
            "--kind",
            "triangle",
            "--count",
            "1",
            "--seed",
            "1",
            "--out-prefix",
            &y,
        ],
    ];
    for args in &usage {
        let output = vzc(args);
        assert_eq!(
            output.status.code(),
            Some(2),
            "vzc {args:?}: {}",
            stderr(&output)
        );
        assert!(stderr(&output).contains("USAGE"), "vzc {args:?}");
        assert!(stdout(&output).is_empty());
    }
    assert!(!std::path::Path::new(&out).exists());

    // Runtime failures: missing files, a file that is not a chart file.
    for args in [
        vec!["info", &out],
        vec!["info", &y],
        vec!["verify", &y],
        vec!["query", &y, "--x-min", "0", "--x-max", "1", "--width", "2"],
    ] {
        let output = vzc(&args);
        assert_eq!(output.status.code(), Some(1), "vzc {args:?}");
        assert!(!stderr(&output).contains("USAGE"));
    }
    let output = vzc(&[
        "build",
        "--y",
        &path(&dir, "missing"),
        "--dtype",
        "i32",
        "--start",
        "0",
        "--step",
        "1",
        "-o",
        &out,
    ]);
    assert_eq!(output.status.code(), Some(1));

    // A good file, then requests it cannot answer.
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &out,
    ]);
    for args in [
        vec![
            "query", &out, "--x-min", "5", "--x-max", "1", "--width", "2",
        ],
        vec![
            "query", &out, "--x-min", "0", "--x-max", "1", "--width", "0",
        ],
        vec![
            "query",
            &out,
            "--level",
            "0",
            "--first-bucket",
            "0",
            "--buckets-per-column",
            "1",
            "--width",
            "2",
        ],
        vec![
            "query", &out, "--level", "0", "--x-min", "0", "--x-max", "1", "--width", "2",
        ],
        vec!["snap", &out, "--x-min", "0", "--x-max", "1", "--width", "2"],
    ] {
        assert_eq!(vzc(&args).status.code(), Some(2), "vzc {args:?}");
    }
    let help = ok(&["--help"]);
    assert!(help.contains("vzc build") && help.contains("vzc verify"));
    // Negative numbers are values, not options.
    let view = ok(&[
        "query", &out, "--x-min", "-5", "--x-max", "3", "--width", "2",
    ]);
    assert!(
        view.starts_with(r#"{"mode":"raw","exact":true,"x":[0,"#),
        "{view}"
    );
}

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn the_output_cannot_be_an_input_and_is_replaced_whole() {
    let dir = scratch("alias");
    let y = path(&dir, "y.raw");
    let y_bytes: Vec<u8> = (0..1000i32).flat_map(|v| v.to_le_bytes()).collect();
    std::fs::write(&y, &y_bytes).unwrap();
    let x = path(&dir, "x.raw");
    let x_bytes: Vec<u8> = (0..1000).flat_map(|i| (i as f64).to_le_bytes()).collect();
    std::fs::write(&x, &x_bytes).unwrap();
    let csv = path(&dir, "in.csv");
    let csv_text: String = (0..50).map(|i| format!("{i},{}\n", i * 3)).collect();
    std::fs::write(&csv, &csv_text).unwrap();

    // Every way of naming the y column as the output is refused, and the
    // column is left as it was.
    let sub = dir.join("sub");
    std::fs::create_dir(&sub).unwrap();
    let mut aliases = vec![y.clone(), path(&sub, "../y.raw")];
    #[cfg(unix)]
    {
        let soft = path(&dir, "soft.vzc");
        std::os::unix::fs::symlink(&y, &soft).unwrap();
        let hard = path(&dir, "hard.vzc");
        std::fs::hard_link(&y, &hard).unwrap();
        aliases.push(soft);
        aliases.push(hard);
    }
    let before = names(&dir);
    for alias in &aliases {
        let output = vzc(&[
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", alias,
        ]);
        assert_eq!(
            output.status.code(),
            Some(2),
            "-o {alias}: {}",
            stderr(&output)
        );
        assert!(
            stderr(&output).contains("is the --y input"),
            "{}",
            stderr(&output)
        );
        assert_eq!(std::fs::read(&y).unwrap(), y_bytes, "-o {alias}");
        // Explicit mode: the y column and the x column.
        let output = vzc(&["build", "--y", &y, "--dtype", "i32", "--x", &x, "-o", alias]);
        assert_eq!(output.status.code(), Some(2), "-o {alias}");
        assert_eq!(std::fs::read(&y).unwrap(), y_bytes, "-o {alias}");
    }
    let output = vzc(&["build", "--y", &y, "--dtype", "i32", "--x", &x, "-o", &x]);
    assert_eq!(output.status.code(), Some(2));
    assert!(
        stderr(&output).contains("is the --x input"),
        "{}",
        stderr(&output)
    );
    assert_eq!(std::fs::read(&x).unwrap(), x_bytes);
    let output = vzc(&[
        "build", "--csv", &csv, "--x-col", "0", "--y-col", "1", "-o", &csv,
    ]);
    assert_eq!(output.status.code(), Some(2));
    assert!(
        stderr(&output).contains("is the --csv input"),
        "{}",
        stderr(&output)
    );
    assert_eq!(std::fs::read_to_string(&csv).unwrap(), csv_text);
    assert_eq!(names(&dir), before, "a refused build left something behind");

    // A build that fails leaves an existing output as it was, a new output
    // absent, and no temporary file.
    let out = path(&dir, "out.vzc");
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &out,
    ]);
    let good = std::fs::read(&out).unwrap();
    assert_eq!(ok(&["verify", &out, "--viewports", "5"]), "ok\n");
    let nan = path(&dir, "nan.raw");
    let mut nan_bytes: Vec<u8> = (0..1000).flat_map(|i| (i as f32).to_le_bytes()).collect();
    nan_bytes[2000..2004].copy_from_slice(&f32::NAN.to_le_bytes());
    std::fs::write(&nan, &nan_bytes).unwrap();
    let listing = names(&dir);
    for target in [out.clone(), path(&dir, "new.vzc")] {
        let output = vzc(&[
            "build", "--y", &nan, "--dtype", "f32", "--start", "0", "--step", "1", "-o", &target,
        ]);
        assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
        assert!(
            stderr(&output).contains("not finite"),
            "{}",
            stderr(&output)
        );
    }
    assert_eq!(
        std::fs::read(&out).unwrap(),
        good,
        "a failed build damaged the old output"
    );
    assert_eq!(names(&dir), listing, "a failed build left something behind");

    // A build that succeeds replaces the old output, keeps its permissions
    // and leaves no temporary file.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&out, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "5", "--step", "2", "-o", &out,
    ]);
    assert!(ok(&["info", &out]).contains(r#""x":{"start":5,"step":2}"#));
    assert_eq!(ok(&["verify", &out, "--viewports", "5"]), "ok\n");
    assert_eq!(names(&dir), listing);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&out).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}

#[test]
fn csv_scratch_files_are_private_and_removed() {
    let dir = scratch("csv-scratch");
    let csv = path(&dir, "in.csv");
    let csv_text: String = (0..200).map(|i| format!("{i},{}\n", i % 9)).collect();
    std::fs::write(&csv, &csv_text).unwrap();
    let temp = dir.join("temp");
    std::fs::create_dir(&temp).unwrap();
    // What an attacker who can write to the temporary directory could do
    // when the scratch files were named after the process id and opened
    // with File::create: plant links there and have them followed.
    let victim = path(&dir, "victim");
    std::fs::write(&victim, "precious\n").unwrap();
    #[cfg(unix)]
    {
        let me = std::process::id();
        for pid in me..me + 3000 {
            for column in ["y", "x"] {
                let planted = temp.join(format!(".vzc-csv-{pid}.{column}"));
                std::os::unix::fs::symlink(&victim, planted).unwrap();
            }
        }
    }
    let planted = names(&temp);
    let out = path(&dir, "out.vzc");
    let temp_dir = temp.to_string_lossy().into_owned();
    ok(&[
        "build",
        "--csv",
        &csv,
        "--x-col",
        "0",
        "--y-col",
        "1",
        "--temp-dir",
        &temp_dir,
        "-o",
        &out,
    ]);
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), "precious\n");
    assert_eq!(names(&temp), planted, "scratch files were left behind");
    assert_eq!(ok(&["verify", &out, "--viewports", "5"]), "ok\n");
    assert!(ok(&["info", &out]).contains(r#""mode":"explicit","count":200"#));

    // A CSV that fails half way leaves no scratch directory and no output.
    let bad = path(&dir, "bad.csv");
    std::fs::write(&bad, format!("{csv_text}oops,1\n")).unwrap();
    let failed = path(&dir, "failed.vzc");
    let output = vzc(&[
        "build",
        "--csv",
        &bad,
        "--x-col",
        "0",
        "--y-col",
        "1",
        "--temp-dir",
        &temp_dir,
        "-o",
        &failed,
    ]);
    assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), "precious\n");
    assert_eq!(names(&temp), planted);
    assert!(!std::path::Path::new(&failed).exists());
}

#[cfg(unix)]
fn mode_of(path: &str) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
}

#[cfg(unix)]
fn set_mode(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

fn i32_column(path: &str, count: i32) {
    let bytes: Vec<u8> = (0..count).flat_map(|v| (v % 23).to_le_bytes()).collect();
    std::fs::write(path, bytes).unwrap();
}

#[cfg(unix)]
type Runner = Box<dyn Fn(&[&str]) -> Output>;

/// `vzc` as a user who may not create files in a directory of mode 0555.
/// The test's own user will do unless it is root, whom the mode does not
/// stop; then the unprivileged user "nobody" runs it, if it can reach the
/// files at all. `None` when neither is possible here.
#[cfg(unix)]
fn vzc_without_privilege(locked: &std::path::Path) -> Option<Runner> {
    use std::os::unix::process::CommandExt;
    let probe = locked.join("probe");
    if std::fs::File::create(&probe).is_err() {
        return Some(Box::new(vzc));
    }
    std::fs::remove_file(&probe).unwrap();
    let as_nobody = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_vzc"))
            .args(args)
            .uid(65534)
            .gid(65534)
            .output()
    };
    // Can that user run the binary and read the files?
    let existing = locked.join("out.vzc");
    match as_nobody(&["info", &existing.to_string_lossy()]) {
        Ok(output) if output.status.success() => {
            Some(Box::new(move |args| as_nobody(args).expect("run vzc")))
        }
        _ => None,
    }
}

#[cfg(unix)]
#[test]
fn a_build_that_cannot_stage_leaves_the_destination_alone() {
    let mut dir = workspace("locked");
    set_mode(&dir, 0o755);
    let y = path(&dir, "y.raw");
    i32_column(&y, 1000);
    let locked = dir.join("d");
    std::fs::create_dir(&locked).unwrap();
    let out = path(&locked, "out.vzc");
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &out,
    ]);
    let old = std::fs::read(&out).unwrap();
    // The chart may be written by anyone; its directory takes no new files.
    set_mode(std::path::Path::new(&out), 0o666);
    dir.lock(&locked);
    let listing = names(&locked);

    let Some(run) = vzc_without_privilege(&locked) else {
        eprintln!("skipped: no way to run vzc without privilege over {locked:?}");
        return;
    };
    // A build that would succeed, one that fails after the output is
    // opened (a step of zero), and one into a new name in that directory.
    for (step, target) in [("2", "out.vzc"), ("0", "out.vzc"), ("2", "new.vzc")] {
        let target = path(&locked, target);
        let output = run(&[
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", step, "-o", &target,
        ]);
        assert_eq!(
            output.status.code(),
            Some(1),
            "step {step}: {}",
            stderr(&output)
        );
        if step != "0" {
            assert!(
                stderr(&output).contains("cannot create a temporary file"),
                "{}",
                stderr(&output)
            );
        }
        assert_eq!(
            std::fs::read(&out).unwrap(),
            old,
            "the old chart was damaged"
        );
        assert_eq!(names(&locked), listing);
    }
}

#[cfg(unix)]
#[test]
fn a_symbolic_link_output_keeps_the_link_and_replaces_its_target() {
    let dir = workspace("link");
    let y = path(&dir, "y.raw");
    i32_column(&y, 1000);
    let nan = path(&dir, "nan.raw");
    std::fs::write(&nan, f32::NAN.to_le_bytes().repeat(10)).unwrap();
    // The link and the chart it names live in different directories.
    let links = dir.join("links");
    let charts = dir.join("charts");
    std::fs::create_dir(&links).unwrap();
    std::fs::create_dir(&charts).unwrap();
    let real = path(&charts, "real.vzc");
    let link = path(&links, "current.vzc");
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &real,
    ]);
    let old = std::fs::read(&real).unwrap();
    set_mode(std::path::Path::new(&real), 0o640);
    std::os::unix::fs::symlink(&real, &link).unwrap();
    // Through a second link too.
    let hop = path(&links, "hop.vzc");
    std::os::unix::fs::symlink(&link, &hop).unwrap();
    let is_link = |p: &str| {
        std::fs::symlink_metadata(p)
            .unwrap()
            .file_type()
            .is_symlink()
    };

    // A failed build through the link leaves the chart as it was.
    let output = vzc(&[
        "build", "--y", &nan, "--dtype", "f32", "--start", "0", "--step", "1", "-o", &link,
    ]);
    assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
    assert_eq!(std::fs::read(&real).unwrap(), old);

    for (step, through) in [("2", &link), ("3", &hop)] {
        ok(&[
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", step, "-o", through,
        ]);
        assert!(
            is_link(&link) && is_link(&hop),
            "a link was replaced by a file"
        );
        assert!(!is_link(&real));
        let info = ok(&["info", &real]);
        assert!(
            info.contains(&format!(r#""x":{{"start":0,"step":{step}}}"#)),
            "{info}"
        );
        assert_eq!(ok(&["verify", through, "--viewports", "5"]), "ok\n");
        assert_eq!(mode_of(&real), 0o640);
        // Staged beside the chart, and nothing left in either directory.
        assert_eq!(names(&charts), vec!["real.vzc".to_string()]);
        assert_eq!(
            names(&links),
            vec!["current.vzc".to_string(), "hop.vzc".to_string()]
        );
    }

    // A link that names nothing is an error: nothing is created.
    let dangling = path(&links, "dangling.vzc");
    let missing = path(&charts, "missing.vzc");
    std::os::unix::fs::symlink(&missing, &dangling).unwrap();
    let output = vzc(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &dangling,
    ]);
    assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
    assert!(
        stderr(&output).contains("symbolic link"),
        "{}",
        stderr(&output)
    );
    assert!(is_link(&dangling));
    assert!(!std::path::Path::new(&missing).exists());
    assert_eq!(names(&charts), vec!["real.vzc".to_string()]);
    // A link to a directory likewise.
    let to_dir = path(&links, "dir.vzc");
    std::os::unix::fs::symlink(&charts, &to_dir).unwrap();
    let output = vzc(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &to_dir,
    ]);
    assert_eq!(output.status.code(), Some(1), "{}", stderr(&output));
    assert_eq!(names(&charts), vec!["real.vzc".to_string()]);
}

#[cfg(unix)]
#[test]
fn a_device_is_written_in_place() {
    use std::os::unix::fs::FileTypeExt;
    let dir = workspace("device");
    let y = path(&dir, "y.raw");
    i32_column(&y, 1000);
    let is_device = || {
        std::fs::symlink_metadata("/dev/null")
            .unwrap()
            .file_type()
            .is_char_device()
    };
    assert!(is_device());
    let output = vzc(&[
        "build",
        "--y",
        &y,
        "--dtype",
        "i32",
        "--start",
        "0",
        "--step",
        "1",
        "-o",
        "/dev/null",
    ]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(is_device(), "/dev/null was replaced");
    // And through a link to it.
    let link = path(&dir, "null.vzc");
    std::os::unix::fs::symlink("/dev/null", &link).unwrap();
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &link,
    ]);
    assert!(is_device());
    assert!(std::fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());
    // Nothing can be read back from a device, so --verify is refused.
    let output = vzc(&[
        "build",
        "--y",
        &y,
        "--dtype",
        "i32",
        "--start",
        "0",
        "--step",
        "1",
        "--verify",
        "-o",
        "/dev/null",
    ]);
    assert_eq!(output.status.code(), Some(2), "{}", stderr(&output));
    assert!(
        stderr(&output).contains("--verify needs"),
        "{}",
        stderr(&output)
    );
    assert!(is_device());
    assert_eq!(
        names(&dir),
        vec!["null.vzc".to_string(), "y.raw".to_string()]
    );
}

#[test]
fn build_verify_checks_the_new_chart_before_it_replaces_the_old_one() {
    let dir = workspace("build-verify");
    let y = path(&dir, "y.raw");
    i32_column(&y, 20_000);
    let out = path(&dir, "out.vzc");
    // Uniform, with a ladder other than the default one.
    let output = vzc(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "--base", "16",
        "--verify", "-o", &out,
    ]);
    assert!(output.status.success(), "{}", stderr(&output));
    let log = stderr(&output);
    assert!(log.contains("not yet in place"), "{log}");
    assert!(log.contains("records re-derived"), "{log}");
    assert!(log.contains("viewports checked: 100 aligned"), "{log}");
    assert!(stdout(&output).is_empty());
    assert_eq!(
        ok(&["verify", &out, "--base", "16", "--viewports", "5"]),
        "ok\n"
    );
    let first = std::fs::read(&out).unwrap();
    // The check changes nothing in the file that is written.
    let plain = path(&dir, "plain.vzc");
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "--base", "16", "-o",
        &plain,
    ]);
    assert!(std::fs::read(&plain).unwrap() == first);
    // Explicit mode, from a CSV, replacing the chart that is there.
    let csv = path(&dir, "in.csv");
    let text: String = (0..3000)
        .map(|i| format!("{},{}\n", i * 2, i % 31))
        .collect();
    std::fs::write(&csv, text).unwrap();
    let output = vzc(&[
        "build", "--csv", &csv, "--x-col", "0", "--y-col", "1", "--verify", "-o", &out,
    ]);
    assert!(output.status.success(), "{}", stderr(&output));
    assert!(ok(&["info", &out]).contains(r#""mode":"explicit","count":3000"#));
    assert_eq!(
        names(&dir),
        vec![
            "in.csv".to_string(),
            "out.vzc".to_string(),
            "plain.vzc".to_string(),
            "y.raw".to_string()
        ]
    );
}

/// Run `vzc` and wait at most `limit` for it: a command that hangs is
/// killed and fails the test instead of stalling the suite.
fn vzc_within(limit: std::time::Duration, args: &[&str]) -> Output {
    use std::process::Stdio;
    let mut child = Command::new(env!("CARGO_BIN_EXE_vzc"))
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run vzc");
    let began = std::time::Instant::now();
    loop {
        match child.try_wait().expect("wait for vzc") {
            Some(_) => return child.wait_with_output().expect("collect vzc output"),
            None if began.elapsed() >= limit => {
                let _ = child.kill();
                let _ = child.wait();
                panic!("vzc {args:?} had not finished after {limit:?}");
            }
            None => std::thread::sleep(std::time::Duration::from_millis(10)),
        }
    }
}

#[cfg(unix)]
#[test]
fn verify_with_a_pipe_as_output_is_refused_before_the_pipe_is_opened() {
    use std::io::Read;
    use std::os::unix::fs::FileTypeExt;
    use std::time::Duration;
    let limit = Duration::from_secs(20);
    let dir = workspace("fifo");
    let y = path(&dir, "y.raw");
    i32_column(&y, 1000);
    let csv = path(&dir, "in.csv");
    let text: String = (0..100).map(|i| format!("{i},{}\n", i % 7)).collect();
    std::fs::write(&csv, text).unwrap();
    let fifo = path(&dir, "out.fifo");
    let made = Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .expect("run mkfifo");
    assert!(made.success());
    let link = path(&dir, "link.vzc");
    std::os::unix::fs::symlink(&fifo, &link).unwrap();
    let is_fifo = || {
        std::fs::symlink_metadata(&fifo)
            .unwrap()
            .file_type()
            .is_fifo()
    };
    assert!(is_fifo());
    let listing = names(&dir);

    // Nobody reads the pipe: opening it for writing would wait for ever.
    // The command line is wrong, and must be refused without opening it.
    let raw = [
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "--verify", "-o",
    ];
    let from_csv = [
        "build", "--csv", &csv, "--x-col", "0", "--y-col", "1", "--verify", "-o",
    ];
    for (command, output) in [(&raw[..], &fifo), (&raw[..], &link), (&from_csv[..], &fifo)] {
        let mut args = command.to_vec();
        args.push(output);
        let result = vzc_within(limit, &args);
        assert_eq!(
            result.status.code(),
            Some(2),
            "{args:?}: {}",
            stderr(&result)
        );
        assert!(
            stderr(&result).contains("--verify needs"),
            "{}",
            stderr(&result)
        );
        assert!(is_fifo());
        // Nothing was converted or staged on the way to the refusal.
        assert_eq!(names(&dir), listing);
    }

    // Without --verify a pipe is still written in place. The test holds it
    // open (for reading and writing, which does not wait), so the build
    // does not wait for a reader either; the chart fits in the pipe.
    let regular = path(&dir, "regular.vzc");
    ok(&[
        "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &regular,
    ]);
    let expected = std::fs::read(&regular).unwrap();
    assert!(expected.len() < 60_000, "the chart must fit in a pipe");
    let mut pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&fifo)
        .unwrap();
    let result = vzc_within(
        limit,
        &[
            "build", "--y", &y, "--dtype", "i32", "--start", "0", "--step", "1", "-o", &fifo,
        ],
    );
    assert!(result.status.success(), "{}", stderr(&result));
    assert!(is_fifo(), "the pipe was replaced by a file");
    let (sender, receiver) = std::sync::mpsc::channel();
    let wanted = expected.len();
    std::thread::spawn(move || {
        let mut bytes = vec![0u8; wanted];
        let read = pipe.read_exact(&mut bytes).map(|()| bytes);
        let _ = sender.send(read);
    });
    let written = receiver
        .recv_timeout(limit)
        .expect("the chart did not arrive in the pipe")
        .unwrap();
    assert!(written == expected, "the pipe got a different chart");
}
