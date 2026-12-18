use serde::{Deserialize, Serialize};

pub const INFERENCE_PROGRESS: &str = "inference:progress";
pub const INFERENCE_DONE: &str = "inference:done";
pub const INFERENCE_ERROR: &str = "inference:error";
pub const INFERENCE_FALLBACK: &str = "inference:fallback";
pub const MODEL_DOWNLOAD: &str = "model:download";

#[derive(Clone, Serialize)]
pub struct InferenceProgressPayload<'a> {
    pub id: &'a str,
    pub stage: &'a str,
    pub pct: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageTiming {
    pub stage: String,
    pub seconds: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobTimings {
    pub stages: Vec<StageTiming>,
    pub total_seconds: f64,
}

#[derive(Clone, Serialize)]
pub struct InferenceDonePayload<'a> {
    pub id: &'a str,
    pub output_path: &'a str,
    pub timings: &'a JobTimings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeInfo {
    pub app_version: String,
    pub ort_version: String,
}

#[derive(Clone, Serialize)]
pub struct InferenceErrorPayload<'a> {
    pub id: &'a str,
    /// Stable catalog code (see `error::code`).
    pub code: &'a str,
    /// Technical detail for diagnostics / unmapped FE fallback.
    pub message: &'a str,
}

#[derive(Clone, Serialize)]
pub struct InferenceFallbackPayload<'a> {
    pub id: &'a str,
    pub reason: &'a str,
    pub from_ep: &'a str,
    pub to_ep: &'a str,
}

#[derive(Clone, Serialize)]
pub struct ModelDownloadPayload<'a> {
    pub model_id: &'a str,
    pub pct: f32,
    /// `"download"` while streaming bytes; `"verify"` while hashing.
    pub stage: &'a str,
}
