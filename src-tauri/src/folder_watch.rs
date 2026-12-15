//! Optional top-level folder watch (create / rename-into-place, settled files).
//! 500ms size-stable settle, ignore temps/dotfiles/non-images.
//!
//! Event policy: start a settle task on:
//! - `EventKind::Create` (direct write / copy create)
//! - rename-into-place (`Modify(Name(To|Both|Any))`) — file managers and atomic
//!   save patterns use rename, which on Linux notify is **not** a Create
//!
//! We intentionally do not spawn on `Modify(Data)`, to avoid reprocessing and
//! unbounded settle tasks on write churn. Size growth for an already-settling
//! path is observed by the settle poll.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::event::{ModifyKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter, Manager};

use crate::error::AppError;

const SETTLE_MS: u64 = 500;
const POLL_MS: u64 = 100;
const EVENT_READY: &str = "folder:ready";

#[derive(Clone, serde::Serialize)]
struct FolderReadyPayload {
    path: String,
}

struct WatchInner {
    _watcher: RecommendedWatcher,
    stopped: Arc<AtomicBool>,
}

impl Drop for WatchInner {
    fn drop(&mut self) {
        // Replacing a watch must also cancel its pending file checks.
        self.stopped.store(true, Ordering::SeqCst);
    }
}

#[derive(Default)]
pub struct FolderWatchState {
    inner: Mutex<Option<WatchInner>>,
}

fn should_consider(path: &Path, folder: &Path) -> bool {
    path.parent() == Some(folder)
        && path.file_name().is_some_and(|n| n.to_str().is_some())
        && crate::image_ext::is_visible_image(path)
}

/// Events that indicate a new top-level path may have appeared.
fn is_arrival_event(kind: &EventKind) -> bool {
    match kind {
        EventKind::Create(_) | EventKind::Any => true,
        EventKind::Modify(ModifyKind::Name(mode)) => {
            matches!(mode, RenameMode::To | RenameMode::Both | RenameMode::Any)
        }
        _ => false,
    }
}

fn file_size(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|m| m.len())
}

/// Only announce a non-empty file after its size stays stable for 500 ms.
/// A new file may be empty until its writer starts streaming data.
async fn wait_for_file(path: &Path, stopped: &AtomicBool) -> bool {
    let mut last_size = file_size(path);
    let mut stable_since = Instant::now();
    let deadline = stable_since + Duration::from_secs(120);
    while Instant::now() < deadline && !stopped.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(POLL_MS)).await;
        let Some(size) = file_size(path) else {
            return false;
        };
        if last_size != Some(size) {
            last_size = Some(size);
            stable_since = Instant::now();
        } else if size > 0 && stable_since.elapsed() >= Duration::from_millis(SETTLE_MS) {
            return !stopped.load(Ordering::SeqCst);
        }
    }
    false
}

pub fn start_watch(app: AppHandle, folder: String) -> Result<(), AppError> {
    // Strip trailing separators so parent() of child paths matches the watched dir.
    let trimmed = folder.trim_end_matches(['/', '\\']);
    let folder_path = PathBuf::from(if trimmed.is_empty() { &folder } else { trimmed });
    if !folder_path.is_dir() {
        return Err(AppError::Dialog(format!("not a directory: {folder}")));
    }

    let state = app.state::<FolderWatchState>();
    let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    *guard = None;
    let stopped = Arc::new(AtomicBool::new(false));
    let stop_flag = stopped.clone();
    let settling = Arc::new(Mutex::new(HashSet::new()));
    let app_handle = app.clone();
    let folder_for_cb = folder_path.clone();
    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        let Ok(event) = res else {
            return;
        };
        if !is_arrival_event(&event.kind) {
            return;
        }
        for path in event.paths {
            if !should_consider(&path, &folder_for_cb) {
                continue;
            }
            if !settling
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(path.clone())
            {
                continue;
            }
            let app = app_handle.clone();
            let stopped = stop_flag.clone();
            let settling = settling.clone();
            tauri::async_runtime::spawn(async move {
                if wait_for_file(&path, &stopped).await {
                    let _ = app.emit(
                        EVENT_READY,
                        FolderReadyPayload {
                            path: path.to_string_lossy().into_owned(),
                        },
                    );
                }
                settling
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&path);
            });
        }
    })
    .map_err(|e| AppError::Dialog(format!("watch failed: {e}")))?;

    watcher
        .watch(&folder_path, RecursiveMode::NonRecursive)
        .map_err(|e| AppError::Dialog(format!("watch failed: {e}")))?;

    *guard = Some(WatchInner {
        _watcher: watcher,
        stopped,
    });
    Ok(())
}

pub fn stop_watch(app: &AppHandle) {
    if let Some(state) = app.try_state::<FolderWatchState>() {
        *state.inner.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, EventKind, ModifyKind, RenameMode};

    #[test]
    fn arrival_events_include_create_and_rename_into_place() {
        assert!(is_arrival_event(&EventKind::Create(CreateKind::File)));
        assert!(is_arrival_event(&EventKind::Create(CreateKind::Any)));
        assert!(is_arrival_event(&EventKind::Modify(ModifyKind::Name(
            RenameMode::To
        ))));
        assert!(is_arrival_event(&EventKind::Modify(ModifyKind::Name(
            RenameMode::Both
        ))));
        assert!(is_arrival_event(&EventKind::Modify(ModifyKind::Name(
            RenameMode::Any
        ))));
        assert!(is_arrival_event(&EventKind::Any));
    }

    #[test]
    fn arrival_events_exclude_data_modify_and_rename_from() {
        assert!(!is_arrival_event(&EventKind::Modify(ModifyKind::Data(
            notify::event::DataChange::Any
        ))));
        assert!(!is_arrival_event(&EventKind::Modify(ModifyKind::Name(
            RenameMode::From
        ))));
        assert!(!is_arrival_event(&EventKind::Access(
            notify::event::AccessKind::Close(notify::event::AccessMode::Write)
        )));
        assert!(!is_arrival_event(&EventKind::Remove(
            notify::event::RemoveKind::File
        )));
    }

    #[test]
    fn should_consider_top_level_images_only() {
        let folder = PathBuf::from("/tmp/watched");
        assert!(should_consider(&folder.join("shot.png"), &folder));
        assert!(should_consider(&folder.join("photo.JPEG"), &folder));
        assert!(!should_consider(
            &folder.join("nested").join("shot.png"),
            &folder
        ));
        assert!(!should_consider(&folder.join("notes.txt"), &folder));
        assert!(!should_consider(&folder.join(".hidden.png"), &folder));
        assert!(!should_consider(&folder.join("shot.png.tmp"), &folder));
        assert!(!should_consider(&folder.join("shot.crdownload"), &folder));
    }

    #[tokio::test]
    async fn empty_file_waits_for_data_and_stop_cancels_pending_checks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("new.png");
        std::fs::write(&path, []).unwrap();
        let stopped = AtomicBool::new(false);
        let pending = wait_for_file(&path, &stopped);
        tokio::pin!(pending);
        assert!(
            tokio::time::timeout(Duration::from_millis(650), &mut pending)
                .await
                .is_err()
        );
        std::fs::write(&path, b"data").unwrap();
        assert!(tokio::time::timeout(Duration::from_secs(5), pending)
            .await
            .unwrap());
        let stop = async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            stopped.store(true, Ordering::SeqCst);
        };
        let (ready, ()) = tokio::join!(wait_for_file(&path, &stopped), stop);
        assert!(!ready);
    }
}
