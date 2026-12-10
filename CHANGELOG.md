# Changelog

All notable changes to SwiftMask are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Version numbers must stay in sync across `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json` before tagging a release.

## [Unreleased]

### Added

- **Compact models** (Settings → Model size: Auto / Full / Compact). High and Balanced+ now come in half-precision (fp16) versions that are about half the download and need about half the GPU memory, with near-identical masks:
  - High: 192 MB → 98 MB; fits in ~0.75 GiB of GPU memory instead of ~1.5 GiB
  - Balanced+: 176 MB → 88 MB; ~0.4 GiB instead of ~0.75 GiB
  - Auto (the default) uses Compact files on GPUs with 4 GB or less, so High runs on the GPU even when the desktop and other apps hold part of a 4 GB card. Measured on a GTX 1650 with ~1.8 GB free: full-precision High ran out of memory, Compact High ran on the GPU in ~0.45 s (CPU: ~3.6 s).
  - Each size is a separate download; switching back does not delete the other one.
  - Balanced and Max Quality stay full precision for now (no vetted fp16 file; Max Quality still needs more than 4 GB even in fp16).

### Fixed

- If the GPU returns an invalid result (NaN/infinity) instead of a mask, the job reruns on CPU and says why, instead of saving an empty cut-out.

## [1.4.0] - 2026-12-04

Faster background removal, GPU acceleration that works in installed Linux builds, and smoother motion. Linux GPU acceleration now needs CUDA 13 and cuDNN 9 (was CUDA 12).

### Changed

- Background removal is about twice as fast on large photos: resizing before and after the model now uses SIMD Lanczos3 (12 MP image on CPU: ~2.7 s → ~1.5 s with Balanced). Masks are visually identical.
- Preview images decode off the main thread, so the window stays responsive while large results load
- Development builds optimize dependencies, so processing in `tauri dev` takes about a second instead of ~20 s
- Updated dependencies: Tauri 2.12 and plugins, ONNX Runtime 1.31 (ort rc.15), Vite 8, Vitest 5, React 19.3, i18next 27
- The Linux CUDA execution provider is now built for **CUDA 13** (plus cuDNN 9) instead of CUDA 12
- Smoother motion across the app:
  - When a result lands, the before/after handle sweeps across once to reveal the cut-out
  - The quality-mode and theme selectors slide their highlight between options
  - Notices, progress, download errors and "Show in folder" slide open and closed instead of popping in
  - New images and queue rows fade in, queue status marks pop in, and the queue menu grows from its button
  - Switching theme crossfades the surfaces; dialogs close a bit faster than they open
  - Reduced-motion settings turn the movement off

### Fixed

- Switching between images no longer shows the new image stretched to the previous image's shape for a moment
- Linux packages (AppImage, `.deb`, `.rpm`) now include ONNX Runtime's CUDA provider libraries. Before, installed Linux builds could not load CUDA and always ran on CPU. GPU acceleration needs the NVIDIA driver R580+, CUDA 13 and cuDNN 9.
- Linux packages no longer install the internal `gen_model_registry` tool in `/usr/bin`
- Max Quality's registered download size is now correct (~1.0 GB, was 173 MB), so its download progress is accurate when the server does not report a file size
- When a model runs out of GPU memory, that mode runs straight on CPU for the next 10 minutes instead of retrying the GPU on every image. On a 4 GB GPU this saves roughly 18 s per Max Quality image in a batch. Changing the execution provider or rerunning the benchmark tries the GPU again sooner.
- The app now checks that CUDA (Linux) or DirectML (Windows) actually works instead of assuming it from the GPU model. It runs a tiny test model once, in a separate process. Before, a missing CUDA library or an old driver made jobs silently run on CPU while the app still showed CUDA.
  - Settings lists only providers that passed and says what to fix for the others, such as "CUDA 13 libraries not found" or "cuDNN 9 is missing".
  - If the saved provider doesn't work, the title bar shows CPU and jobs run on CPU with a notice that says why.
  - The benchmark only times providers that passed, and re-checks them, so installing CUDA and re-running it picks up the change without a restart.

## [1.3.0] - 2026-09-28

### Added

- Paste copied image files or image pixels with Ctrl+V; multiple files enter the batch queue
- Expanded end-to-end coverage for queue, folder watch, and settings

### Fixed

- Single-image cancel can be retried if IPC cancel fails instead of wedging Process
- Output PNG and `config.json` writes go through a temp file then rename
- Malformed `config.json` is quarantined so the app still boots
- Queue runs record last-job timings in Settings
- Folder-watch auto-run no longer imports through a module cycle

### Removed

- Dead single-image `acceptDrop` path and unused generated `getModelById`

## [1.2.0] - 2026-08-12

English and Spanish UI localization.

### Added

- **i18n** — wire `i18next` / `react-i18next` across the UI; English and Spanish locale files
- Language follows the OS locale (`es*` → Spanish, otherwise English); document `lang` updates with language changes
- Spanish review page (`locale-review.html`) for checking translated strings

### Changed

- Error copy, finish notices, queue/overwrite dialogs, and settings/about UI use translation keys instead of hard-coded English

## [1.1.1] - 2026-08-04

Finish notices polish and folder-watch reliability on the 1.1 batch line.

### Added

- Dual-surface finish notices for queue batches and single-image Process: always show AppNotice; OS desktop toast when the main window is unfocused or minimized
- AppNotice auto-dismiss: info after 5s, warning after 8s (paused while hovered); errors stay until dismissed
- Prefer GPU→CPU fallback wording over a plain success summary when a job fell back mid-run

### Fixed

- Folder watch: detect rename-into-place and harden settle so late-arriving files are not missed

## [1.1.0] - 2026-08-02

Batch processing and settings polish on top of the 1.0 stable line.

### Added

- **Batch queue** — multi-image drop and serial processing with per-row progress, fail-continue, cancel that leaves remaining items pending, retry/clear, and keyboard Process/Cancel in queue mode
- **Open folder** — load a folder of images into the queue; outputs write under `{folder}-nobg/` (created on Process, not on open); directory drop and `Ctrl+Shift+O`
- **Folder watch** (optional) — top-level notify watch with settle delay and junk filters; auto-enqueue/process new images after the first manual Process; cancel pauses auto-run until Process again
- **Overwrite policy for batch** — one-shot Yes/No/Cancel dialog (Overwrite all / Skip existing / Cancel); sticky mid-run policy; watch auto-run overwrites without re-prompting
- **Warm ORT session across queue jobs** — successful runs keep the cached session for serial throughput; drop on OOM (all keys), other errors (one key), EP invalidate, or 120s idle TTL
- Settings panel redesign: theme segmented control, EP chips + mini benchmark, output path Browse/Reset (`clear_output_dir`), updates status card with version badge and status pills
- Hybrid quality rail (Balanced / Balanced+ / High / Max) with detail panel; Turbo/`u2netp` remains benchmark-only and is not a user-facing mode

### Changed

- File source UI: compact file block with mini actions and Watch toggle; queue drawer with status/action icons and animated expand/collapse
- Quit/leave confirmations when the queue has pending or running work; EP locked while a batch run is active

### Fixed

- Queue FIFO ordering, path-key dedup (Windows separators/case), and finish-toast suppression on cancel
- E2E mocks and specs for queue finish/failed UX, High mode segments, and multi-drop path_is_dir

## [1.0.0] - 2026-07-31

First stable release. Non-prerelease tags enable the in-app auto-updater (`/releases/latest`).

### Added

- **High** quality mode (`birefnet-general-lite`, MIT) — mid/high tier between Balanced+ and Max Quality; BiRefNet postprocess uses sigmoid then min-max
- Signed auto-updater via static `latest.json` on GitHub Releases (Settings → Check for updates; quiet check after launch)
- About & licenses panel in Settings: app/ORT versions, MIT notice, model license table, GitHub links; external links open in the system browser (including the NC license modal)
- Release and CI publish extra installers: Linux `.deb` / `.rpm` and Windows `.msi` (alongside AppImage + NSIS)

### Changed

- **High** mode uses [studioludens/birefnet-lite-512](https://huggingface.co/studioludens/birefnet-lite-512) (512×512 ONNX, ~183 MB) instead of rembg’s 1024 BiRefNet-general-lite, to reduce peak VRAM / OOM on constrained GPUs; download URL is pinned to a Hugging Face commit; legacy `birefnet-general-lite.onnx` cache files are purged on model list/download

### Fixed

- Windows MSI bundling with SemVer pre-release versions (e.g. `0.9.0-beta.1`) by setting a numeric `bundle.windows.wix.version` (stable `1.0.0` uses the app version directly)

## [0.9.0-beta.1] - 2026-07-20

### Added

- User-facing README with download/install steps, screenshots, keyboard shortcuts, and troubleshooting
- Screenshots under `docs/screenshots/` for the main window, quality modes, and before/after results
- User-visible error handling: structured `{code, message}` wire format, friendly copy, sticky notices, and download retry
- Keyboard shortcuts for core workflows (`Ctrl+O` open, `Ctrl+Enter` process, `Esc` cancel)
- NC license acknowledgment modal before downloading non-commercial (CC BY-NC) models
- GPU OOM → automatic CPU inference fallback with user notice
- Backend download cancellation with single-flight download slot
- Custom scrollbar styles using theme tokens
- Dev → main release workflow and CI/CD gating for production PRs
- Redesigned UI shell: custom titlebar, left rail, animated modals/mode options
- Theme picker and rebranded color palette/logo

### Fixed

- Windows downloads: partial/stalled files, atomic finalize, progress freezes, verify race
- Windows GPU detection via DXCore (aligned with DirectML adapter selection)
- Windows ORT/DirectML session leaks and OOM recovery
- Cached ORT session released after each inference run

### Changed

- Prefer Balanced+ as default quality mode with safe Turbo fallback
- Fit image previews by aspect ratio
- Rename project from yabr to SwiftMask

## [0.1.0] - 2026-07-12

### Added

- Initial SwiftMask desktop app (Tauri 2 + React + local ONNX inference)
- Quality modes: Turbo (bundled), Balanced, Balanced+, Max Quality
- GPU benchmark, model downloads with SHA-256 verification, compare slider export

[Unreleased]: https://github.com/camilopaezz/SwiftMask/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/camilopaezz/SwiftMask/compare/v1.1.1...v1.2.0
[1.1.1]: https://github.com/camilopaezz/SwiftMask/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/camilopaezz/SwiftMask/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/camilopaezz/SwiftMask/compare/v0.9.0-beta.1...v1.0.0
[0.9.0-beta.1]: https://github.com/camilopaezz/SwiftMask/compare/v0.1.0...v0.9.0-beta.1
[0.1.0]: https://github.com/camilopaezz/SwiftMask/releases/tag/v0.1.0
