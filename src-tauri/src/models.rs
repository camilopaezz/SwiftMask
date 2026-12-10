use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;

use crate::download::{DownloadSlotGuard, DownloadState};
use crate::error::AppError;
use crate::events::{ModelDownloadPayload, MODEL_DOWNLOAD};

fn is_cancelled(err: &AppError) -> bool {
    matches!(err, AppError::Cancelled)
}

// ======================================================================
// Checksum sources:
//   isnet-general-use      : MD5 fc16ebd8b0c10d971d3513d564d01e29 (rembg), SHA-256 computed locally
//   rmbg-1.4               : SHA-256 from HuggingFace
//   birefnet-general-lite  : studioludens/birefnet-lite-512 onnx/model.onnx (fp32, 512²)
//   rmbg-2.0               : SHA-256 from rembg source (bria_rmbg.py)
// ======================================================================

pub const U2NETP_SHA256: &str = "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8";

pub const ISNET_GENERAL_USE_SHA256: &str =
    "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a";

pub const RMBG_1_4_SHA256: &str =
    "8cafcf770b06757c4eaced21b1a88e57fd2b66de01b8045f35f01535ba742e0f";

/// High mode: 512×512 ONNX re-export of ZhengPeng7/BiRefNet_lite (lower peak VRAM than 1024).
/// Pinned HF commit (not `main`) so the download URL stays reproducible.
pub const BIREFNET_LITE_512_HF_COMMIT: &str = "4a3c40c36c94093cc1e724d9ea428b8fa4b57dc7";
/// https://huggingface.co/studioludens/birefnet-lite-512/resolve/{commit}/onnx/model.onnx
pub const BIREFNET_GENERAL_LITE_SHA256: &str =
    "1cb0fb360dadd15af77c639085d77a9df67db0c64315560c3de005f676345ac2";

pub const RMBG_2_0_SHA256: &str =
    "5b486f08200f513f460da46dd701db5fbb47d79b4be4b708a19444bcd4e79958";

// Compact (fp16) variants. Same networks and pre/postprocessing, half-precision
// weights: about half the download and half the GPU memory. Checked on a 4 GB
// GTX 1650 against the fp32 masks (High IoU 0.9999, Balanced+ identical).
//   birefnet-lite-512 fp16 : same repo/commit as High fp32, onnx/model_fp16.onnx
//   rmbg-1.4 fp16          : briaai/RMBG-1.4 onnx/model_fp16.onnx (official)

pub const BIREFNET_GENERAL_LITE_FP16_SHA256: &str =
    "eff9216bb2f9d3f023d9c2b7196845a7485739ab1f231593633e4d2344ffc516";

/// Pinned so the fp16 file cannot change under a fixed SHA-256.
pub const RMBG_1_4_HF_COMMIT: &str = "da1d078376e6691105a5530a374a010627fc60b5";
pub const RMBG_1_4_FP16_SHA256: &str =
    "9fdfdb41866d872e0acf4a010c35c1a8547bf0eebe0d1544406bbf1c824cb59d";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PostprocessKind {
    #[default]
    MinMax,
    SigmoidMinMax,
}

/// Weight precision of a model file.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Precision {
    #[default]
    Fp32,
    /// Half-precision weights ("Compact" in the UI).
    Fp16,
}

impl Precision {
    pub fn as_str(self) -> &'static str {
        match self {
            Precision::Fp32 => "fp32",
            Precision::Fp16 => "fp16",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelEntry {
    pub id: String,
    pub name: String,
    pub file: String,
    pub size_bytes: u64,
    pub input_size: u32,
    pub mean: Vec<f32>,
    pub std: Vec<f32>,
    pub license: String,
    pub source: String,
    pub download_url: String,
    pub sha256: String,
    pub bundled: bool,
    #[serde(default)]
    pub precision: Precision,
    #[serde(skip, default)]
    pub postprocess: PostprocessKind,
}

/// Runtime model listing for IPC. Flattens `ModelEntry` so FE JSON stays flat:
/// `{ id, name, ..., downloaded }` (no nested `entry` object).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelMeta {
    #[serde(flatten)]
    pub entry: ModelEntry,
    pub downloaded: bool,
    /// Whether this mode has a Compact (fp16) variant.
    pub has_compact: bool,
}

impl ModelMeta {
    pub fn from_entry(entry: &ModelEntry, downloaded: bool) -> Self {
        Self {
            entry: entry.clone(),
            downloaded,
            has_compact: compact_variant(&entry.id).is_some(),
        }
    }
}

fn registry() -> &'static [ModelEntry] {
    static REGISTRY: LazyLock<Vec<ModelEntry>> = LazyLock::new(|| {
        vec![
            ModelEntry {
                id: "u2netp".into(),
                name: "Turbo".into(),
                file: "u2netp.onnx".into(),
                size_bytes: 4_574_861,
                input_size: 320,
                mean: vec![0.485, 0.456, 0.406],
                std: vec![0.229, 0.224, 0.225],
                license: "Apache-2.0".into(),
                source: "xuebinqin/U-2-Net via rembg".into(),
                download_url: "".into(),
                sha256: U2NETP_SHA256.into(),
                bundled: true,
                precision: Precision::Fp32,
                postprocess: PostprocessKind::MinMax,
            },
            ModelEntry {
                id: "isnet-general-use".into(),
                name: "Balanced".into(),
                file: "isnet-general-use.onnx".into(),
                size_bytes: 178_000_000,
                input_size: 1024,
                mean: vec![0.5, 0.5, 0.5],
                std: vec![1.0, 1.0, 1.0],
                license: "Apache-2.0".into(),
                source: "xuebinqin/DIS via rembg".into(),
                download_url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx".into(),
                sha256: ISNET_GENERAL_USE_SHA256.into(),
                bundled: false,
                precision: Precision::Fp32,
                postprocess: PostprocessKind::MinMax,
            },
            ModelEntry {
                id: "rmbg-1.4".into(),
                name: "Balanced+".into(),
                file: "rmbg-1.4.onnx".into(),
                size_bytes: 176_000_000,
                input_size: 1024,
                mean: vec![0.5, 0.5, 0.5],
                std: vec![1.0, 1.0, 1.0],
                license: "CC BY-NC 4.0".into(),
                source: "briaai/RMBG-1.4".into(),
                download_url: "https://huggingface.co/briaai/RMBG-1.4/resolve/main/onnx/model.onnx".into(),
                sha256: RMBG_1_4_SHA256.into(),
                bundled: false,
                precision: Precision::Fp32,
                postprocess: PostprocessKind::MinMax,
            },
            ModelEntry {
                id: "birefnet-general-lite".into(),
                name: "High".into(),
                // Distinct cache name so prior rembg 1024 BiRefNet files are not reused.
                file: "birefnet-lite-512.onnx".into(),
                size_bytes: 191_877_254,
                input_size: 512,
                mean: vec![0.485, 0.456, 0.406],
                std: vec![0.229, 0.224, 0.225],
                license: "MIT".into(),
                source: "studioludens/birefnet-lite-512 (ZhengPeng7/BiRefNet_lite)".into(),
                download_url: format!(
                    "https://huggingface.co/studioludens/birefnet-lite-512/resolve/{}/onnx/model.onnx",
                    BIREFNET_LITE_512_HF_COMMIT
                ),
                sha256: BIREFNET_GENERAL_LITE_SHA256.into(),
                bundled: false,
                precision: Precision::Fp32,
                postprocess: PostprocessKind::SigmoidMinMax,
            },
            ModelEntry {
                id: "rmbg-2.0".into(),
                name: "Max Quality".into(),
                file: "rmbg-2.0.onnx".into(),
                size_bytes: 1_024_331_469,
                input_size: 1024,
                mean: vec![0.485, 0.456, 0.406],
                std: vec![0.229, 0.224, 0.225],
                license: "CC BY-NC 4.0".into(),
                source: "briaai/RMBG-2.0 via rembg".into(),
                // Public mirror; official HuggingFace release is gated.
                download_url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/bria-rmbg-2.0.onnx".into(),
                sha256: RMBG_2_0_SHA256.into(),
                bundled: false,
                precision: Precision::Fp32,
                postprocess: PostprocessKind::MinMax,
            },
        ]
    });
    REGISTRY.as_slice()
}

/// Static model registry (no download state). Used by inference and codegen.
/// Lists the full-precision entry of each mode; see [`compact_variant`].
pub fn static_registry() -> &'static [ModelEntry] {
    registry()
}

/// The Compact (fp16) file for a mode, as a full entry: same id, input size,
/// normalization and postprocess as the fp32 entry, different file/URL/SHA/size.
/// Keeping the id means output names, mode selection and job ids do not change.
pub fn compact_variant(model_id: &str) -> Option<&'static ModelEntry> {
    static COMPACT: LazyLock<Vec<ModelEntry>> = LazyLock::new(|| {
        let derive = |id: &str, file: &str, size_bytes: u64, url: String, sha: &str| {
            let base = registry()
                .iter()
                .find(|m| m.id == id)
                .expect("compact variant of a registered model");
            ModelEntry {
                file: file.into(),
                size_bytes,
                download_url: url,
                sha256: sha.into(),
                precision: Precision::Fp16,
                ..base.clone()
            }
        };
        vec![
            derive(
                "rmbg-1.4",
                "rmbg-1.4-fp16.onnx",
                88_217_533,
                format!(
                    "https://huggingface.co/briaai/RMBG-1.4/resolve/{RMBG_1_4_HF_COMMIT}/onnx/model_fp16.onnx"
                ),
                RMBG_1_4_FP16_SHA256,
            ),
            derive(
                "birefnet-general-lite",
                "birefnet-lite-512-fp16.onnx",
                98_484_532,
                format!(
                    "https://huggingface.co/studioludens/birefnet-lite-512/resolve/{BIREFNET_LITE_512_HF_COMMIT}/onnx/model_fp16.onnx"
                ),
                BIREFNET_GENERAL_LITE_FP16_SHA256,
            ),
        ]
    });
    COMPACT.iter().find(|m| m.id == model_id)
}

/// `model_precision` setting values.
pub const PRECISION_AUTO: &str = "auto";
pub const PRECISION_FULL: &str = "full";
pub const PRECISION_COMPACT: &str = "compact";

/// GPUs at or under this much VRAM get Compact models in Auto. Covers 4 GB
/// cards (which report a little over or under 4 GiB) but not 6 GB ones. On a
/// 4 GB card the desktop and other apps often hold 1-2 GB, which is what made
/// High (fp32 needs ~1.5 GiB of arena) run out of memory; fp16 needs ~0.75 GiB.
pub const AUTO_COMPACT_MAX_VRAM: u64 = 4608 * 1024 * 1024;

/// Resolve the `model_precision` setting. Auto picks Compact only on a GPU
/// provider with a small, known amount of VRAM: on CPU fp16 weights are not
/// faster, and on bigger GPUs fp32 fits and is usually as fast or faster.
/// Unknown setting values behave like Auto.
pub fn effective_precision(setting: &str, ep: &str, vram: Option<u64>) -> Precision {
    match setting {
        PRECISION_FULL => Precision::Fp32,
        PRECISION_COMPACT => Precision::Fp16,
        _ => {
            let gpu = !ep.eq_ignore_ascii_case(crate::inference::EP_CPU);
            match vram {
                Some(bytes) if gpu && bytes <= AUTO_COMPACT_MAX_VRAM => Precision::Fp16,
                _ => Precision::Fp32,
            }
        }
    }
}

/// The file a job or download should use for `model_id` at `precision`.
/// Modes without a Compact variant always use their fp32 entry.
pub fn active_variant(
    model_id: &str,
    precision: Precision,
) -> Result<&'static ModelEntry, AppError> {
    let full = find_model(model_id)?;
    Ok(match precision {
        Precision::Fp16 => compact_variant(model_id).unwrap_or(full),
        Precision::Fp32 => full,
    })
}

pub fn find_model(model_id: &str) -> Result<&'static ModelEntry, AppError> {
    static_registry()
        .iter()
        .find(|m| m.id == model_id)
        .ok_or_else(|| crate::error::model_unknown(model_id))
}

pub fn model_cache_dir(app: &AppHandle) -> Result<PathBuf, AppError> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Model(e.to_string()))?;
    Ok(app_data.join("models"))
}

pub fn model_cache_path(app: &AppHandle, model: &ModelEntry) -> Result<PathBuf, AppError> {
    Ok(model_cache_dir(app)?.join(&model.file))
}

/// True when `path` is a non-empty regular file.
/// Empty leftovers from failed/killed Windows downloads are not treated as ready.
pub fn is_nonempty_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
}

/// Whether a model can be used for inference (bundled, or non-empty on-disk cache).
pub fn model_is_cached(app: &AppHandle, model: &ModelEntry) -> Result<bool, AppError> {
    if model.bundled {
        return Ok(true);
    }
    Ok(is_nonempty_file(&model_cache_path(app, model)?))
}

/// Filenames from earlier High-mode releases that are no longer in the registry.
/// Best-effort delete so upgrades do not leave ~224 MB of dead rembg BiRefNet weights.
const LEGACY_ORPHAN_MODEL_FILES: &[&str] = &[
    "birefnet-general-lite.onnx",
    "birefnet-general-lite.onnx.partial",
];

/// Remove known-orphaned cache files. Errors are ignored (missing is the common case).
pub fn purge_legacy_orphan_model_files(cache_dir: &Path) {
    for name in LEGACY_ORPHAN_MODEL_FILES {
        let path = cache_dir.join(name);
        if path.is_file() {
            match std::fs::remove_file(&path) {
                Ok(()) => log::info!("removed legacy model cache {}", path.display()),
                Err(e) => log::warn!(
                    "could not remove legacy model cache {}: {e}",
                    path.display()
                ),
            }
        }
    }
}

/// The catalog at `precision`: each mode reports the file it would use
/// (size, SHA, precision) and whether that file is on disk.
pub fn list_models(app: &AppHandle, precision: Precision) -> Result<Vec<ModelMeta>, AppError> {
    let cache_dir = model_cache_dir(app)?;
    purge_legacy_orphan_model_files(&cache_dir);
    static_registry()
        .iter()
        .map(|m| {
            let m = active_variant(&m.id, precision)?;
            // Empty files (failed/killed Windows downloads) must not count as ready.
            let downloaded = m.bundled || is_nonempty_file(&cache_dir.join(&m.file));
            Ok(ModelMeta::from_entry(m, downloaded))
        })
        .collect()
}

fn partial_path_for(file_path: &Path) -> PathBuf {
    let name = file_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "model.bin".into());
    file_path.with_file_name(format!("{name}.partial"))
}

/// Emit progress only when the stage changes, pct crosses a whole percent,
/// progress resets (retry), or download completes. Avoids flooding the webview
/// IPC (especially WebView2 on Windows) with tens of thousands of events.
fn should_emit_progress(last_stage: &str, last_pct: f32, stage: &str, pct: f32) -> bool {
    if stage != last_stage {
        return true;
    }
    // New attempt restarts at a lower pct — must not stay frozen at the old value.
    if pct < last_pct {
        return true;
    }
    if pct >= 100.0 && last_pct < 100.0 {
        return true;
    }
    pct.floor() > last_pct.floor()
}

/// Move a verified partial into the final cache path.
/// Retries briefly: on Windows, AV/indexer can hold the destination after a prior write.
async fn finalize_model_file(partial_path: &Path, file_path: &Path) -> Result<(), AppError> {
    const ATTEMPTS: u32 = 5;
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..ATTEMPTS {
        if file_path.exists() {
            if let Err(e) = std::fs::remove_file(file_path) {
                last_err = Some(e);
                tokio::time::sleep(Duration::from_millis(50 * u64::from(attempt + 1))).await;
                continue;
            }
        }
        match std::fs::rename(partial_path, file_path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                tokio::time::sleep(Duration::from_millis(50 * u64::from(attempt + 1))).await;
            }
        }
    }
    Err(AppError::Model(format!(
        "finalize download failed: {}",
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown".into())
    )))
}

pub async fn download_model(
    app: &AppHandle,
    state: &Arc<DownloadState>,
    model_id: &str,
    precision: Precision,
) -> Result<(), AppError> {
    let model = active_variant(model_id, precision)?;
    // Bundled models are already in-binary — do not take the single-flight slot.
    if model.bundled {
        return Ok(());
    }

    state.try_acquire()?;
    let _slot = DownloadSlotGuard(state.clone());

    let cache_dir = model_cache_dir(app)?;
    let file_path = cache_dir.join(&model.file);
    std::fs::create_dir_all(&cache_dir)?;
    // Best-effort: reclaim disk from prior High-mode filename after model swap.
    purge_legacy_orphan_model_files(&cache_dir);

    let mut last_stage = String::new();
    let mut last_pct = -1.0f32;
    let mut on_progress = |stage: &str, pct: f32| {
        let pct = pct.clamp(0.0, 100.0);
        if !should_emit_progress(&last_stage, last_pct, stage, pct) {
            return;
        }
        last_stage = stage.to_string();
        last_pct = pct;
        let _ = app.emit(
            MODEL_DOWNLOAD,
            ModelDownloadPayload {
                model_id: model_id.to_string(),
                pct,
                stage: stage.into(),
            },
        );
    };

    // Intact cache hit: verify, then skip re-download. Corrupt/partial finals
    // are removed so we never treat an empty Windows write as ready.
    if file_path.exists() {
        state.check_cancel()?;
        match verify_model_file(model, &file_path, &mut on_progress, Some(state)).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                if is_cancelled(&e) {
                    return Err(e);
                }
                log::warn!(
                    "cached model {} failed verification, re-downloading: {}",
                    model.id,
                    e
                );
                let _ = std::fs::remove_file(&file_path);
            }
        }
    }

    download_to_file(model, &file_path, on_progress, Some(state)).await
}

async fn download_to_file<F>(
    model: &ModelEntry,
    file_path: &Path,
    mut on_progress: F,
    cancel: Option<&DownloadState>,
) -> Result<(), AppError>
where
    F: FnMut(&str, f32) + Send,
{
    let client = reqwest::Client::builder()
        .use_rustls_tls()
        .user_agent(concat!("SwiftMask/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(60 * 30))
        .build()
        .map_err(|e| AppError::Model(e.to_string()))?;

    let partial_path = partial_path_for(file_path);
    let mut last_err: Option<AppError> = None;
    for attempt in 0..3 {
        if let Some(ds) = cancel {
            ds.check_cancel()?;
        }

        // Reuse a verified partial left by a prior finalize failure (Windows AV
        // lock) instead of discarding SHA-passed bytes and re-downloading.
        if is_nonempty_file(&partial_path) {
            match verify_model_file(model, &partial_path, &mut on_progress, cancel).await {
                Ok(()) => {
                    if let Some(ds) = cancel {
                        ds.check_cancel()?;
                    }
                    match finalize_model_file(&partial_path, file_path).await {
                        Ok(()) => return Ok(()),
                        Err(e) => {
                            log::warn!(
                                "download attempt {} for {} finalize failed: {}",
                                attempt + 1,
                                model.id,
                                e
                            );
                            last_err = Some(e);
                            if attempt < 2 {
                                if let Some(ds) = cancel {
                                    ds.check_cancel()?;
                                }
                                tokio::time::sleep(Duration::from_secs(2u64.pow(attempt))).await;
                                continue;
                            }
                            let _ = std::fs::remove_file(&partial_path);
                            break;
                        }
                    }
                }
                Err(e) => {
                    if is_cancelled(&e) {
                        return Err(e);
                    }
                    let _ = std::fs::remove_file(&partial_path);
                }
            }
        }

        match try_download(&client, model, &partial_path, &mut on_progress, cancel).await {
            Ok(()) => match verify_model_file(model, &partial_path, &mut on_progress, cancel).await
            {
                Ok(()) => {
                    if let Some(ds) = cancel {
                        ds.check_cancel()?;
                    }
                    match finalize_model_file(&partial_path, file_path).await {
                        Ok(()) => return Ok(()),
                        Err(e) => {
                            // Keep partial so the next attempt can finalize without
                            // re-fetching (handled at loop top).
                            log::warn!(
                                "download attempt {} for {} finalize failed: {}",
                                attempt + 1,
                                model.id,
                                e
                            );
                            last_err = Some(e);
                        }
                    }
                }
                Err(e) => {
                    if is_cancelled(&e) {
                        return Err(e);
                    }
                    let _ = std::fs::remove_file(&partial_path);
                    log::warn!(
                        "download attempt {} for {} failed verification: {}",
                        attempt + 1,
                        model.id,
                        e
                    );
                    last_err = Some(e);
                }
            },
            Err(e) => {
                if is_cancelled(&e) {
                    return Err(e);
                }
                let _ = std::fs::remove_file(&partial_path);
                log::warn!(
                    "download attempt {} for {} failed: {}",
                    attempt + 1,
                    model.id,
                    e
                );
                last_err = Some(e);
            }
        }
        if attempt < 2 {
            if let Some(ds) = cancel {
                ds.check_cancel()?;
            }
            tokio::time::sleep(Duration::from_secs(2u64.pow(attempt))).await;
        }
    }
    Err(last_err.unwrap_or_else(|| AppError::Model(format!("download failed for {}", model.id))))
}

async fn verify_model_file<F>(
    model: &ModelEntry,
    file_path: &PathBuf,
    on_progress: &mut F,
    cancel: Option<&DownloadState>,
) -> Result<(), AppError>
where
    F: FnMut(&str, f32) + Send,
{
    if let Some(ds) = cancel {
        ds.check_cancel()?;
    }

    // Reject empty/truncated files early (common after a killed Windows download).
    let meta =
        std::fs::metadata(file_path).map_err(|e| AppError::Model(format!("stat failed: {}", e)))?;
    if meta.len() == 0 {
        return Err(AppError::Model(format!(
            "downloaded file is empty for {}",
            model.id
        )));
    }

    // Stage switch only — keep pct at 100 so the bar does not flash empty
    // while hashing (can take a second on large models / Windows AV).
    on_progress("verify", 100.0);
    let path = file_path.clone();
    let computed = tokio::task::spawn_blocking(move || sha256_file(&path))
        .await
        .map_err(|e| AppError::Model(format!("verify task failed: {}", e)))??;
    if computed.eq_ignore_ascii_case(&model.sha256) {
        on_progress("verify", 100.0);
        return Ok(());
    }
    Err(crate::error::model_corrupt(format!(
        "SHA-256 mismatch for {}",
        model.id
    )))
}

async fn try_download<F>(
    client: &reqwest::Client,
    model: &ModelEntry,
    file_path: &PathBuf,
    on_progress: &mut F,
    cancel: Option<&DownloadState>,
) -> Result<(), AppError>
where
    F: FnMut(&str, f32) + Send,
{
    if let Some(ds) = cancel {
        ds.check_cancel()?;
    }

    let response = client
        .get(&model.download_url)
        .send()
        .await
        .map_err(|e| crate::error::network_error(format!("request failed: {e}")))?;

    if !response.status().is_success() {
        return Err(crate::error::network_error(format!(
            "download returned status {}",
            response.status()
        )));
    }

    // Prefer HTTP Content-Length; fall back to registry size so progress is not
    // stuck at 0% when CDNs omit length (chunked / some Windows TLS paths).
    let total = response
        .content_length()
        .filter(|&n| n > 0)
        .unwrap_or(model.size_bytes)
        .max(1);
    let mut file = tokio::fs::File::create(file_path)
        .await
        .map_err(|e| crate::error::model_io_error("create file", e))?;
    let mut stream = response.bytes_stream();
    let mut downloaded: u64 = 0;

    // Initial tick so the UI leaves the empty 0% state as soon as streaming starts.
    on_progress("download", 0.0);

    while let Some(chunk) = stream.next().await {
        if let Some(ds) = cancel {
            ds.check_cancel()?;
        }
        let chunk = chunk.map_err(|e| crate::error::network_error(format!("stream error: {e}")))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| crate::error::model_io_error("write", e))?;
        downloaded += chunk.len() as u64;
        // Cap at 99% until the stream ends so verify is a distinct stage.
        let pct = ((downloaded as f32 / total as f32) * 100.0).min(99.0);
        on_progress("download", pct);
    }

    if downloaded == 0 {
        return Err(AppError::Model(format!(
            "download returned empty body for {}",
            model.id
        )));
    }

    file.flush()
        .await
        .map_err(|e| crate::error::model_io_error("flush", e))?;
    // Ensure data is durable and the handle is fully closed before verify/rename
    // (Windows can otherwise race antivirus or share-mode opens).
    file.sync_all()
        .await
        .map_err(|e| crate::error::model_io_error("sync", e))?;
    drop(file);

    on_progress("download", 100.0);
    Ok(())
}

pub fn sha256_file(path: &PathBuf) -> Result<String, AppError> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = std::io::Read::read(&mut file, &mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compute_sha256(data: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(data);
        hex::encode(hasher.finalize())
    }

    /// Tiny HTTP fixture for download tests.
    ///
    /// Reads the full request headers before writing a response (required for
    /// reliable behavior with hyper/reqwest on Windows) and serves multiple
    /// connections so production download retries still hit a live peer.
    async fn spawn_local_server(body: Vec<u8>) -> (tokio::task::AbortHandle, u16) {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            // Match download_to_file's retry budget (3 attempts).
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                if read_http_headers(&mut stream).await.is_err() {
                    continue;
                }
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                if stream.write_all(response.as_bytes()).await.is_err() {
                    continue;
                }
                if stream.write_all(&body).await.is_err() {
                    continue;
                }
                let _ = stream.flush().await;
                let _ = stream.shutdown().await;
            }
        });
        (handle.abort_handle(), port)
    }

    async fn read_http_headers(stream: &mut tokio::net::TcpStream) -> std::io::Result<()> {
        use tokio::io::AsyncReadExt;

        let mut buf = [0u8; 512];
        let mut request = Vec::new();
        loop {
            let n = stream.read(&mut buf).await?;
            if n == 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "client closed before headers finished",
                ));
            }
            request.extend_from_slice(&buf[..n]);
            if request.windows(4).any(|w| w == b"\r\n\r\n") {
                return Ok(());
            }
            // Guard against a non-HTTP client filling memory.
            if request.len() > 64 * 1024 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "request headers too large",
                ));
            }
        }
    }

    #[test]
    fn registry_has_five_models() {
        assert_eq!(registry().len(), 5);
        assert!(registry().iter().any(|m| m.id == "u2netp"));
        assert!(registry().iter().any(|m| m.id == "birefnet-general-lite"));
        let ids: Vec<&str> = registry().iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "u2netp",
                "isnet-general-use",
                "rmbg-1.4",
                "birefnet-general-lite",
                "rmbg-2.0",
            ]
        );
    }

    #[test]
    fn model_meta_serializes_flat_for_ipc() {
        let entry = find_model("u2netp").unwrap();
        let meta = ModelMeta::from_entry(entry, true);
        let value = serde_json::to_value(&meta).unwrap();
        let obj = value.as_object().unwrap();
        // FE expects top-level fields, not a nested "entry" object.
        assert!(!obj.contains_key("entry"));
        assert_eq!(obj.get("id").and_then(|v| v.as_str()), Some("u2netp"));
        assert_eq!(obj.get("name").and_then(|v| v.as_str()), Some("Turbo"));
        assert_eq!(obj.get("downloaded").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(obj.get("bundled").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(
            obj.get("file").and_then(|v| v.as_str()),
            Some("u2netp.onnx")
        );
    }

    #[test]
    fn u2netp_metadata() {
        let m = find_model("u2netp").unwrap();
        assert_eq!(m.input_size, 320);
        assert_eq!(m.mean, vec![0.485, 0.456, 0.406]);
        assert_eq!(m.std, vec![0.229, 0.224, 0.225]);
        assert!(m.bundled);
        assert_eq!(m.sha256.len(), 64);
    }

    #[test]
    fn isnet_metadata() {
        let m = find_model("isnet-general-use").unwrap();
        assert_eq!(m.input_size, 1024);
        assert_eq!(m.mean, vec![0.5, 0.5, 0.5]);
        assert_eq!(m.std, vec![1.0, 1.0, 1.0]);
        assert_eq!(m.sha256.len(), 64);
        assert!(!m.bundled);
    }

    #[test]
    fn rmbg_1_4_metadata() {
        let m = find_model("rmbg-1.4").unwrap();
        assert_eq!(m.input_size, 1024);
        assert_eq!(m.mean, vec![0.5, 0.5, 0.5]);
        assert_eq!(m.std, vec![1.0, 1.0, 1.0]);
        assert_eq!(m.sha256.len(), 64);
    }

    #[test]
    fn birefnet_general_lite_metadata() {
        let m = find_model("birefnet-general-lite").unwrap();
        assert_eq!(m.name, "High");
        assert_eq!(m.file, "birefnet-lite-512.onnx");
        assert_eq!(m.input_size, 512);
        assert_eq!(m.mean, vec![0.485, 0.456, 0.406]);
        assert_eq!(m.std, vec![0.229, 0.224, 0.225]);
        assert_eq!(m.license, "MIT");
        assert_eq!(m.size_bytes, 191_877_254);
        assert!(!m.bundled);
        assert_eq!(m.sha256.len(), 64);
        assert_eq!(m.sha256, BIREFNET_GENERAL_LITE_SHA256);
        assert!(
            m.download_url.contains(BIREFNET_LITE_512_HF_COMMIT),
            "High download URL must pin HF commit, got {}",
            m.download_url
        );
        assert!(!m.download_url.contains("/resolve/main/"));
    }

    #[test]
    fn purge_legacy_orphan_model_files_removes_old_high_cache() {
        let temp = tempfile::tempdir().unwrap();
        let orphan = temp.path().join("birefnet-general-lite.onnx");
        let partial = temp.path().join("birefnet-general-lite.onnx.partial");
        let keep = temp.path().join("birefnet-lite-512.onnx");
        std::fs::write(&orphan, b"old").unwrap();
        std::fs::write(&partial, b"part").unwrap();
        std::fs::write(&keep, b"new").unwrap();

        purge_legacy_orphan_model_files(temp.path());

        assert!(!orphan.exists());
        assert!(!partial.exists());
        assert!(keep.exists());
        // Idempotent when already gone.
        purge_legacy_orphan_model_files(temp.path());
        assert!(keep.exists());
    }

    #[test]
    fn compact_variants_keep_mode_and_processing() {
        for id in ["rmbg-1.4", "birefnet-general-lite"] {
            let full = find_model(id).unwrap();
            let compact = compact_variant(id).unwrap();
            assert_eq!(compact.id, full.id);
            assert_eq!(compact.name, full.name);
            assert_eq!(compact.input_size, full.input_size);
            assert_eq!(compact.mean, full.mean);
            assert_eq!(compact.std, full.std);
            assert_eq!(compact.license, full.license);
            assert_eq!(compact.postprocess, full.postprocess);
            assert_eq!(full.precision, Precision::Fp32);
            assert_eq!(compact.precision, Precision::Fp16);
            // Own cache file, so switching precision never overwrites the other.
            assert_ne!(compact.file, full.file);
            assert_eq!(compact.sha256.len(), 64);
            assert_ne!(compact.sha256, full.sha256);
            assert!(compact.size_bytes * 2 < full.size_bytes + full.size_bytes / 10);
            assert!(
                !compact.download_url.contains("/resolve/main/"),
                "compact URL must pin a commit, got {}",
                compact.download_url
            );
        }
        // Balanced and Max have no vetted fp16 build; Turbo is bundled.
        for id in ["u2netp", "isnet-general-use", "rmbg-2.0"] {
            assert!(compact_variant(id).is_none(), "{id}");
        }
    }

    #[test]
    fn active_variant_falls_back_to_full_without_compact() {
        let high = active_variant("birefnet-general-lite", Precision::Fp16).unwrap();
        assert_eq!(high.file, "birefnet-lite-512-fp16.onnx");
        let high = active_variant("birefnet-general-lite", Precision::Fp32).unwrap();
        assert_eq!(high.file, "birefnet-lite-512.onnx");
        let max = active_variant("rmbg-2.0", Precision::Fp16).unwrap();
        assert_eq!(max.file, "rmbg-2.0.onnx");
        assert_eq!(max.precision, Precision::Fp32);
        assert!(active_variant("nope", Precision::Fp16).is_err());
    }

    #[test]
    fn effective_precision_auto_uses_compact_on_small_gpus_only() {
        const GIB: u64 = 1024 * 1024 * 1024;
        let auto = PRECISION_AUTO;
        assert_eq!(
            effective_precision(auto, "cuda", Some(4 * GIB)),
            Precision::Fp16
        );
        // DXCore can report a 4 GB card slightly above 4 GiB.
        assert_eq!(
            effective_precision(auto, "DirectML", Some(4 * GIB + 200 * 1024 * 1024)),
            Precision::Fp16
        );
        assert_eq!(
            effective_precision(auto, "cuda", Some(2 * GIB)),
            Precision::Fp16
        );
        assert_eq!(
            effective_precision(auto, "cuda", Some(6 * GIB)),
            Precision::Fp32
        );
        assert_eq!(effective_precision(auto, "cuda", None), Precision::Fp32);
        assert_eq!(
            effective_precision(auto, "cpu", Some(2 * GIB)),
            Precision::Fp32
        );
        assert_eq!(
            effective_precision("bogus", "cuda", Some(2 * GIB)),
            Precision::Fp16
        );
    }

    #[test]
    fn effective_precision_manual_choice_wins() {
        const GIB: u64 = 1024 * 1024 * 1024;
        assert_eq!(
            effective_precision(PRECISION_FULL, "cuda", Some(2 * GIB)),
            Precision::Fp32
        );
        assert_eq!(
            effective_precision(PRECISION_COMPACT, "cpu", None),
            Precision::Fp16
        );
    }

    #[test]
    fn model_meta_reports_precision_and_compact_availability() {
        let meta = ModelMeta::from_entry(compact_variant("rmbg-1.4").unwrap(), false);
        let value = serde_json::to_value(&meta).unwrap();
        assert_eq!(value["precision"], "fp16");
        assert_eq!(value["has_compact"], true);
        let meta = ModelMeta::from_entry(find_model("isnet-general-use").unwrap(), true);
        let value = serde_json::to_value(&meta).unwrap();
        assert_eq!(value["precision"], "fp32");
        assert_eq!(value["has_compact"], false);
    }

    #[test]
    fn rmbg_2_0_metadata() {
        let m = find_model("rmbg-2.0").unwrap();
        assert_eq!(m.input_size, 1024);
        assert_eq!(m.mean, vec![0.485, 0.456, 0.406]);
        assert_eq!(m.sha256.len(), 64);
    }

    #[test]
    fn sha256_file_matches_expected() {
        let data = b"hello swiftmask";
        let expected = compute_sha256(data);
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("dummy.bin");
        std::fs::write(&path, data).unwrap();
        assert_eq!(sha256_file(&path).unwrap(), expected);
    }

    #[test]
    fn should_emit_progress_on_stage_change_and_percent_steps() {
        assert!(should_emit_progress("download", -1.0, "download", 0.0));
        assert!(!should_emit_progress("download", 0.0, "download", 0.4));
        assert!(should_emit_progress("download", 0.0, "download", 1.0));
        assert!(should_emit_progress("download", 99.0, "download", 100.0));
        assert!(should_emit_progress("download", 100.0, "verify", 0.0));
        // Retry restarts progress — must emit so the bar does not freeze mid-retry.
        assert!(should_emit_progress("download", 80.0, "download", 0.0));
        assert!(should_emit_progress("download", 80.0, "download", 40.0));
    }

    #[test]
    fn is_nonempty_file_rejects_empty_and_missing() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("missing.bin");
        assert!(!is_nonempty_file(&missing));
        let empty = temp.path().join("empty.bin");
        std::fs::write(&empty, b"").unwrap();
        assert!(!is_nonempty_file(&empty));
        let ok = temp.path().join("ok.bin");
        std::fs::write(&ok, b"x").unwrap();
        assert!(is_nonempty_file(&ok));
    }

    #[test]
    fn partial_path_appends_suffix() {
        let path = PathBuf::from("/tmp/rmbg-1.4.onnx");
        assert_eq!(
            partial_path_for(&path),
            PathBuf::from("/tmp/rmbg-1.4.onnx.partial")
        );
    }

    #[tokio::test]
    async fn download_to_file_fetches_and_verifies_sha256() {
        let data = b"hello swiftmask";
        let expected_hash = compute_sha256(data);
        let (handle, port) = spawn_local_server(data.to_vec()).await;
        let model = ModelEntry {
            id: "test".into(),
            name: "Test".into(),
            file: "test.bin".into(),
            size_bytes: data.len() as u64,
            input_size: 0,
            mean: vec![],
            std: vec![],
            license: "".into(),
            source: "".into(),
            download_url: format!("http://127.0.0.1:{}/test.bin", port),
            sha256: expected_hash.clone(),
            bundled: false,
            precision: Precision::Fp32,
            postprocess: PostprocessKind::MinMax,
        };
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.bin");
        let mut progress_values = vec![];
        let mut stages = vec![];
        download_to_file(
            &model,
            &path,
            |stage, pct| {
                stages.push(stage.to_string());
                progress_values.push(pct);
            },
            None,
        )
        .await
        .unwrap();
        assert!(path.exists());
        assert!(!partial_path_for(&path).exists());
        assert_eq!(sha256_file(&path).unwrap(), expected_hash);
        assert!(progress_values.iter().any(|&p| p > 0.0));
        assert!(stages.iter().any(|s| s == "download"));
        assert!(stages.iter().any(|s| s == "verify"));
        handle.abort();
    }

    #[tokio::test]
    async fn download_to_file_uses_size_bytes_when_content_length_missing() {
        // Server omits Content-Length (chunked-style); progress must still advance
        // via model.size_bytes so the UI does not stay at an empty 0% bar.
        use tokio::io::AsyncWriteExt;

        let data = b"hello swiftmask without content-length";
        let expected_hash = compute_sha256(data);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                if read_http_headers(&mut stream).await.is_err() {
                    continue;
                }
                let response =
                    "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n"
                        .to_string();
                if stream.write_all(response.as_bytes()).await.is_err() {
                    continue;
                }
                if stream.write_all(data).await.is_err() {
                    continue;
                }
                let _ = stream.flush().await;
                let _ = stream.shutdown().await;
            }
        });
        let model = ModelEntry {
            id: "test".into(),
            name: "Test".into(),
            file: "test.bin".into(),
            size_bytes: data.len() as u64,
            input_size: 0,
            mean: vec![],
            std: vec![],
            license: "".into(),
            source: "".into(),
            download_url: format!("http://127.0.0.1:{}/test.bin", port),
            sha256: expected_hash.clone(),
            bundled: false,
            precision: Precision::Fp32,
            postprocess: PostprocessKind::MinMax,
        };
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.bin");
        let mut progress_values = vec![];
        let mut stages = vec![];
        download_to_file(
            &model,
            &path,
            |stage, pct| {
                stages.push(stage.to_string());
                progress_values.push(pct);
            },
            None,
        )
        .await
        .unwrap();
        assert!(path.exists());
        assert_eq!(sha256_file(&path).unwrap(), expected_hash);
        assert!(
            progress_values.iter().any(|&p| p > 0.0 && p < 100.0),
            "expected mid-download progress using size_bytes fallback, got {progress_values:?}"
        );
        assert!(stages.iter().any(|s| s == "verify"));
        handle.abort();
    }

    #[tokio::test]
    async fn download_to_file_fails_on_sha_mismatch() {
        let data = b"hello swiftmask";
        let (handle, port) = spawn_local_server(data.to_vec()).await;
        let model = ModelEntry {
            id: "test".into(),
            name: "Test".into(),
            file: "test.bin".into(),
            size_bytes: data.len() as u64,
            input_size: 0,
            mean: vec![],
            std: vec![],
            license: "".into(),
            source: "".into(),
            download_url: format!("http://127.0.0.1:{}/test.bin", port),
            sha256: "0000000000000000000000000000000000000000000000000000000000000001".into(),
            bundled: false,
            precision: Precision::Fp32,
            postprocess: PostprocessKind::MinMax,
        };
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.bin");
        let err = download_to_file(&model, &path, |_, _| {}, None)
            .await
            .expect_err("download should fail on SHA mismatch");
        assert!(
            err.to_string().contains("SHA-256 mismatch"),
            "expected SHA-256 mismatch, got: {err}"
        );
        assert!(!path.exists());
        assert!(!partial_path_for(&path).exists());
        handle.abort();
    }

    /// Serves `body` one byte at a time with a short delay so cancel can land mid-stream.
    async fn spawn_slow_byte_server(body: Vec<u8>) -> (tokio::task::AbortHandle, u16) {
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            if read_http_headers(&mut stream).await.is_err() {
                return;
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                body.len()
            );
            if stream.write_all(response.as_bytes()).await.is_err() {
                return;
            }
            for byte in body {
                if stream.write_all(&[byte]).await.is_err() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        });
        (handle.abort_handle(), port)
    }

    fn test_model_for_url(port: u16, body: &[u8], sha256: String) -> ModelEntry {
        ModelEntry {
            id: "test".into(),
            name: "Test".into(),
            file: "test.bin".into(),
            size_bytes: body.len() as u64,
            input_size: 0,
            mean: vec![],
            std: vec![],
            license: "".into(),
            source: "".into(),
            download_url: format!("http://127.0.0.1:{}/test.bin", port),
            sha256,
            bundled: false,
            precision: Precision::Fp32,
            postprocess: PostprocessKind::MinMax,
        }
    }

    #[tokio::test]
    async fn download_cancel_mid_stream_keeps_partial() {
        let data = b"slow-bytes-for-cancel-test";
        let expected_hash = compute_sha256(data);
        let (handle, port) = spawn_slow_byte_server(data.to_vec()).await;
        let model = test_model_for_url(port, data, expected_hash);
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.bin");
        let partial = partial_path_for(&path);

        let state = DownloadState::new();
        state.try_acquire().unwrap();
        let path_for_task = path.clone();
        let dl = {
            let s = state.clone();
            tokio::spawn(async move {
                download_to_file(&model, &path_for_task, |_, _| {}, Some(&s)).await
            })
        };
        // Cancel only once bytes have hit disk. A fixed sleep raced HTTP client
        // startup (rustls platform verifier) under parallel test load.
        tokio::time::timeout(Duration::from_secs(10), async {
            while !is_nonempty_file(&partial) {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("download never wrote to the partial file");
        state.cancel();
        let err = dl.await.unwrap().expect_err("expected cancelled");
        assert!(is_cancelled(&err), "got {err}");
        assert!(!path.exists());
        assert!(
            is_nonempty_file(&partial),
            "partial should be kept on cancel"
        );
        state.release();
        handle.abort();
    }

    #[tokio::test]
    async fn download_cancel_before_finalize_after_sha_keeps_partial() {
        let data = b"hello swiftmask";
        let expected_hash = compute_sha256(data);
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.bin");
        let partial = partial_path_for(&path);
        std::fs::write(&partial, data).unwrap();

        let model = ModelEntry {
            id: "test".into(),
            name: "Test".into(),
            file: "test.bin".into(),
            size_bytes: data.len() as u64,
            input_size: 0,
            mean: vec![],
            std: vec![],
            license: "".into(),
            source: "".into(),
            download_url: "http://127.0.0.1:9/nope".into(),
            sha256: expected_hash.clone(),
            bundled: false,
            precision: Precision::Fp32,
            postprocess: PostprocessKind::MinMax,
        };

        let state = DownloadState::new();
        state.try_acquire().unwrap();
        let s = state.clone();
        let mut saw_verify = false;
        let err = download_to_file(
            &model,
            &path,
            |stage, pct| {
                if stage == "verify" && pct >= 100.0 {
                    if saw_verify {
                        s.cancel();
                    } else {
                        saw_verify = true;
                    }
                }
            },
            Some(&state),
        )
        .await
        .expect_err("expected cancelled after verify");
        assert!(is_cancelled(&err), "got {err}");
        assert!(!path.exists(), "finalize should be skipped");
        assert!(
            is_nonempty_file(&partial),
            "verified partial should remain without finalize"
        );
        assert_eq!(sha256_file(&partial).unwrap(), expected_hash);
        state.release();
    }

    #[tokio::test]
    async fn finish_beats_cancel_when_download_completes_first() {
        let data = b"fast";
        let expected_hash = compute_sha256(data);
        let (handle, port) = spawn_local_server(data.to_vec()).await;
        let model = test_model_for_url(port, data, expected_hash.clone());
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.bin");

        let state = DownloadState::new();
        state.try_acquire().unwrap();
        let s = state.clone();
        let path_for_task = path.clone();
        let dl = tokio::spawn(async move {
            download_to_file(&model, &path_for_task, |_, _| {}, Some(&s)).await
        });
        // Wait until finalize has produced the final path (deterministic happens-before),
        // then cancel — flag is too late to abort a completed transfer.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !path.exists() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "download did not finalize in time"
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        state.cancel();
        dl.await.unwrap().expect("finish should beat cancel");
        assert!(path.exists());
        assert_eq!(sha256_file(&path).unwrap(), expected_hash);
        state.release();
        state.wait_until_idle().await;
        handle.abort();
    }

    #[tokio::test]
    async fn second_download_to_file_rejects_when_slot_busy() {
        let state = DownloadState::new();
        state.try_acquire().unwrap();
        let data = b"x";
        let (handle, port) = spawn_local_server(data.to_vec()).await;
        let model = test_model_for_url(port, data, compute_sha256(data));
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test.bin");

        let err = state.try_acquire().unwrap_err();
        assert!(err.to_string().contains("download already in progress"));

        state.release();
        download_to_file(&model, &path, |_, _| {}, None)
            .await
            .unwrap();
        handle.abort();
    }
}
