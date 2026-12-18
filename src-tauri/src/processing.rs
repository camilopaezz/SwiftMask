use crate::error::AppError;
pub use crate::slot::SlotGuard as ProcessingSlotGuard;
pub type ProcessingState = crate::slot::Slot<String>;

impl ProcessingState {
    pub fn try_acquire(&self, job_id: &str) -> Result<(), AppError> {
        self.acquire(job_id.to_owned(), AppError::Busy)
    }

    /// Keep the lock until cancellation is armed so a stale request can't cancel the next job.
    pub fn cancel_job(&self, job_id: &str) -> bool {
        let active = self.active();
        if active.as_deref() != Some(job_id) {
            return false;
        }
        self.cancel();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn cancel_sets_and_acquire_clears_token() {
        let state = ProcessingState::new();
        assert!(state.check_cancel().is_ok());
        state.cancel();
        assert!(matches!(state.check_cancel(), Err(AppError::Cancelled)));
        state.try_acquire("job-a").unwrap();
        assert!(state.check_cancel().is_ok());
        state.release();
    }

    #[test]
    fn second_acquire_rejects_while_busy() {
        let state = ProcessingState::new();
        state.try_acquire("job-a").unwrap();
        assert!(state.is_busy());
        let err = state.try_acquire("job-b").unwrap_err();
        assert!(err.to_string().contains("already processing"), "got {err}");
        state.release();
        assert!(!state.is_busy());
        state.try_acquire("job-b").unwrap();
        state.release();
    }

    #[test]
    fn slot_guard_releases_on_drop() {
        let state = ProcessingState::new();
        state.try_acquire("job-a").unwrap();
        {
            let _guard = ProcessingSlotGuard(Arc::clone(&state));
            assert!(state.is_busy());
        }
        assert!(!state.is_busy());
    }

    #[test]
    fn cancel_job_ignores_stale_id() {
        let state = ProcessingState::new();
        state.try_acquire("job-new").unwrap();
        assert!(!state.cancel_job("job-old"));
        assert!(state.check_cancel().is_ok());
        assert!(state.cancel_job("job-new"));
        assert!(state.check_cancel().is_err());
        state.release();
    }

    #[test]
    fn release_then_acquire_preserves_new_job_identity() {
        let state = ProcessingState::new();
        state.try_acquire("job-old").unwrap();
        state.release();
        state.try_acquire("job-new").unwrap();
        let active = state.active().clone();
        assert_eq!(active.as_deref(), Some("job-new"));
        assert!(state.cancel_job("job-new"));
        assert!(!state.cancel_job("job-old"));
        state.release();
    }

    #[tokio::test]
    async fn wait_until_idle_unblocks_on_release() {
        let state = ProcessingState::new();
        state.try_acquire("job-a").unwrap();
        state
            .assert_release_wakes_waiter(std::time::Duration::from_millis(20))
            .await;
    }

    /// Stress the subscribe-before-check pattern: immediate release must not hang.
    #[tokio::test]
    async fn wait_until_idle_no_lost_wakeup() {
        for _ in 0..200 {
            let state = ProcessingState::new();
            state.try_acquire("job-a").unwrap();
            state
                .assert_release_wakes_waiter(std::time::Duration::ZERO)
                .await;
        }
    }

    /// Concurrent release + try_acquire must leave the new job's id active.
    #[tokio::test]
    async fn acquire_during_release_keeps_new_job_id() {
        for i in 0..200 {
            let state = ProcessingState::new();
            state.try_acquire("job-old").unwrap();
            let new_id = format!("job-new-{i}");
            let acquirer = std::thread::spawn({
                let s = Arc::clone(&state);
                let new_id = new_id.clone();
                move || {
                    while s.try_acquire(&new_id).is_err() {
                        std::hint::spin_loop();
                    }
                }
            });
            state.release();
            acquirer.join().expect("acquirer panicked");
            let active = state.active().clone();
            assert_eq!(
                active.as_deref(),
                Some(new_id.as_str()),
                "release clobbered newly acquired job id"
            );
            assert!(state.cancel_job(&new_id));
            state.release();
        }
    }
}
