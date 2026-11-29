//! The app's `--probe-ep` mode, which `ep_probe::status` runs in a child
//! process, exits with the probe result instead of opening a window.

use std::process::Command;

fn probe(ep: &str) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_swiftmask"))
        .args(["--probe-ep", ep])
        .output()
        .expect("run swiftmask --probe-ep")
}

#[test]
fn cpu_probe_exits_zero() {
    let out = probe("cpu");
    assert_eq!(out.status.code(), Some(0), "{out:?}");
}

#[test]
fn unsupported_ep_exits_one_with_the_reason_on_stdout() {
    let out = probe("not-a-real-ep");
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "not-a-real-ep is not supported on this platform"
    );
}

/// The real GPU probe, in its own process as the app runs it. It must report
/// a result (0, or 1 with a reason) and never crash, whether or not this
/// machine has a working GPU stack.
#[test]
fn gpu_probe_reports_a_result_instead_of_crashing() {
    let ep = if cfg!(windows) { "directml" } else { "cuda" };
    let out = probe(ep);
    let stdout = String::from_utf8_lossy(&out.stdout);
    eprintln!("{ep} probe: {:?} {}", out.status.code(), stdout.trim());
    match out.status.code() {
        Some(0) => {}
        Some(1) => assert!(!stdout.trim().is_empty(), "exit 1 needs a reason"),
        other => panic!(
            "{ep} probe crashed ({other:?}): {}",
            String::from_utf8_lossy(&out.stderr)
        ),
    }
}
