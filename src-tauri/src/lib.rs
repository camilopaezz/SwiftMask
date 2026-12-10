mod argv0;
pub mod clipboard_import;
pub mod commands;
mod config;
pub mod download;
mod ep_probe;
pub mod error;
mod events;
mod folder_watch;
mod fs_util;
mod gpu;
mod image_ext;
pub mod image_io;
pub mod inference;
pub mod job;
pub mod models;
pub mod pipeline;
pub mod processing;

/// Call first thing in `main`: on Linux, restarts the process if argv[0]
/// isn't absolute, so ONNX Runtime finds its GPU provider libraries.
pub fn ensure_absolute_argv0() {
    argv0::ensure_absolute()
}

/// Exit code if this process was started to probe a GPU provider
/// (see [`ep_probe::child_main`]); `None` for a normal launch.
pub fn probe_child_main() -> Option<i32> {
    ep_probe::child_main()
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            crate::clipboard_import::cleanup_session(app.handle());
            Ok(())
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .manage(crate::processing::ProcessingState::new())
        .manage(crate::download::DownloadState::new())
        .manage(std::sync::Arc::new(
            crate::folder_watch::FolderWatchState::new(),
        ))
        .invoke_handler(tauri::generate_handler![
            commands::detect_gpu,
            commands::run_benchmark,
            commands::set_ep,
            commands::set_model_precision,
            commands::list_models,
            commands::download_model,
            commands::cancel_download,
            commands::remove_image_background,
            commands::cancel_inference,
            commands::path_exists,
            commands::path_is_dir,
            commands::pick_output_dir,
            commands::clear_output_dir,
            commands::pick_folder,
            commands::list_folder_images,
            commands::ensure_dir,
            commands::watch_folder_start,
            commands::watch_folder_stop,
            commands::get_runtime_info,
            commands::get_config,
            commands::import_clipboard_images,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                crate::clipboard_import::cleanup_session(app);
            }
        });
}
