//! Stage-by-stage benchmark of the background-removal pipeline.
//!
//! ```bash
//! cargo run --release --manifest-path src-tauri/Cargo.toml --example pipeline_bench
//! # Optional: real photo and/or a downloaded model
//! BENCH_IMAGE=~/Pictures/photo.jpg \
//! BENCH_MODEL=isnet-general-use \
//! BENCH_ONNX=~/.local/share/com.camilo.swiftmask/models/isnet-general-use.onnx \
//! cargo run --release --manifest-path src-tauri/Cargo.toml --example pipeline_bench
//! ```
//!
//! `BENCH_DUMP_MASK=out.png` saves the alpha mask (for comparing pipeline changes).
//! Without `BENCH_IMAGE` a synthetic 4032x3024 JPEG (12 MP phone photo) is used.
//! Without `BENCH_ONNX` the bundled u2netp model runs.
//! `BENCH_EP=cuda` runs on CUDA and fails instead of silently falling back to CPU.
//! `BENCH_GPU_MEM_MIB=1024` caps the CUDA arena, to check a model fits a smaller GPU.
//! `BENCH_APP_SESSION=fp16` loads the session the way the app does for that precision.

use std::time::{Duration, Instant};

use image::{DynamicImage, ImageFormat, RgbImage};
use swiftmask_lib::{image_io, inference, models, pipeline};

fn time<T>(label: &str, runs: usize, mut f: impl FnMut() -> T) -> T {
    let mut best = Duration::MAX;
    let mut out = None;
    for _ in 0..runs {
        let start = Instant::now();
        let v = f();
        best = best.min(start.elapsed());
        out = Some(v);
    }
    println!(
        "{label:<16} {:>9.1} ms (best of {runs})",
        best.as_secs_f64() * 1e3
    );
    out.expect("runs > 0")
}

fn load_session(onnx: &[u8], ep: &str) -> ort::session::Session {
    // BENCH_APP_SESSION=fp16|fp32: load exactly as the app does for that precision
    // (lenient CPU fallback; fp16 CUDA uses the default cuDNN conv algorithm).
    if let Ok(p) = std::env::var("BENCH_APP_SESSION") {
        let precision = if p == "fp16" {
            models::Precision::Fp16
        } else {
            models::Precision::Fp32
        };
        return inference::load_session_with_precision(onnx, ep, precision).unwrap();
    }
    if ep != inference::EP_CUDA {
        return inference::load_session_from_bytes(onnx, ep).unwrap();
    }
    cuda_session(onnx)
}

#[cfg(not(target_os = "linux"))]
fn cuda_session(_onnx: &[u8]) -> ort::session::Session {
    panic!("BENCH_EP=cuda is Linux-only (ort is built without the cuda feature here)");
}

#[cfg(target_os = "linux")]
fn cuda_session(onnx: &[u8]) -> ort::session::Session {
    // The app registers CUDA leniently (CPU fallback). Benchmarks must not.
    let mut cuda = ort::ep::CUDA::default();
    // BENCH_CUDA_LEAN=1: grow the arena only by what is requested and cap cuDNN workspace.
    if std::env::var_os("BENCH_CUDA_LEAN").is_some() {
        cuda = cuda
            .with_arena_extend_strategy(ort::ep::ArenaExtendStrategy::SameAsRequested)
            .with_conv_algorithm_search(ort::ep::cuda::ConvAlgorithmSearch::Heuristic)
            .with_conv_max_workspace(false);
    }
    // BENCH_CONV_ALGO=exhaustive|heuristic|default: cuDNN conv algorithm search.
    if let Ok(algo) = std::env::var("BENCH_CONV_ALGO") {
        use ort::ep::cuda::ConvAlgorithmSearch as A;
        cuda = cuda.with_conv_algorithm_search(match algo.as_str() {
            "exhaustive" => A::Exhaustive,
            "heuristic" => A::Heuristic,
            _ => A::Default,
        });
    }
    // BENCH_GPU_MEM_MIB=1024: cap the CUDA arena to emulate a smaller / busier GPU.
    if let Some(mib) = std::env::var("BENCH_GPU_MEM_MIB")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
    {
        cuda = cuda.with_memory_limit(mib * 1024 * 1024);
    }
    let mut builder =
        ort::session::Session::builder(inference::ort_environment().unwrap()).unwrap();
    if std::env::var_os("BENCH_NO_MEMPATTERN").is_some() {
        builder = builder.with_memory_pattern(false).unwrap();
    }
    builder
        .with_execution_providers([cuda.build().error_on_failure()])
        .unwrap()
        .commit_from_memory(onnx)
        .expect("CUDA session (is the CUDA 13 + cuDNN 9 runtime installed?)")
}

fn synthetic_jpeg() -> Vec<u8> {
    let (w, h) = (4032u32, 3024u32);
    let mut seed = 0x2545_f491_u32;
    let rgb = RgbImage::from_fn(w, h, |x, y| {
        // Xorshift noise approximates sensor grain so JPEG/PNG sizes are photo-like.
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        let n = (seed & 0x1f) as u8;
        // Smooth gradients + a bright "subject" disc so models produce a real mask.
        let dx = x as f32 - w as f32 / 2.0;
        let dy = y as f32 - h as f32 / 2.0;
        let inside = dx * dx + dy * dy < (h as f32 / 3.0).powi(2);
        if inside {
            image::Rgb([200 + n, (x % 224) as u8 + n, 60 + n])
        } else {
            image::Rgb([(x / 16 % 224) as u8 + n, (y / 12 % 224) as u8 + n, 110 + n])
        }
    });
    let mut buf = Vec::new();
    rgb.write_to(&mut std::io::Cursor::new(&mut buf), ImageFormat::Jpeg)
        .expect("encode synthetic jpeg");
    buf
}

fn main() {
    let runs: usize = std::env::var("BENCH_RUNS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3);
    let bytes = match std::env::var_os("BENCH_IMAGE") {
        Some(p) => std::fs::read(p).expect("read BENCH_IMAGE"),
        None => synthetic_jpeg(),
    };
    let model_id = std::env::var("BENCH_MODEL").unwrap_or_else(|_| "u2netp".into());
    let mut entry = models::find_model(&model_id)
        .expect("known model id")
        .clone();
    // BENCH_INPUT_SIZE overrides the model's square input (dynamic-shape models only).
    if let Some(n) = std::env::var("BENCH_INPUT_SIZE")
        .ok()
        .and_then(|v| v.parse().ok())
    {
        entry.input_size = n;
    }
    println!("input size       {}", entry.input_size);
    let model = &entry;
    let onnx = match std::env::var_os("BENCH_ONNX") {
        Some(p) => std::fs::read(p).expect("read BENCH_ONNX"),
        None => inference::U2NETP_MODEL_BYTES.to_vec(),
    };

    let img: DynamicImage = time("decode", runs, || image_io::decode(&bytes).unwrap());
    let size = (img.width(), img.height());
    println!("image            {}x{} ({:?})", size.0, size.1, img.color());

    let tensor = time("preprocess", runs, || {
        pipeline::preprocess(model, &img).unwrap()
    });
    let rgb = time("into_rgb8", 1, || img.clone().into_rgb8());

    let ep = std::env::var("BENCH_EP").unwrap_or_else(|_| inference::EP_CPU.into());
    println!("execution prov.  {ep}");
    let mut session = time("session load", 1, || load_session(&onnx, &ep));
    // Warm-up run so the timed runs measure steady state.
    let _ = inference::run(&mut session, &tensor).unwrap();
    let output = time("inference", runs, || {
        inference::run(&mut session, &tensor).unwrap()
    });

    // Raw output range: a reduced-precision model that overflows shows up here
    // as NaN/inf or a collapsed range before postprocess hides it as a blank mask.
    let (mut lo, mut hi, mut bad) = (f32::INFINITY, f32::NEG_INFINITY, 0usize);
    for &v in output.iter() {
        if v.is_finite() {
            lo = lo.min(v);
            hi = hi.max(v);
        } else {
            bad += 1;
        }
    }
    println!("output range     [{lo:.3}, {hi:.3}], non-finite {bad}");

    let alpha = time("postprocess", runs, || {
        pipeline::postprocess(model, size, &output).unwrap()
    });
    if let Some(path) = std::env::var_os("BENCH_DUMP_MASK") {
        alpha.save(path).expect("write BENCH_DUMP_MASK");
    }
    let png = time("encode png", runs, || {
        image_io::encode_png_rgba(&rgb, &alpha).unwrap()
    });
    println!(
        "output png       {:.1} MiB",
        png.len() as f64 / (1024.0 * 1024.0)
    );
}
