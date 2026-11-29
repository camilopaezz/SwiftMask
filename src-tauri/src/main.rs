// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `swiftmask --probe-ep cuda`: check one GPU provider in a throwaway process.
    if let Some(code) = swiftmask_lib::probe_child_main() {
        std::process::exit(code);
    }
    env_logger::init();
    swiftmask_lib::run()
}
