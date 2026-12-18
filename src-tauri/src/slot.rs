use crate::error::AppError;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tokio::sync::Notify;

/// One active operation. Downloads use (), inference uses the job id.
#[derive(Default)]
pub struct Slot<T> {
    active: Mutex<Option<T>>,
    cancel: AtomicBool,
    idle: Notify,
}

impl<T: Default> Slot<T> {
    pub fn new() -> Arc<Self> {
        Arc::default()
    }
}

impl<T> Slot<T> {
    pub(crate) fn active(&self) -> MutexGuard<'_, Option<T>> {
        self.active.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn acquire(&self, id: T, busy: AppError) -> Result<(), AppError> {
        let mut active = self.active();
        if active.is_some() {
            return Err(busy);
        }
        self.cancel.store(false, Ordering::SeqCst);
        *active = Some(id);
        Ok(())
    }

    pub fn release(&self) {
        *self.active() = None;
        self.idle.notify_waiters();
    }

    pub fn is_busy(&self) -> bool {
        self.active().is_some()
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }

    pub fn check_cancel(&self) -> Result<(), AppError> {
        if self.cancel.load(Ordering::SeqCst) {
            Err(AppError::Cancelled)
        } else {
            Ok(())
        }
    }

    pub async fn wait_until_idle(&self) {
        loop {
            // Subscribe before checking. notify_waiters does not store a permit.
            let notified = self.idle.notified();
            if !self.is_busy() {
                return;
            }
            notified.await;
        }
    }
}

pub struct SlotGuard<T>(pub Arc<Slot<T>>);

impl<T> Drop for SlotGuard<T> {
    fn drop(&mut self) {
        self.0.release();
    }
}

#[cfg(test)]
impl<T: Send + 'static> Slot<T> {
    pub(crate) async fn assert_release_wakes_waiter(self: &Arc<Self>, delay: std::time::Duration) {
        let state = self.clone();
        let waiter = tokio::spawn(async move { state.wait_until_idle().await });
        // Zero delay races registration against release to detect lost wakeups.
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
            assert!(!waiter.is_finished());
        }
        self.release();
        tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
            .await
            .expect("wait_until_idle hung")
            .expect("waiter panicked");
        assert!(!self.is_busy());
    }
}
