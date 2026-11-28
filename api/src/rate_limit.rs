use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(15 * 60);
const MAX_FAILURES: usize = 5;

#[derive(Clone)]
pub struct LoginLimiter {
    inner: Arc<Mutex<HashMap<String, Vec<Instant>>>>,
}

impl LoginLimiter {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn is_limited(&self, email: &str) -> bool {
        let mut map = self.lock();
        let now = Instant::now();
        let entries = map.entry(email.to_string()).or_default();
        entries.retain(|at| now.duration_since(*at) < WINDOW);
        entries.len() >= MAX_FAILURES
    }

    pub fn record_failure(&self, email: &str) {
        let mut map = self.lock();
        let now = Instant::now();
        let entries = map.entry(email.to_string()).or_default();
        entries.retain(|at| now.duration_since(*at) < WINDOW);
        entries.push(now);
    }

    pub fn reset(&self, email: &str) {
        self.lock().remove(email);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Vec<Instant>>> {
        self.inner.lock().unwrap_or_else(|poison| poison.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locks_after_five_failures_until_reset() {
        let limiter = LoginLimiter::new();
        let email = "ada@example.com";
        for _ in 0..4 {
            limiter.record_failure(email);
            assert!(!limiter.is_limited(email));
        }
        limiter.record_failure(email);
        assert!(limiter.is_limited(email));
        limiter.reset(email);
        assert!(!limiter.is_limited(email));
    }
}
