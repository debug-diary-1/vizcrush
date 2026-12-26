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
