use crate::error::AppError;
pub use crate::slot::SlotGuard as DownloadSlotGuard;
pub type DownloadState = crate::slot::Slot<()>;

impl DownloadState {
    pub fn try_acquire(&self) -> Result<(), AppError> {
        self.acquire((), AppError::DownloadBusy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn second_acquire_rejects_while_busy() {
        let state = DownloadState::new();
        state.try_acquire().unwrap();
        let err = state.try_acquire().unwrap_err();
        assert!(err.to_string().contains("download already in progress"));
        state.release();
        state.try_acquire().unwrap();
    }

    #[tokio::test]
    async fn cancel_download_noop_when_idle() {
        let state = DownloadState::new();
        assert!(!state.is_busy());
        state.cancel();
        state.wait_until_idle().await;
    }

    #[tokio::test]
    async fn wait_until_idle_unblocks_on_release() {
        let state = DownloadState::new();
        state.try_acquire().unwrap();
        let s = state.clone();
        let waiter = tokio::spawn(async move {
            s.wait_until_idle().await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(!waiter.is_finished());
        state.release();
        waiter.await.unwrap();
    }

    /// Stress the subscribe-before-check pattern: immediate release must not hang.
    #[tokio::test]
    async fn wait_until_idle_no_lost_wakeup() {
        for _ in 0..200 {
            let state = DownloadState::new();
            state.try_acquire().unwrap();
            let s = state.clone();
            let waiter = tokio::spawn(async move {
                s.wait_until_idle().await;
            });
            // No artificial delay — maximize the race window with release.
            state.release();
            tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
                .await
                .expect("wait_until_idle hung (lost Notify wakeup)")
                .unwrap();
        }
    }
}
