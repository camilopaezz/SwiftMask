use std::panic::AssertUnwindSafe;
use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;

use crate::config::Config;
use crate::error::AppError;
use ndarray::Array4;

use crate::download::DownloadState;
use crate::events::{
    InferenceDonePayload, InferenceErrorPayload, InferenceFallbackPayload,
    InferenceProgressPayload, JobTimings, RuntimeInfo, INFERENCE_DONE, INFERENCE_ERROR,
    INFERENCE_FALLBACK, INFERENCE_PROGRESS,
};
use crate::gpu::{BenchmarkResult, GpuInfo};
use crate::job::{JobDeps, JobSink, ProcessingJob};
use crate::models::ModelMeta;
use crate::processing::{ProcessingSlotGuard, ProcessingState};

struct AppJobSink<'a> {
    app: &'a AppHandle,
    id: &'a str,
}

impl AppJobSink<'_> {
    fn emit(&self, event: &str, payload: impl serde::Serialize + Clone) -> Result<(), AppError> {
        self.app
            .emit(event, payload)
            .map_err(|e| crate::error::inference_error(e.to_string()))
    }

    fn emit_error(&self, code: &str, message: &str) {
        let _ = self.app.emit(
            INFERENCE_ERROR,
            InferenceErrorPayload {
                id: self.id,
                code,
                message,
            },
        );
    }
}

impl JobSink for AppJobSink<'_> {
    fn on_progress(&self, stage: &str, pct: f32) -> Result<(), AppError> {
        self.emit(
            INFERENCE_PROGRESS,
            InferenceProgressPayload {
                id: self.id,
                stage,
                pct,
            },
        )
    }

    fn on_done(&self, output_path: &str, timings: &JobTimings) -> Result<(), AppError> {
        self.emit(
            INFERENCE_DONE,
            InferenceDonePayload {
                id: self.id,
                output_path,
                timings,
            },
        )
    }

    fn on_error(&self, err: &AppError) {
        self.emit_error(
            crate::error::error_code(err),
            &crate::error::error_message(err),
        );
    }

    fn on_fallback(&self, reason: &str, from_ep: &str, to_ep: &str) -> Result<(), AppError> {
        self.emit(
            INFERENCE_FALLBACK,
            InferenceFallbackPayload {
                id: self.id,
                reason,
                from_ep,
                to_ep,
            },
        )
    }
}

#[tauri::command]
pub async fn detect_gpu() -> Result<GpuInfo, AppError> {
    tauri::async_runtime::spawn_blocking(crate::gpu::detect_gpu)
        .await
        .map_err(|e| crate::error::inference_error(e.to_string()))?
}

#[tauri::command]
pub async fn run_benchmark(app: AppHandle) -> Result<BenchmarkResult, AppError> {
    tauri::async_runtime::spawn_blocking(move || crate::gpu::run_benchmark(&app))
        .await
        .map_err(|e| crate::error::inference_error(e.to_string()))?
}

#[tauri::command]
pub async fn set_ep(app: AppHandle, ep: String) -> Result<(), AppError> {
    let normalized = ep.to_lowercase();
    if !matches!(
        normalized.as_str(),
        crate::inference::EP_CPU | crate::inference::EP_DIRECTML | crate::inference::EP_CUDA
    ) {
        return Err(AppError::Config(format!(
            "unknown execution provider: {}",
            ep
        )));
    }
    crate::gpu::persist_ep(&app, &normalized)
}

#[tauri::command]
pub async fn list_models(app: AppHandle) -> Result<Vec<ModelMeta>, AppError> {
    crate::models::list_models(&app)
}

#[tauri::command]
pub async fn download_model(
    app: AppHandle,
    state: State<'_, Arc<DownloadState>>,
    model_id: String,
) -> Result<(), AppError> {
    crate::models::download_model(&app, state.inner(), &model_id).await
}

#[tauri::command]
pub async fn cancel_download(state: State<'_, Arc<DownloadState>>) -> Result<(), AppError> {
    if !state.is_busy() {
        return Ok(());
    }
    state.cancel();
    state.wait_until_idle().await;
    Ok(())
}

#[tauri::command]
pub async fn remove_image_background(
    app: AppHandle,
    state: State<'_, Arc<ProcessingState>>,
    args: ProcessingJob,
) -> Result<(), AppError> {
    state.try_acquire(&args.id)?;
    // Acquire the guard before scheduling so dropping an unstarted task also frees the slot.
    let guard = ProcessingSlotGuard(state.inner().clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let sink = AppJobSink {
            app: &app,
            id: &args.id,
        };
        let result = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let execution_provider = || Ok(crate::config::load_config(&app)?.execution_provider());
            let model_is_ready =
                |model: &crate::models::ModelEntry| crate::models::model_is_cached(&app, model);
            let load_model_bytes = |model: &crate::models::ModelEntry| {
                if model.bundled {
                    Ok(crate::inference::U2NETP_MODEL_BYTES.to_vec())
                } else {
                    Ok(std::fs::read(crate::models::model_cache_path(
                        &app, model,
                    )?)?)
                }
            };
            let run_inference = |model_id: &str, ep: &str, tensor: &Array4<f32>| {
                let model = crate::models::find_model(model_id)?;
                crate::inference::with_session(
                    model_id,
                    ep,
                    || load_model_bytes(model),
                    |session| crate::inference::run(session, tensor),
                )
            };
            let deps = JobDeps {
                sink: &sink,
                execution_provider: &execution_provider,
                model_is_ready: &model_is_ready,
                run_inference: &run_inference,
                gpu_oom: &crate::inference::GPU_OOM_MEMO,
                eps: &crate::job::ProbedEps,
            };
            crate::job::run(&args, &_guard.0, &deps)
        }));
        match result {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                // job::run already called sink.on_error. OOM path also drops
                // sessions inside with_session; belt-and-suspenders here so a
                // future error site that skips that still releases multi-GB.
                if crate::inference::is_likely_oom(&err) {
                    crate::inference::invalidate_all_sessions();
                }
            }
            Err(_) => {
                // Panic can leave the ORT/DirectML session in a bad state with
                // committed GPU/system memory. Destroy the cache so the idle
                // process does not keep multi-GB around.
                crate::inference::invalidate_all_sessions();
                sink.emit_error(crate::error::code::UNKNOWN, "worker panic");
            }
        }
    })
    .await
    .map_err(|e| crate::error::inference_error(e.to_string()))
}

#[tauri::command]
pub async fn cancel_inference(
    state: State<'_, Arc<ProcessingState>>,
    job_id: String,
) -> Result<(), AppError> {
    // Scoped: a late cancel for a finished job must not trip the next run.
    // Only wait when this job was actually active — a stale id must not block
    // on an unrelated worker holding the slot.
    if state.cancel_job(&job_id) {
        // Block until the worker releases the slot so a follow-up Process cannot
        // race the still-running job (RAM spike from overlapping inference).
        // Cancel is cooperative (checked between pipeline stages); long ORT
        // inferring work may delay return until that stage finishes.
        state.wait_until_idle().await;
    }
    Ok(())
}

#[tauri::command]
pub async fn import_clipboard_images(
    app: AppHandle,
) -> Result<crate::clipboard_import::ClipboardImport, AppError> {
    crate::clipboard_import::import(app).await
}

/// Check whether a path exists using native FS (not the scoped frontend plugin).
/// Required for overwrite prompts when the output dir is outside `$HOME` etc.
#[tauri::command]
pub async fn path_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[tauri::command]
pub async fn pick_output_dir(app: AppHandle) -> Result<Option<String>, AppError> {
    let current_dir = crate::config::load_config(&app)?
        .output_dir
        .map(PathBuf::from)
        .filter(|p| p.is_dir());

    let picked = choose_folder(&app, current_dir).await?;
    if picked.is_some() {
        // Reload after the dialog in case another setting changed.
        crate::config::update_config(&app, |config| config.output_dir = picked.clone())?;
    }
    Ok(picked)
}

/// Clear custom output directory so outputs land next to each input again.
#[tauri::command]
pub async fn clear_output_dir(app: AppHandle) -> Result<(), AppError> {
    crate::config::update_config(&app, |config| config.output_dir = None)
}

#[tauri::command]
pub async fn get_runtime_info() -> Result<RuntimeInfo, AppError> {
    Ok(RuntimeInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        ort_version: format!("1.{}", ort::MINOR_VERSION),
    })
}

/// Top-level image paths only (non-recursive). Hidden files skipped.
#[tauri::command]
pub async fn list_folder_images(path: String) -> Result<Vec<String>, AppError> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(AppError::Dialog(format!("not a directory: {path}")));
    }
    let mut out = Vec::new();
    let read = std::fs::read_dir(&dir).map_err(|e| AppError::Dialog(e.to_string()))?;
    for entry in read {
        let entry = entry.map_err(|e| AppError::Dialog(e.to_string()))?;
        let file_type = entry
            .file_type()
            .map_err(|e| AppError::Dialog(e.to_string()))?;
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        if crate::image_ext::is_visible_image(&path) {
            out.push(path.to_string_lossy().into_owned());
        }
    }
    out.sort();
    Ok(out)
}

/// Create directory (and parents) if missing. Used for `{folder}-nobg` outputs.
#[tauri::command]
pub async fn ensure_dir(path: String) -> Result<(), AppError> {
    std::fs::create_dir_all(&path).map_err(|e| AppError::Dialog(e.to_string()))
}

/// True if path is an existing directory.
#[tauri::command]
pub async fn path_is_dir(path: String) -> bool {
    std::path::Path::new(&path).is_dir()
}

#[tauri::command]
pub async fn watch_folder_start(app: AppHandle, path: String) -> Result<(), AppError> {
    crate::folder_watch::start_watch(app, path)
}

#[tauri::command]
pub async fn watch_folder_stop(app: AppHandle) -> Result<(), AppError> {
    crate::folder_watch::stop_watch(&app);
    Ok(())
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, AppError> {
    choose_folder(&app, None).await
}

async fn choose_folder(
    app: &AppHandle,
    initial: Option<PathBuf>,
) -> Result<Option<String>, AppError> {
    let mut dialog = app.dialog().file();
    if let Some(dir) = initial {
        dialog = dialog.set_directory(dir);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |path| {
        let _ = tx.send(path);
    });
    let path = rx.await.ok().flatten();
    if let Some(path) = path {
        let path_buf = path
            .into_path()
            .map_err(|e| AppError::Dialog(format!("invalid path: {}", e)))?;
        Ok(Some(path_buf.to_string_lossy().into_owned()))
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub async fn get_config(app: AppHandle) -> Result<Config, AppError> {
    crate::config::load_config(&app)
}
