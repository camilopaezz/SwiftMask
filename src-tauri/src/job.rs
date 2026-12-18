use std::time::Instant;

use ndarray::{Array4, ArrayD};

use crate::error::AppError;
use crate::events::{JobTimings, StageTiming};
use crate::inference::EP_CPU;
use crate::processing::ProcessingState;

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessingJob {
    pub id: String,
    pub input_path: String,
    pub output_path: String,
    pub model_id: String,
}

pub trait JobSink {
    fn on_progress(&self, stage: &str, pct: f32) -> Result<(), AppError>;
    fn on_done(&self, output_path: &str, timings: &JobTimings) -> Result<(), AppError>;
    fn on_error(&self, err: &AppError);
    fn on_fallback(&self, reason: &str, from_ep: &str, to_ep: &str) -> Result<(), AppError>;
}

pub type RunInferenceFn<'a> =
    dyn Fn(&str, &str, &Array4<f32>) -> Result<ArrayD<f32>, AppError> + 'a;

pub struct JobDeps<'a> {
    pub sink: &'a dyn JobSink,
    pub execution_provider: &'a dyn Fn() -> Result<String, AppError>,
    pub model_is_ready: &'a dyn Fn(&crate::models::ModelEntry) -> Result<bool, AppError>,
    /// Session load + forward pass. Implementations must load the model for `ep`
    /// (e.g. via `with_session`) so load-time OOM still participates in GPU→CPU fallback.
    pub run_inference: &'a RunInferenceFn<'a>,
    /// Models that already ran out of GPU memory; those jobs start on CPU.
    pub gpu_oom: &'a crate::inference::GpuOomMemo,
    /// Whether the GPU provider works here; jobs for one that doesn't start on CPU.
    pub eps: &'a dyn EpAvailability,
}

/// [`JobSink::on_fallback`] reasons.
pub const FALLBACK_OOM: &str = "oom";
pub const FALLBACK_UNAVAILABLE: &str = "unavailable";

/// Seam over [`crate::ep_probe`] so tests don't share the process-wide cache.
pub trait EpAvailability {
    fn status(&self, ep: &str) -> Result<(), crate::ep_probe::UnavailableEp>;
    fn mark_unavailable(&self, ep: &str, detail: &str);
}

/// The real, process-wide probe cache.
pub struct ProbedEps;

impl EpAvailability for ProbedEps {
    fn status(&self, ep: &str) -> Result<(), crate::ep_probe::UnavailableEp> {
        crate::ep_probe::status(ep)
    }

    fn mark_unavailable(&self, ep: &str, detail: &str) {
        crate::ep_probe::mark_unavailable(ep, detail);
    }
}

fn ep_is_cpu(ep: &str) -> bool {
    ep.eq_ignore_ascii_case(EP_CPU)
}

pub fn run(
    job: &ProcessingJob,
    state: &ProcessingState,
    deps: &JobDeps<'_>,
) -> Result<(), AppError> {
    run_inner(job, state, deps).inspect_err(|err| deps.sink.on_error(err))
}

fn run_inner(
    job: &ProcessingJob,
    state: &ProcessingState,
    deps: &JobDeps<'_>,
) -> Result<(), AppError> {
    let job_start = Instant::now();
    let mut stages = Vec::new();
    let start_stage = |stage: &'static str, pct| -> Result<_, AppError> {
        deps.sink.on_progress(stage, pct)?;
        state.check_cancel()?;
        let start = Instant::now();
        Ok(move || StageTiming {
            stage: stage.into(),
            seconds: start.elapsed().as_secs_f64(),
        })
    };

    state.check_cancel()?;

    let model = crate::models::find_model(&job.model_id)?;
    if !model.bundled && !(deps.model_is_ready)(model)? {
        return Err(crate::error::model_not_ready(&job.model_id));
    }

    let timer = start_stage("decoding", 10.0)?;
    let image_bytes = std::fs::read(&job.input_path)
        .map_err(|e| crate::error::image_decode_error(format!("open input: {e}")))?;
    let img = crate::image_io::decode(&image_bytes)?;
    drop(image_bytes);
    let original_size = (img.width(), img.height());
    stages.push(timer());

    let timer = start_stage("preprocessing", 20.0)?;
    // Convert once up front: the encoder needs RGB8 anyway, and resizing RGB8
    // avoids a second full-resolution conversion inside preprocess. For RGB8
    // sources (most JPEGs) into_rgb8 is a move, not a copy.
    let rgb = img.into_rgb8();
    let tensor = crate::pipeline::preprocess_rgb(model, &rgb)?;
    stages.push(timer());

    let timer_infer = start_stage("inferring", 50.0)?;
    let ep = (deps.execution_provider)()?;
    // A cached GPU failure skips the attempt (and its timing) entirely.
    let output = 'infer: {
        let tensor = tensor;
        let cpu = ep_is_cpu(&ep);
        let reason = if !cpu && deps.gpu_oom.contains(&job.model_id, &ep) {
            log::info!(
                "'{}' ran out of memory on '{ep}' earlier; running on {EP_CPU}",
                job.model_id
            );
            FALLBACK_OOM
        } else if let Some(Err(u)) = (!cpu).then(|| deps.eps.status(&ep)) {
            log::info!("'{ep}' is unavailable ({}); running on {EP_CPU}", u.kind);
            FALLBACK_UNAVAILABLE
        } else {
            let result = (deps.run_inference)(&job.model_id, &ep, &tensor);
            stages.push(timer_infer());
            match result {
                Ok(output) => break 'infer output,
                Err(e) if cpu => return Err(e),
                Err(e) if crate::inference::is_likely_oom(&e) => {
                    deps.gpu_oom.mark(&job.model_id, &ep);
                    log::warn!("inference OOM on execution provider '{ep}'; retrying on {EP_CPU}");
                    FALLBACK_OOM
                }
                Err(AppError::EpUnavailable(detail)) => {
                    deps.eps.mark_unavailable(&ep, &detail);
                    log::warn!(
                        "execution provider '{ep}' failed to start; retrying on {EP_CPU}: {detail}"
                    );
                    FALLBACK_UNAVAILABLE
                }
                Err(e) => return Err(e),
            }
        };
        state.check_cancel()?;
        deps.sink.on_fallback(reason, &ep, EP_CPU)?;
        // Sink may cancel during on_fallback; re-check before progress/CPU work.
        state.check_cancel()?;
        let timer_cpu = start_stage("inferring-cpu", 50.0)?;
        let output = (deps.run_inference)(&job.model_id, EP_CPU, &tensor)?;
        stages.push(timer_cpu());
        output
    };

    let timer = start_stage("postprocessing", 80.0)?;
    let alpha = {
        let output = output;
        crate::pipeline::postprocess(model, original_size, &output)?
    };
    stages.push(timer());

    let timer = start_stage("encoding", 95.0)?;
    let output_bytes = crate::image_io::encode_png_rgba(&rgb, &alpha)?;
    // Skip write if the user cancelled during encode (or earlier race).
    state.check_cancel()?;
    crate::fs_util::write_atomic(std::path::Path::new(&job.output_path), &output_bytes)
        .map_err(crate::error::output_write_error)?;
    stages.push(timer());

    let timings = JobTimings {
        stages,
        total_seconds: job_start.elapsed().as_secs_f64(),
    };
    // Do not emit done after cancel — finish must not beat cancel for the UI.
    state.check_cancel()?;
    deps.sink.on_done(&job.output_path, &timings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Recorder {
        memo: crate::inference::GpuOomMemo,
        cancel_at: Option<(&'static str, Arc<ProcessingState>)>,
        progress: Mutex<Vec<(String, f32)>>,
        done: Mutex<Option<String>>,
        timings: Mutex<Option<JobTimings>>,
        errors: Mutex<Vec<String>>,
        fallbacks: Mutex<Vec<(String, String, String)>>,
    }

    impl Recorder {
        fn stages(&self) -> Vec<String> {
            self.progress
                .lock()
                .unwrap()
                .iter()
                .map(|(s, _)| s.clone())
                .collect()
        }

        fn deps<'a>(&'a self, run_inference: &'a RunInferenceFn<'a>) -> JobDeps<'a> {
            JobDeps {
                sink: self,
                execution_provider: &ep_directml,
                model_is_ready: &ready_true,
                run_inference,
                gpu_oom: &self.memo,
                eps: &AllUsable,
            }
        }

        fn maybe_cancel(&self, event: &str) {
            if let Some((target, state)) = &self.cancel_at {
                if *target == event {
                    state.cancel();
                }
            }
        }
    }

    impl JobSink for Recorder {
        fn on_progress(&self, stage: &str, pct: f32) -> Result<(), AppError> {
            self.progress.lock().unwrap().push((stage.to_string(), pct));
            self.maybe_cancel(stage);
            Ok(())
        }

        fn on_done(&self, output_path: &str, timings: &JobTimings) -> Result<(), AppError> {
            *self.done.lock().unwrap() = Some(output_path.to_string());
            *self.timings.lock().unwrap() = Some(timings.clone());
            Ok(())
        }

        fn on_error(&self, err: &AppError) {
            self.errors
                .lock()
                .unwrap()
                .push(crate::error::error_message(err));
        }

        fn on_fallback(&self, reason: &str, from_ep: &str, to_ep: &str) -> Result<(), AppError> {
            self.fallbacks.lock().unwrap().push((
                reason.to_string(),
                from_ep.to_string(),
                to_ep.to_string(),
            ));
            self.maybe_cancel("fallback");
            Ok(())
        }
    }

    fn run_u2netp(model_id: &str, ep: &str, tensor: &Array4<f32>) -> Result<ArrayD<f32>, AppError> {
        // Serialize against tests sharing the global session cache.
        let _lock = crate::inference::lock_session_cache_for_test();
        let model = crate::models::find_model(model_id)?;
        crate::inference::with_session(
            model_id,
            ep,
            || load_u2netp(model),
            |session| crate::inference::run(session, tensor),
        )
    }

    fn ready_true(_model: &crate::models::ModelEntry) -> Result<bool, AppError> {
        Ok(true)
    }

    fn ready_false(_model: &crate::models::ModelEntry) -> Result<bool, AppError> {
        Ok(false)
    }

    fn ep_cpu() -> Result<String, AppError> {
        Ok("cpu".to_string())
    }

    fn load_u2netp(_model: &crate::models::ModelEntry) -> Result<Vec<u8>, AppError> {
        Ok(crate::inference::U2NETP_MODEL_BYTES.to_vec())
    }

    #[test]
    fn cancel_before_work() {
        let state = ProcessingState::new();
        state.cancel();
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("out.png");
        let recorder = Recorder::default();
        let job = ProcessingJob {
            id: "job-cancel".into(),
            input_path: dir.path().join("missing.png").to_string_lossy().into(),
            output_path: output.to_string_lossy().into(),
            model_id: "u2netp".into(),
        };
        let deps = JobDeps {
            execution_provider: &ep_cpu,
            ..recorder.deps(&run_u2netp)
        };

        let err = run(&job, &state, &deps).unwrap_err();
        assert!(matches!(err, AppError::Cancelled));
        assert_eq!(recorder.errors.lock().unwrap().as_slice(), ["cancelled"]);
        assert!(recorder.done.lock().unwrap().is_none());
        assert!(!output.exists());
        assert!(recorder.progress.lock().unwrap().is_empty());
    }

    fn assert_cancel_at(stage: &'static str) {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let sink = Recorder {
            cancel_at: Some((stage, state.clone())),
            ..Recorder::default()
        };
        let deps = JobDeps {
            execution_provider: &ep_cpu,
            ..sink.deps(&run_u2netp)
        };

        let err = run(&job, &state, &deps).unwrap_err();
        assert!(matches!(err, AppError::Cancelled));
        assert_eq!(sink.errors.lock().unwrap().as_slice(), ["cancelled"]);
        assert!(sink.done.lock().unwrap().is_none());
        assert_eq!(sink.stages().last().unwrap(), stage);
        assert!(!output.exists());
    }

    #[test]
    fn cancel_between_stages() {
        assert_cancel_at("decoding");
    }

    #[test]
    fn cancel_before_write_skips_output_file() {
        assert_cancel_at("encoding");
    }

    #[test]
    fn missing_input_file() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("out.png");
        let missing = dir.path().join("no-such-input.png");
        let recorder = Recorder::default();
        let job = ProcessingJob {
            id: "job-missing".into(),
            input_path: missing.to_string_lossy().into(),
            output_path: output.to_string_lossy().into(),
            model_id: "u2netp".into(),
        };
        let deps = JobDeps {
            execution_provider: &ep_cpu,
            ..recorder.deps(&run_u2netp)
        };

        let err = run(&job, &state, &deps).unwrap_err();
        assert!(
            matches!(&err, AppError::ImageUnreadable(msg) if msg.starts_with("open input:")),
            "expected image open error, got {:?}",
            err
        );
        assert_eq!(
            crate::error::error_code(&err),
            crate::error::code::IMAGE_UNREADABLE
        );
        let errors = recorder.errors.lock().unwrap();
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0], crate::error::error_message(&err));
        assert!(recorder.done.lock().unwrap().is_none());
        assert!(!output.exists());
    }

    #[test]
    fn model_not_downloaded() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let recorder = Recorder::default();
        let job = ProcessingJob {
            id: "job-model".into(),
            input_path: dir.path().join("in.png").to_string_lossy().into(),
            output_path: dir.path().join("out.png").to_string_lossy().into(),
            model_id: "isnet-general-use".into(),
        };
        let deps = JobDeps {
            execution_provider: &ep_cpu,
            model_is_ready: &ready_false,
            ..recorder.deps(&run_u2netp)
        };

        let err = run(&job, &state, &deps).unwrap_err();
        match err {
            AppError::ModelNotReady(msg) => {
                assert!(msg.contains("isnet-general-use"));
                assert!(msg.contains("not downloaded"));
            }
            other => panic!("expected Model error, got {:?}", other),
        }
        let errors = recorder.errors.lock().unwrap();
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("not downloaded"));
        assert!(recorder.done.lock().unwrap().is_none());
    }

    #[test]
    fn happy_path_u2netp() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();
        let deps = JobDeps {
            execution_provider: &ep_cpu,
            ..recorder.deps(&run_u2netp)
        };

        run(&job, &state, &deps).expect("happy path should succeed");

        let stages = recorder.stages();
        assert_eq!(
            stages,
            vec![
                "decoding",
                "preprocessing",
                "inferring",
                "postprocessing",
                "encoding",
            ]
        );
        assert_eq!(
            recorder.done.lock().unwrap().as_deref(),
            Some(output.to_string_lossy().as_ref())
        );
        let timings = recorder.timings.lock().unwrap().clone().unwrap();
        assert_eq!(
            timings
                .stages
                .iter()
                .map(|t| t.stage.as_str())
                .collect::<Vec<_>>(),
            vec![
                "decoding",
                "preprocessing",
                "inferring",
                "postprocessing",
                "encoding",
            ]
        );
        assert!(timings.stages.iter().all(|t| t.seconds >= 0.0));
        assert!(timings.total_seconds >= 0.0);
        assert!(recorder.errors.lock().unwrap().is_empty());
        assert!(output.exists());
        let out_bytes = std::fs::read(&output).unwrap();
        assert!(!out_bytes.is_empty());
        // PNG magic
        assert_eq!(&out_bytes[..8], b"\x89PNG\r\n\x1a\n");
        let decoded = crate::image_io::decode(&out_bytes).expect("output should decode");
        assert_eq!(decoded.width(), 32);
        assert_eq!(decoded.height(), 32);
        assert!(
            decoded.color().has_alpha(),
            "job output PNG must include an alpha channel"
        );
    }

    fn ep_directml() -> Result<String, AppError> {
        Ok("directml".to_string())
    }

    /// Every provider passes its probe.
    struct AllUsable;

    impl EpAvailability for AllUsable {
        fn status(&self, _ep: &str) -> Result<(), crate::ep_probe::UnavailableEp> {
            Ok(())
        }

        fn mark_unavailable(&self, ep: &str, _detail: &str) {
            panic!("unexpected mark_unavailable({ep})");
        }
    }

    /// A probe cache with one entry per EP, recording what jobs mark.
    struct FakeEps {
        unavailable: Mutex<Vec<(String, String)>>,
    }

    impl FakeEps {
        fn new(unavailable: &[&str]) -> Self {
            Self {
                unavailable: Mutex::new(
                    unavailable
                        .iter()
                        .map(|ep| (ep.to_string(), "probe failed".to_string()))
                        .collect(),
                ),
            }
        }
    }

    impl EpAvailability for FakeEps {
        fn status(&self, ep: &str) -> Result<(), crate::ep_probe::UnavailableEp> {
            match self
                .unavailable
                .lock()
                .unwrap()
                .iter()
                .find(|(e, _)| e == ep)
            {
                Some((_, detail)) => Err(crate::ep_probe::UnavailableEp {
                    ep: ep.to_string(),
                    kind: crate::ep_probe::classify(detail).to_string(),
                    detail: detail.clone(),
                }),
                None => Ok(()),
            }
        }

        fn mark_unavailable(&self, ep: &str, detail: &str) {
            self.unavailable
                .lock()
                .unwrap()
                .push((ep.to_string(), detail.to_string()));
        }
    }

    fn run_u2netp_on_cpu_only<'a>(
        gpu_calls: &'a Mutex<usize>,
        gpu_error: &'a dyn Fn() -> AppError,
    ) -> impl Fn(&str, &str, &Array4<f32>) -> Result<ArrayD<f32>, AppError> + 'a {
        move |model_id, ep, tensor| {
            if !ep_is_cpu(ep) {
                *gpu_calls.lock().unwrap() += 1;
                return Err(gpu_error());
            }
            run_u2netp(model_id, ep, tensor)
        }
    }

    #[test]
    fn unavailable_ep_starts_on_cpu_and_says_so() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();
        let gpu_calls = Mutex::new(0usize);
        let gpu_error = || AppError::EpUnavailable("must not be called".into());
        let run_inference = run_u2netp_on_cpu_only(&gpu_calls, &gpu_error);
        let eps = FakeEps::new(&["directml"]);
        let deps = JobDeps {
            eps: &eps,
            ..recorder.deps(&run_inference)
        };

        run(&job, &state, &deps).expect("job runs on CPU");

        assert_eq!(
            *gpu_calls.lock().unwrap(),
            0,
            "known-bad GPU EP is not tried"
        );
        assert_eq!(
            recorder.fallbacks.lock().unwrap().as_slice(),
            &[(
                "unavailable".to_string(),
                "directml".to_string(),
                "cpu".to_string()
            )]
        );
        let timings = recorder.timings.lock().unwrap().clone().unwrap();
        let stages: Vec<_> = timings.stages.iter().map(|t| t.stage.as_str()).collect();
        assert_eq!(stages.iter().filter(|s| **s == "inferring").count(), 0);
        assert!(stages.contains(&"inferring-cpu"));
        assert!(output.exists());
    }

    #[test]
    fn ep_that_fails_to_start_falls_back_and_is_remembered() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();
        let gpu_calls = Mutex::new(0usize);
        let gpu_error =
            || AppError::EpUnavailable("libcublasLt.so.13: cannot open shared object file".into());
        let run_inference = run_u2netp_on_cpu_only(&gpu_calls, &gpu_error);
        let eps = FakeEps::new(&[]);
        let deps = JobDeps {
            eps: &eps,
            ..recorder.deps(&run_inference)
        };

        run(&job, &state, &deps).expect("first job falls back to CPU");
        std::fs::remove_file(&output).unwrap();
        run(&job, &state, &deps).expect("second job runs on CPU");

        assert_eq!(*gpu_calls.lock().unwrap(), 1, "GPU must not be retried");
        assert_eq!(
            eps.status("directml").unwrap_err().kind,
            "cuda_missing",
            "the load error is recorded for Settings"
        );
        let fallbacks = recorder.fallbacks.lock().unwrap();
        assert_eq!(fallbacks.len(), 2);
        assert!(fallbacks
            .iter()
            .all(|(reason, _, _)| reason == "unavailable"));
        assert!(output.exists());
    }

    fn make_u2netp_job(dir: &tempfile::TempDir) -> (ProcessingJob, std::path::PathBuf) {
        let input = dir.path().join("in.png");
        let output = dir.path().join("out.png");
        let rgb = image::RgbImage::from_pixel(32, 32, image::Rgb([200, 100, 50]));
        rgb.save(&input).unwrap();
        let job = ProcessingJob {
            id: "job-fallback".into(),
            input_path: input.to_string_lossy().into(),
            output_path: output.to_string_lossy().into(),
            model_id: "u2netp".into(),
        };
        (job, output)
    }

    #[test]
    fn gpu_oom_then_cpu_ok() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();

        let run_inference = |model_id: &str, ep: &str, tensor: &Array4<f32>| {
            if ep.eq_ignore_ascii_case("directml") {
                return Err(crate::error::inference_error("CUDA out of memory"));
            }
            run_u2netp(model_id, ep, tensor)
        };

        let deps = recorder.deps(&run_inference);

        run(&job, &state, &deps).expect("CPU retry should succeed");

        assert_eq!(
            recorder.fallbacks.lock().unwrap().as_slice(),
            &[("oom".to_string(), "directml".to_string(), "cpu".to_string())]
        );
        let stages = recorder.stages();
        assert!(stages.contains(&"inferring-cpu".to_string()));
        let timings = recorder.timings.lock().unwrap().clone().unwrap();
        let timing_stages: Vec<_> = timings.stages.iter().map(|t| t.stage.as_str()).collect();
        assert!(timing_stages.contains(&"inferring"));
        assert!(timing_stages.contains(&"inferring-cpu"));
        assert!(recorder.done.lock().unwrap().is_some());
        assert!(output.exists());
    }

    #[test]
    fn gpu_oom_is_remembered_for_later_jobs() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();
        let gpu_calls = Mutex::new(0usize);

        let run_inference = |model_id: &str, ep: &str, tensor: &Array4<f32>| {
            if ep.eq_ignore_ascii_case("directml") {
                *gpu_calls.lock().unwrap() += 1;
                return Err(crate::error::inference_error("CUDA out of memory"));
            }
            run_u2netp(model_id, ep, tensor)
        };
        let deps = recorder.deps(&run_inference);

        run(&job, &state, &deps).expect("first job falls back to CPU");
        std::fs::remove_file(&output).unwrap();
        run(&job, &state, &deps).expect("second job runs on CPU");

        assert_eq!(*gpu_calls.lock().unwrap(), 1, "GPU must not be retried");
        assert!(recorder.memo.contains("u2netp", "DirectML"));
        // The user still hears that the job finished on CPU.
        assert_eq!(recorder.fallbacks.lock().unwrap().len(), 2);
        let timings = recorder.timings.lock().unwrap().clone().unwrap();
        let stages: Vec<_> = timings.stages.iter().map(|t| t.stage.as_str()).collect();
        assert!(!stages.contains(&"inferring"), "skipped GPU has no timing");
        assert!(stages.contains(&"inferring-cpu"));
        assert!(output.exists());
    }

    #[test]
    fn non_oom_gpu_error_is_not_remembered() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, _output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();

        let run_inference = |_model_id: &str, _ep: &str, _tensor: &Array4<f32>| {
            Err(crate::error::inference_error("model produced no outputs"))
        };
        let deps = recorder.deps(&run_inference);

        run(&job, &state, &deps).unwrap_err();
        assert!(!recorder.memo.contains("u2netp", "directml"));
    }

    #[test]
    fn cpu_oom_no_fallback() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();

        let run_inference = |_model_id: &str, _ep: &str, _tensor: &Array4<f32>| {
            Err(crate::error::inference_error("CUDA out of memory"))
        };

        let deps = JobDeps {
            execution_provider: &ep_cpu,
            ..recorder.deps(&run_inference)
        };

        let err = run(&job, &state, &deps).unwrap_err();
        assert!(matches!(err, AppError::Oom(_)));
        assert!(recorder.fallbacks.lock().unwrap().is_empty());
        assert!(recorder.done.lock().unwrap().is_none());
        assert!(!output.exists());
    }

    #[test]
    fn gpu_oom_then_cpu_fail() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();
        let calls = Mutex::new(0usize);

        let run_inference = |_model_id: &str, ep: &str, _tensor: &Array4<f32>| {
            let mut n = calls.lock().unwrap();
            *n += 1;
            if ep.eq_ignore_ascii_case("directml") {
                return Err(crate::error::inference_error("CUDA out of memory"));
            }
            Err(crate::error::inference_error("cpu retry failed: bad_alloc"))
        };

        let deps = recorder.deps(&run_inference);

        let err = run(&job, &state, &deps).unwrap_err();
        assert!(
            matches!(&err, AppError::Oom(msg) if msg.contains("cpu retry failed")),
            "expected final CPU OOM error, got {:?}",
            err
        );
        assert_eq!(*calls.lock().unwrap(), 2);
        assert_eq!(
            recorder.fallbacks.lock().unwrap().as_slice(),
            &[("oom".to_string(), "directml".to_string(), "cpu".to_string())]
        );
        let errors = recorder.errors.lock().unwrap();
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("cpu retry failed"));
        assert!(recorder.done.lock().unwrap().is_none());
        assert!(!output.exists());
    }

    #[test]
    fn non_oom_error_no_fallback() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let recorder = Recorder::default();

        let run_inference = |_model_id: &str, _ep: &str, _tensor: &Array4<f32>| {
            Err(crate::error::inference_error("model produced no outputs"))
        };

        let deps = recorder.deps(&run_inference);

        let err = run(&job, &state, &deps).unwrap_err();
        assert!(matches!(err, AppError::Inference(_)));
        assert!(recorder.fallbacks.lock().unwrap().is_empty());
        assert!(recorder.done.lock().unwrap().is_none());
        assert!(!output.exists());
    }

    #[test]
    fn cancel_before_cpu_retry_after_oom() {
        let state = ProcessingState::new();
        let dir = tempfile::tempdir().unwrap();
        let (job, output) = make_u2netp_job(&dir);
        let sink = Recorder {
            cancel_at: Some(("fallback", state.clone())),
            ..Recorder::default()
        };
        let calls = Mutex::new(0usize);

        let run_inference = |model_id: &str, ep: &str, tensor: &Array4<f32>| {
            *calls.lock().unwrap() += 1;
            if ep.eq_ignore_ascii_case("directml") {
                return Err(crate::error::inference_error("CUDA out of memory"));
            }
            // Must not be reached when cancel fires in on_fallback.
            run_u2netp(model_id, ep, tensor)
        };

        let deps = sink.deps(&run_inference);

        let err = run(&job, &state, &deps).unwrap_err();
        assert!(matches!(err, AppError::Cancelled));
        assert_eq!(
            *calls.lock().unwrap(),
            1,
            "CPU run_inference must not run after cancel"
        );
        assert_eq!(sink.errors.lock().unwrap().as_slice(), ["cancelled"]);
        assert!(sink.done.lock().unwrap().is_none());
        assert!(!output.exists());
        let stages = sink.stages();
        assert!(
            !stages.iter().any(|s| s == "inferring-cpu"),
            "should not emit inferring-cpu progress after cancel in on_fallback"
        );
    }
}
