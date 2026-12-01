// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Before anything loads ORT: it finds its provider libraries via argv[0].
    swiftmask_lib::ensure_absolute_argv0();
    // `swiftmask --probe-ep cuda`: check one GPU provider in a throwaway process.
    if let Some(code) = swiftmask_lib::probe_child_main() {
        std::process::exit(code);
    }
    env_logger::init();
    swiftmask_lib::run()
}
