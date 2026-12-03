//! Make sure ONNX Runtime can find its provider libraries on Linux.
//!
//! ORT is linked statically, so it looks for `libonnxruntime_providers_*.so`
//! next to "its own module", which `dladdr` reports as argv[0]. A launcher
//! that starts us by bare name (`Exec=swiftmask` in the .deb/.rpm desktop
//! entry, a shell's PATH lookup, the AppImage's AppRun) leaves argv[0] as
//! `swiftmask`, which ORT resolves against the working directory. Every GPU
//! provider then fails to load and jobs quietly run on CPU.
//!
//! [`ensure_absolute`] re-executes the app once with argv[0] set to the real
//! executable path, before anything else runs.

#[cfg(target_os = "linux")]
use std::ffi::OsStr;
#[cfg(target_os = "linux")]
use std::path::Path;

/// Whether argv[0] would make ORT look in the wrong directory.
#[cfg(target_os = "linux")]
fn needs_reexec(argv0: Option<&OsStr>) -> bool {
    argv0.is_some_and(|a| !Path::new(a).is_absolute())
}

/// On Linux, replace this process with itself started under an absolute
/// argv[0] if it wasn't. Returns only when no re-exec was needed or it failed
/// (then the app runs on as before, on CPU if the GPU providers can't load).
pub fn ensure_absolute() {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;

        let mut args = std::env::args_os();
        if !needs_reexec(args.next().as_deref()) {
            return;
        }
        let Ok(exe) = std::env::current_exe() else {
            return;
        };
        // `exec` only returns on failure; the new process has an absolute
        // argv[0], so it never re-executes again.
        let err = std::process::Command::new(&exe)
            .arg0(&exe)
            .args(args)
            .exec();
        eprintln!("swiftmask: couldn't restart with an absolute argv[0]: {err}");
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn bare_and_relative_names_need_reexec() {
        assert!(needs_reexec(Some(OsStr::new("swiftmask"))));
        assert!(needs_reexec(Some(OsStr::new("bin/swiftmask"))));
        assert!(needs_reexec(Some(OsStr::new("./swiftmask"))));
    }

    #[test]
    fn absolute_or_missing_argv0_is_left_alone() {
        assert!(!needs_reexec(Some(OsStr::new("/usr/bin/swiftmask"))));
        assert!(!needs_reexec(None));
    }
}
