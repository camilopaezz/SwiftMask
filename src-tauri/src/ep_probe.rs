//! Whether each GPU execution provider actually works on this machine.
//!
//! Hardware detection (`gpu.rs`) only says an NVIDIA card or a DirectX 12 GPU
//! is present. ORT can still fail to start the provider (missing CUDA or
//! cuDNN libraries, an old driver, missing provider libraries in the package),
//! and by default it then runs the whole session on CPU without saying so.
//! [`status`] runs [`crate::inference::probe_ep`] once per EP and remembers
//! the answer until [`forget_all`] (the benchmark) or an app restart.
//!
//! The probe runs in a child process (this executable with [`CHILD_FLAG`]):
//! a half-installed cuDNN aborts the process instead of returning an error,
//! and a CUDA context would otherwise hold VRAM in the app even when the user
//! runs on CPU.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// A GPU execution provider that failed its probe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnavailableEp {
    pub ep: String,
    /// See [`classify`]: `cuda_missing`, `cudnn_missing`, `driver_missing`,
    /// `driver_too_old`, `provider_missing` or `other`. The frontend turns it into advice.
    pub kind: String,
    /// ORT's error text, for logs and the "details" line.
    pub detail: String,
}

static PROBES: LazyLock<Mutex<HashMap<String, Result<(), UnavailableEp>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Probe `ep` on first use and return the cached result after that. CPU is
/// always usable. Holds the lock while probing so two callers don't both pay
/// for a GPU session load.
pub fn status(ep: &str) -> Result<(), UnavailableEp> {
    status_with(ep, probe_in_child)
}

/// `swiftmask --probe-ep <ep>` runs the probe and exits: code 0 if it passed,
/// 1 with ORT's error on stdout if it failed.
pub const CHILD_FLAG: &str = "--probe-ep";

/// Generous: the first CUDA run on a new GPU can JIT-compile kernels.
const CHILD_TIMEOUT: Duration = Duration::from_secs(120);

/// Call first thing in `main`. Returns the exit code when this process was
/// started as a probe child, `None` for a normal launch.
pub fn child_main() -> Option<i32> {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some(CHILD_FLAG) {
        return None;
    }
    let ep = args.next().unwrap_or_default();
    Some(match crate::inference::probe_ep(&ep) {
        Ok(()) => 0,
        Err(detail) => {
            println!("{detail}");
            1
        }
    })
}

fn probe_in_child(ep: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("can't find own executable: {e}"))?;
    let mut command = Command::new(exe);
    command
        .args([CHILD_FLAG, ep])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Same argv[0] as the app: on Linux it decides where ORT looks for the
    // provider libraries, so the probe must see what real jobs will see.
    #[cfg(unix)]
    if let Some(argv0) = std::env::args_os().next() {
        use std::os::unix::process::CommandExt;
        command.arg0(argv0);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("can't start the probe process: {e}"))?;

    // Drain both pipes on threads so a chatty child can't block on a full pipe.
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = String::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_string(&mut text);
            }
            text
        })
    };
    let stdout = drain(
        child
            .stdout
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );
    let stderr = drain(
        child
            .stderr
            .take()
            .map(|p| Box::new(p) as Box<dyn Read + Send>),
    );

    let deadline = Instant::now() + CHILD_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "the {ep} probe did not finish within {} s",
                    CHILD_TIMEOUT.as_secs()
                ));
            }
            Err(e) => return Err(format!("waiting for the probe process failed: {e}")),
        }
    };
    let stdout = stdout.join().unwrap_or_default();
    let stderr = stderr.join().unwrap_or_default();
    child_result(status.code(), &stdout, &stderr)
}

/// Turn the child's exit into a probe result. Anything but a clean 0 or 1
/// (abort, segfault) is a failure described by the end of its stderr.
fn child_result(code: Option<i32>, stdout: &str, stderr: &str) -> Result<(), String> {
    match code {
        Some(0) => Ok(()),
        Some(1) if !stdout.trim().is_empty() => Err(stdout.trim().to_string()),
        _ => {
            let tail: Vec<&str> = stderr
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect();
            let tail = tail[tail.len().saturating_sub(3)..].join(" | ");
            let how = code.map_or_else(|| "was killed".to_string(), |c| format!("exited with {c}"));
            Err(format!("the probe process {how}: {tail}"))
        }
    }
}

fn status_with(
    ep: &str,
    probe: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), UnavailableEp> {
    let key = ep.to_lowercase();
    if key == crate::inference::EP_CPU {
        return Ok(());
    }
    let mut probes = PROBES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(result) = probes.get(&key) {
        return result.clone();
    }
    let result = probe(&key).map_err(|detail| unavailable(&key, detail));
    match &result {
        Ok(()) => log::info!("execution provider '{key}' passed its probe"),
        Err(u) => log::warn!(
            "execution provider '{key}' is unavailable ({}): {}",
            u.kind,
            u.detail
        ),
    }
    probes.insert(key, result.clone());
    result
}

/// Record that `ep` failed outside a probe, e.g. a job's session load.
pub fn mark_unavailable(ep: &str, detail: &str) {
    let key = ep.to_lowercase();
    let mut probes = PROBES.lock().unwrap_or_else(|e| e.into_inner());
    probes.insert(key.clone(), Err(unavailable(&key, detail.to_string())));
}

/// Probe again on next use, e.g. after the user installs CUDA and re-runs the
/// benchmark.
pub fn forget_all() {
    PROBES.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

fn unavailable(ep: &str, detail: String) -> UnavailableEp {
    UnavailableEp {
        ep: ep.to_string(),
        kind: classify(&detail).to_string(),
        detail,
    }
}

/// Sort ORT's failure text into a cause the UI can explain.
///
/// Library names are checked before the provider library, because a missing
/// cuBLAS shows up as "Failed to load library libonnxruntime_providers_cuda.so
/// with error: libcublasLt.so.13: cannot open shared object file".
pub fn classify(detail: &str) -> &'static str {
    let lower = detail.to_ascii_lowercase();
    // "Cannot load symbol cudnnCreate" is cuDNN aborting when only part of it
    // is installed.
    if lower.contains("libcudnn")
        || lower.contains("cudnn64_")
        || lower.contains("cannot load symbol cudnn")
    {
        "cudnn_missing"
    } else if ["libcublas", "libcudart", "libcurand", "libcufft"]
        .iter()
        .any(|lib| lower.contains(lib))
    {
        "cuda_missing"
    } else if lower.contains("libcuda.so") || lower.contains("nvcuda.dll") {
        // The NVIDIA driver's own library; absent with nouveau or no driver.
        "driver_missing"
    } else if lower.contains("driver version is insufficient")
        || lower.contains("cudaerrorinsufficientdriver")
    {
        "driver_too_old"
    } else if lower.contains("onnxruntime_providers_") {
        "provider_missing"
    } else {
        "other"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `forget_all` clears every key, so tests that read the cache take turns.
    static PROBES_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        PROBES_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[test]
    fn classify_names_the_missing_piece() {
        assert_eq!(
            classify(
                "Failed to load library libonnxruntime_providers_cuda.so with error: \
                 libcublasLt.so.13: cannot open shared object file: No such file or directory"
            ),
            "cuda_missing"
        );
        assert_eq!(
            classify("Could not load library libcudnn_graph.so.9. Error: file not found"),
            "cudnn_missing"
        );
        assert_eq!(
            classify(
                "CUDA failure 35: CUDA driver version is insufficient for CUDA runtime version"
            ),
            "driver_too_old"
        );
        assert_eq!(
            classify(
                "Failed to load library /usr/bin/libonnxruntime_providers_shared.so: \
                 cannot open shared object file: No such file or directory"
            ),
            "provider_missing"
        );
        assert_eq!(
            classify(
                "Failed to load library libonnxruntime_providers_cuda.so with error: \
                 libcuda.so.1: cannot open shared object file: No such file or directory"
            ),
            "driver_missing"
        );
        assert_eq!(
            classify("CUDA failure 100: no CUDA-capable device"),
            "other"
        );
    }

    #[test]
    fn child_result_reads_exit_code_and_output() {
        assert_eq!(child_result(Some(0), "", "noise"), Ok(()));
        assert_eq!(
            child_result(Some(1), "libcudart.so.13: cannot open\n", ""),
            Err("libcudart.so.13: cannot open".to_string())
        );
        // SIGABRT from a half-installed cuDNN: no exit code, reason on stderr.
        let crashed =
            child_result(None, "", "Invalid handle. Cannot load symbol cudnnCreate\n").unwrap_err();
        assert!(crashed.contains("was killed"), "{crashed}");
        assert_eq!(classify(&crashed), "cudnn_missing");
        assert!(child_result(Some(134), "", "")
            .unwrap_err()
            .contains("exited with 134"));
    }

    #[test]
    fn status_probes_once_and_forget_all_reprobes() {
        let _lock = lock();
        // Unique EP name so parallel tests can't touch this key.
        let ep = "test-ep-probe-once";
        let calls = std::cell::Cell::new(0);
        let failing = |_: &str| {
            calls.set(calls.get() + 1);
            Err("libcudart.so.13: cannot open shared object file".to_string())
        };
        let first = status_with(ep, failing).unwrap_err();
        assert_eq!(first.kind, "cuda_missing");
        assert_eq!(status_with(ep, failing), Err(first));
        assert_eq!(calls.get(), 1, "second call must use the cached result");

        // After forget_all the next call must probe again.
        forget_all();
        assert_eq!(status_with(ep, |_| Ok(())), Ok(()));
    }

    #[test]
    fn cpu_is_always_usable_without_probing() {
        assert_eq!(
            status_with("CPU", |_| panic!("CPU must not be probed")),
            Ok(())
        );
    }

    #[test]
    fn mark_unavailable_overrides_a_passed_probe() {
        let _lock = lock();
        let ep = "test-ep-mark";
        assert_eq!(status_with(ep, |_| Ok(())), Ok(()));
        mark_unavailable(ep, "libcublas.so.13: cannot open shared object file");
        let err = status_with(ep, |_| Ok(())).unwrap_err();
        assert_eq!(err.kind, "cuda_missing");
    }
}
