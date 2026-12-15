use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use ndarray::Array4;
use ort::environment::Environment;
use ort::ep::ExecutionProviderDispatch;
use ort::session::builder::{GraphOptimizationLevel, SessionBuilder};
use ort::session::Session;
use ort::value::TensorRef;

use crate::error::AppError;

pub const EP_CPU: &str = "cpu";
pub const EP_DIRECTML: &str = "directml";
pub const EP_CUDA: &str = "cuda";

/// Drop warm sessions if unused for this long.
const SESSION_IDLE_TTL: Duration = Duration::from_secs(120);

pub static U2NETP_MODEL_BYTES: &[u8] = include_bytes!("../models/u2netp.onnx");

/// Cached ORT sessions keyed by (model_id, ep). Kept warm across successful jobs
/// for batch throughput; dropped on OOM, non-OOM error, EP change, or idle TTL.
#[derive(Default)]
struct SessionCache {
    sessions: HashMap<(String, String), Session>,
    last_use: Option<Instant>,
}

static SESSION_CACHE: LazyLock<Mutex<SessionCache>> = LazyLock::new(Mutex::default);

fn session_cache() -> std::sync::MutexGuard<'static, SessionCache> {
    SESSION_CACHE.lock().unwrap_or_else(|e| e.into_inner())
}

/// (model_id, ep) pairs that ran out of GPU memory. Jobs for these go straight
/// to CPU: retrying the GPU costs a full session load (~8 s for rmbg-2.0) before
/// failing again, and the OOM cleanup also drops the warm CPU session.
///
/// Entries expire after [`GPU_OOM_RETRY_AFTER`] so an OOM caused by other cached
/// sessions holding VRAM does not pin the model to CPU for good. Also cleared by
/// [`invalidate_all_sessions`] (EP change, benchmark, worker panic) or an app restart.
pub struct GpuOomMemo {
    pairs: Mutex<Vec<(String, String, Instant)>>,
    retry_after: Duration,
}

/// How long a GPU OOM sends that model straight to CPU before the GPU is tried again.
const GPU_OOM_RETRY_AFTER: Duration = Duration::from_secs(10 * 60);

impl GpuOomMemo {
    pub const fn new() -> Self {
        Self::with_retry_after(GPU_OOM_RETRY_AFTER)
    }

    const fn with_retry_after(retry_after: Duration) -> Self {
        Self {
            pairs: Mutex::new(Vec::new()),
            retry_after,
        }
    }

    fn pairs(&self) -> std::sync::MutexGuard<'_, Vec<(String, String, Instant)>> {
        self.pairs.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn contains(&self, model_id: &str, ep: &str) -> bool {
        self.pairs().iter().any(|(m, e, at)| {
            m == model_id && e.eq_ignore_ascii_case(ep) && at.elapsed() < self.retry_after
        })
    }

    pub fn mark(&self, model_id: &str, ep: &str) {
        let mut pairs = self.pairs();
        pairs.retain(|(m, e, _)| !(m == model_id && e.eq_ignore_ascii_case(ep)));
        pairs.push((model_id.to_string(), ep.to_string(), Instant::now()));
    }

    pub fn clear(&self) {
        self.pairs().clear();
    }
}

impl Default for GpuOomMemo {
    fn default() -> Self {
        Self::new()
    }
}

pub static GPU_OOM_MEMO: GpuOomMemo = GpuOomMemo::new();

/// ort allows a single environment per process and only keeps a weak reference,
/// so it lives here for the life of the app. Build errors are kept as strings so
/// every later caller sees the same failure instead of a confusing "only one
/// environment" error on retry.
static ORT_ENV: LazyLock<Result<Environment, String>> = LazyLock::new(|| {
    ort::init()
        .with_name("swiftmask")
        .build()
        .map_err(|e| e.to_string())
});

pub fn ort_environment() -> Result<&'static Environment, AppError> {
    ORT_ENV
        .as_ref()
        .map_err(|e| crate::error::inference_error(format!("ONNX Runtime init failed: {e}")))
}

static DETECTED_VRAM: LazyLock<Option<u64>> = LazyLock::new(|| {
    crate::gpu::detect_hardware()
        .ok()
        .and_then(|g| g.vram_bytes)
});

fn optimization_level_for_vram(vram: Option<u64>) -> GraphOptimizationLevel {
    match crate::gpu::opt_level_for_vram(vram) {
        3 => GraphOptimizationLevel::Level3,
        _ => GraphOptimizationLevel::Level1,
    }
}

/// DirectML requires sequential execution and no mem-pattern (ORT will error otherwise).
/// Disabling mem-pattern also avoids holding large reserved arenas after a run.
fn is_directml(ep: &str) -> bool {
    ep.eq_ignore_ascii_case(EP_DIRECTML)
}

/// The GPU execution provider for `ep` on this platform, or `None` for CPU (and
/// for a GPU EP this build doesn't support, such as DirectML on Linux).
fn gpu_provider(ep: &str) -> Option<ExecutionProviderDispatch> {
    match ep.to_lowercase().as_str() {
        #[cfg(target_os = "windows")]
        EP_DIRECTML => Some(ort::ep::DirectML::default().build()),
        #[cfg(target_os = "linux")]
        EP_CUDA => Some(ort::ep::CUDA::default().build()),
        _ => None,
    }
}

fn session_builder(
    ep: &str,
    opt_level: GraphOptimizationLevel,
) -> Result<SessionBuilder, AppError> {
    let mut builder = Session::builder(ort_environment()?)
        .map_err(|e| crate::error::inference_error(e.to_string()))?
        .with_optimization_level(opt_level)
        .map_err(|e| crate::error::inference_error(e.to_string()))?;

    if is_directml(ep) {
        // Required by DirectML EP; also reduces lingering reserved buffers.
        builder = builder
            .with_memory_pattern(false)
            .map_err(|e| crate::error::inference_error(e.to_string()))?
            .with_parallel_execution(false)
            .map_err(|e| crate::error::inference_error(e.to_string()))?;
    }
    Ok(builder)
}

/// Load a session for `ep`. A GPU EP that fails to register returns
/// [`AppError::EpUnavailable`] instead of ORT's default of silently running the
/// whole session on CPU, so the job can say it fell back.
pub fn load_session_from_bytes(model_bytes: &[u8], ep: &str) -> Result<Session, AppError> {
    let mut providers: Vec<ExecutionProviderDispatch> = Vec::new();
    let gpu = gpu_provider(ep);
    let wants_gpu = gpu.is_some();
    if let Some(provider) = gpu {
        providers.push(provider.error_on_failure());
    }
    providers.push(ort::ep::CPU::default().build());

    let opt_level = optimization_level_for_vram(*DETECTED_VRAM);
    session_builder(ep, opt_level)?
        .with_execution_providers(providers)
        .map_err(|e| {
            if wants_gpu {
                AppError::EpUnavailable(e.to_string())
            } else {
                crate::error::inference_error(e.to_string())
            }
        })?
        .commit_from_memory(model_bytes)
        .map_err(|e| crate::error::inference_error(e.to_string()))
}

/// Check that `ep` really works here: register it with no CPU fallback, load
/// the bundled u2netp and run one inference. Running matters because some CUDA
/// libraries (cuDNN) are only loaded when the first kernel runs.
///
/// Returns ORT's error text on failure. CPU always passes.
pub fn probe_ep(ep: &str) -> Result<(), String> {
    if ep.eq_ignore_ascii_case(EP_CPU) {
        return Ok(());
    }
    let provider =
        gpu_provider(ep).ok_or_else(|| format!("{ep} is not supported on this platform"))?;
    let mut builder = session_builder(ep, GraphOptimizationLevel::Level1)
        .map_err(|e| crate::error::error_message(&e))?;
    if ep.eq_ignore_ascii_case(EP_CUDA) {
        // Fail instead of quietly placing nodes on CPU, so passing means the
        // GPU ran the model. Verified for u2netp on CUDA; not on DirectML,
        // where an unsupported node would wrongly fail the probe.
        builder = builder
            .with_disable_cpu_fallback()
            .map_err(|e| e.to_string())?;
    }
    let mut session = builder
        .with_execution_providers([provider.error_on_failure()])
        .map_err(|e| e.to_string())?
        .commit_from_memory(U2NETP_MODEL_BYTES)
        .map_err(|e| e.to_string())?;
    let input = Array4::<f32>::zeros([1, 3, 320, 320]);
    run(&mut session, &input).map_err(|e| crate::error::error_message(&e))?;
    Ok(())
}

/// Drop every cached ORT session and ask the OS to return free pages.
///
/// DirectML/ORT keep multi-GB of committed resources on the live `OrtSession`.
/// After OOM (or EP switch) those sessions must be destroyed; Task Manager may
/// still show a high working set until we trim it.
pub fn invalidate_all_sessions() {
    release_all_sessions();
    GPU_OOM_MEMO.clear();
}

fn release_all_sessions() {
    let stale = std::mem::take(&mut *session_cache());
    discard_sessions_and_trim(stale);
}

/// Ask Windows to page out free RAM so Task Manager reflects the drop.
/// No-op on other platforms (RSS typically shrinks once arenas are freed).
fn trim_process_working_set() {
    #[cfg(target_os = "windows")]
    {
        // SAFETY: GetCurrentProcess returns a pseudo-handle; EmptyWorkingSet only
        // affects this process and is best-effort (failure is non-fatal).
        unsafe {
            use windows::Win32::System::ProcessStatus::EmptyWorkingSet;
            use windows::Win32::System::Threading::GetCurrentProcess;
            let _ = EmptyWorkingSet(GetCurrentProcess());
        }
    }
}

/// True when an inference error likely means GPU/system allocator failure.
/// Used to drop cached sessions so DirectML/ORT can release committed memory.
///
/// Aligned with wire catalog code `oom` via shared needles in
/// [`crate::error::looks_like_oom_message`] / [`crate::error::error_code`].
/// Avoid bare `"oom"` — it false-positives on words like "room" / "zoom".
pub fn is_likely_oom(err: &AppError) -> bool {
    crate::error::error_code(err) == crate::error::code::OOM
}

/// Drop sessions *outside* the cache mutex, then trim the process working set.
/// Heavy DirectML `Session` teardown must not run while `SESSION_CACHE` is held.
fn discard_sessions_and_trim<T>(stolen: T) {
    drop(stolen);
    trim_process_working_set();
}

pub fn with_session<F, R, L>(
    model_id: &str,
    ep: &str,
    mut load_bytes: L,
    f: F,
) -> Result<R, AppError>
where
    F: FnOnce(&mut Session) -> Result<R, AppError>,
    L: FnMut() -> Result<Vec<u8>, AppError>,
{
    let key = (model_id.to_owned(), ep.to_owned());
    // Declare before the guard so even a redundant concurrent load is dropped
    // outside the mutex if the session was inserted while we were loading.
    let loaded;
    let mut cache = session_cache();
    if cache
        .last_use
        .is_some_and(|last| last.elapsed() > SESSION_IDLE_TTL)
    {
        log::info!(
            "ORT session idle > {}s; releasing warm cache",
            SESSION_IDLE_TTL.as_secs()
        );
        let expired = std::mem::take(&mut *cache);
        drop(cache);
        discard_sessions_and_trim(expired);
        cache = session_cache();
    }

    let session = if let Some(session) = cache.sessions.get_mut(&key) {
        session
    } else {
        // Both file I/O and ONNX session setup can take seconds.
        drop(cache);
        loaded = load_session_from_bytes(&load_bytes()?, ep).inspect_err(|err| {
            if is_likely_oom(err) {
                log::warn!(
                    "OOM while loading session {key:?}; releasing all cached sessions: {err}"
                );
                release_all_sessions();
            }
        })?;
        cache = session_cache();
        match cache.sessions.entry(key.clone()) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => entry.insert(loaded),
        }
    };

    let result = f(session);
    match &result {
        Ok(_) => cache.last_use = Some(Instant::now()),
        Err(err) if is_likely_oom(err) => {
            log::warn!("OOM during inference; releasing all cached sessions: {err}");
            let all = std::mem::take(&mut *cache);
            drop(cache);
            discard_sessions_and_trim(all);
        }
        Err(err) => {
            log::warn!("inference failed; dropping cached session {key:?}: {err}");
            let one = cache.sessions.remove(&key);
            drop(cache);
            discard_sessions_and_trim(one);
        }
    }
    result
}

/// Serialize tests that invalidate or populate the global session cache.
#[cfg(test)]
static SESSION_CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

/// Hold for the full body of any test that reads/writes `SESSION_CACHE`.
#[cfg(test)]
pub fn lock_session_cache_for_test() -> std::sync::MutexGuard<'static, ()> {
    SESSION_CACHE_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

pub fn run(session: &mut Session, input: &Array4<f32>) -> Result<ndarray::ArrayD<f32>, AppError> {
    let tensor_ref = TensorRef::from_array_view(input.view())
        .map_err(|e| crate::error::inference_error(e.to_string()))?;
    let outputs = session
        .run(ort::inputs![tensor_ref])
        .map_err(|e| crate::error::inference_error(e.to_string()))?;
    if outputs.len() == 0 {
        return Err(crate::error::inference_error("model produced no outputs"));
    }
    let value = &outputs[0];
    value
        .try_extract_array::<f32>()
        .map_err(|e| crate::error::inference_error(e.to_string()))
        .map(|view| view.into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optimization_level_picks_level3_for_4gb_plus() {
        assert_eq!(
            optimization_level_for_vram(Some(4 * 1024 * 1024 * 1024)),
            GraphOptimizationLevel::Level3
        );
        assert_eq!(
            optimization_level_for_vram(Some(8 * 1024 * 1024 * 1024)),
            GraphOptimizationLevel::Level3
        );
    }

    #[test]
    fn optimization_level_picks_level1_for_under_4gb() {
        assert_eq!(
            optimization_level_for_vram(Some(2 * 1024 * 1024 * 1024)),
            GraphOptimizationLevel::Level1
        );
        assert_eq!(
            optimization_level_for_vram(Some(3_999_999_999)),
            GraphOptimizationLevel::Level1
        );
    }

    #[test]
    fn optimization_level_defaults_to_level1_when_vram_unknown() {
        assert_eq!(
            optimization_level_for_vram(None),
            GraphOptimizationLevel::Level1
        );
    }

    #[test]
    fn bundled_u2netp_loads_cpu() {
        let session = load_session_from_bytes(U2NETP_MODEL_BYTES, EP_CPU).unwrap();
        assert_eq!(session.inputs().len(), 1);
    }

    /// A GPU session load must agree with the probe: it loads where the probe
    /// passes, and fails with `EpUnavailable` (not a silent CPU session) where
    /// it doesn't, e.g. CI runners without CUDA.
    fn assert_gpu_load_matches_probe(ep: &str) {
        let probe = probe_ep(ep);
        match (load_session_from_bytes(U2NETP_MODEL_BYTES, ep), probe) {
            (Ok(session), Ok(())) => assert_eq!(session.inputs().len(), 1),
            (Err(AppError::EpUnavailable(_)), Err(detail)) => {
                eprintln!("{ep} unavailable here, as the probe said: {detail}");
            }
            (Err(e), Err(detail)) => {
                // Registration passed but commit/run failed in the probe.
                eprintln!("{ep} load failed ({e}); probe: {detail}");
            }
            (Ok(_), Err(detail)) => {
                panic!("{ep} session loaded although the probe failed: {detail}")
            }
            (Err(e), Ok(())) => panic!("{ep} probe passed but session load failed: {e}"),
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn cuda_load_matches_probe() {
        assert_gpu_load_matches_probe(EP_CUDA);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn directml_load_matches_probe() {
        assert_gpu_load_matches_probe(EP_DIRECTML);
    }

    #[test]
    fn cpu_probe_always_passes() {
        assert_eq!(probe_ep(EP_CPU), Ok(()));
    }

    struct TestCache {
        _lock: std::sync::MutexGuard<'static, ()>,
        loads: usize,
    }

    impl TestCache {
        fn empty() -> Self {
            let lock = lock_session_cache_for_test();
            invalidate_all_sessions();
            Self {
                _lock: lock,
                loads: 0,
            }
        }

        fn run<R>(
            &mut self,
            key: &str,
            f: impl FnOnce(&mut Session) -> Result<R, AppError>,
        ) -> Result<R, AppError> {
            with_session(
                key,
                EP_CPU,
                || {
                    self.loads += 1;
                    Ok(U2NETP_MODEL_BYTES.to_vec())
                },
                f,
            )
        }

        fn check_inputs(&mut self, key: &str) {
            assert_eq!(self.run(key, |s| Ok(s.inputs().len())).unwrap(), 1);
        }
    }

    #[test]
    fn with_session_accepts_distinct_model_keys() {
        let mut cache = TestCache::empty();
        cache.check_inputs("u2netp");
        cache.check_inputs("u2netp");
        cache.check_inputs("isnet-stub");
        assert_eq!(cache.loads, 2);
    }

    #[test]
    fn successful_runs_keep_warm_session() {
        let mut cache = TestCache::empty();
        cache.check_inputs("u2netp");
        assert_eq!(cache.loads, 1);
        cache.check_inputs("u2netp");
        assert_eq!(cache.loads, 1, "warm session must not reload on success");
    }

    #[test]
    fn multi_run_inside_one_with_session_loads_once() {
        let mut cache = TestCache::empty();
        let runs = cache
            .run("u2netp", |session| {
                Ok((0..3).map(|_| session.inputs().len()).sum::<usize>())
            })
            .unwrap();
        assert_eq!(runs, 3);
        assert_eq!(cache.loads, 1);
    }

    #[test]
    fn is_likely_oom_detects_directml_and_generic_messages() {
        assert!(is_likely_oom(&crate::error::inference_error(
            "Non-zero status code ... DmlCommittedResourceAllocator.cpp ... 8007000E No hay suficientes recursos de memoria"
        )));
        assert!(is_likely_oom(&crate::error::inference_error(
            "No hay suficientes recursos de memoria disponibles para completar esta operaci\u{00f3}n"
        )));
        assert!(is_likely_oom(&crate::error::inference_error(
            "CUDA out of memory"
        )));
        assert!(is_likely_oom(&crate::error::inference_error(
            "std::bad_alloc"
        )));
        assert!(!is_likely_oom(&crate::error::inference_error(
            "model produced no outputs"
        )));
        // Bare "oom" was removed — incidental substrings must not wipe the cache.
        assert!(!is_likely_oom(&crate::error::inference_error(
            "failed in room setup"
        )));
        assert!(!is_likely_oom(&crate::error::inference_error(
            "zoom level invalid"
        )));
    }

    #[test]
    fn repeated_jobs_reuse_the_session_until_idle() {
        let mut cache = TestCache::empty();
        cache.check_inputs("warm");
        cache.check_inputs("warm");
        assert_eq!(cache.loads, 1);
        session_cache().last_use = Some(Instant::now() - SESSION_IDLE_TTL - Duration::from_secs(1));
        cache.check_inputs("warm");
        assert_eq!(cache.loads, 2);
    }

    #[test]
    fn failed_run_drops_cached_session() {
        let mut cache = TestCache::empty();
        let err = cache.run::<()>("u2netp", |_| {
            Err(crate::error::inference_error("model produced no outputs"))
        });
        assert!(err.is_err());
        cache.check_inputs("u2netp");
        assert_eq!(cache.loads, 2);
    }

    #[test]
    fn oom_run_clears_all_cached_sessions() {
        let mut cache = TestCache::empty();
        cache.check_inputs("other");
        assert!(session_cache()
            .sessions
            .contains_key(&("other".into(), EP_CPU.into())));
        let oom = cache.run::<()>("u2netp", |_| {
            Err(crate::error::inference_error(
                "DmlCommittedResourceAllocator 8007000E out of memory",
            ))
        });
        assert!(oom.is_err());
        assert_eq!(cache.loads, 2);
        cache.check_inputs("other");
        assert_eq!(
            cache.loads, 3,
            "OOM must wipe sibling sessions, not only the failing key"
        );
    }

    #[test]
    fn gpu_oom_memo_expires() {
        let memo = GpuOomMemo::with_retry_after(Duration::ZERO);
        memo.mark("rmbg-2.0", EP_CUDA);
        assert!(
            !memo.contains("rmbg-2.0", EP_CUDA),
            "GPU is retried after the deadline"
        );
        let memo = GpuOomMemo::new();
        memo.mark("rmbg-2.0", EP_CUDA);
        assert!(memo.contains("rmbg-2.0", EP_CUDA));
    }

    #[test]
    fn invalidate_all_sessions_forgets_gpu_oom() {
        let _lock = lock_session_cache_for_test();
        GPU_OOM_MEMO.mark("rmbg-2.0", EP_CUDA);
        assert!(GPU_OOM_MEMO.contains("rmbg-2.0", "CUDA"));
        assert!(!GPU_OOM_MEMO.contains("isnet-general-use", EP_CUDA));
        invalidate_all_sessions();
        assert!(!GPU_OOM_MEMO.contains("rmbg-2.0", EP_CUDA));
    }

    #[test]
    fn invalidate_all_sessions_forces_reload() {
        let mut cache = TestCache::empty();
        cache.check_inputs("u2netp");
        assert_eq!(cache.loads, 1);
        invalidate_all_sessions();
        cache.check_inputs("u2netp");
        assert_eq!(cache.loads, 2);
    }
}
