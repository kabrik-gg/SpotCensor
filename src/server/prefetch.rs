use super::*;

const PREFETCH_WORKERS: usize = 1;
const PREFETCH_MAX_QUEUE: usize = 24;
const PREFETCH_FAIL_COOLDOWN: Duration = Duration::from_secs(15 * 60);

pub(super) struct PrefetchJob {
    pub(super) uri: String,
    pub(super) entry: TrackEntry,
    pub(super) title: String,
    pub(super) artists: Vec<String>,
    pub(super) album: Option<String>,
    pub(super) tag_suffix: bool,
}

#[derive(Default)]
struct PrefetchQueue {
    jobs: VecDeque<PrefetchJob>,
    queued_ids: HashSet<String>,
    failed_until: HashMap<String, Instant>,
}

pub(super) struct PrefetchPool {
    inner: Mutex<PrefetchQueue>,
    notify: Condvar,
}

impl PrefetchPool {
    pub(super) fn spawn(state: Arc<AppState>) -> Arc<Self> {
        let pool = Arc::new(Self {
            inner: Mutex::new(PrefetchQueue::default()),
            notify: Condvar::new(),
        });

        for _ in 0..PREFETCH_WORKERS {
            let p = Arc::clone(&pool);
            let st = Arc::clone(&state);
            thread::spawn(move || p.worker_loop(&st));
        }

        pool
    }

    pub(super) fn enqueue(&self, job: PrefetchJob) -> bool {
        let Ok(mut q) = self.inner.lock() else {
            return false;
        };
        let now = Instant::now();
        q.failed_until.retain(|_, &mut until| until > now);
        if q.failed_until
            .get(&job.entry.ym_id)
            .is_some_and(|&until| until > now)
        {
            return false;
        }
        if q.jobs.len() >= PREFETCH_MAX_QUEUE || !q.queued_ids.insert(job.entry.ym_id.clone()) {
            return false;
        }
        q.jobs.push_back(job);
        self.notify.notify_one();
        true
    }

    fn worker_loop(&self, state: &AppState) {
        loop {
            let job = {
                let Ok(mut q) = self.inner.lock() else {
                    return;
                };
                while q.jobs.is_empty() {
                    q = match self.notify.wait(q) {
                        Ok(g) => g,
                        Err(_) => return,
                    };
                }
                q.jobs.pop_front()
            };

            let Some(job) = job else {
                continue;
            };

            struct QueuedIdGuard<'a> {
                pool: &'a PrefetchPool,
                ym_id: String,
            }
            impl Drop for QueuedIdGuard<'_> {
                fn drop(&mut self) {
                    if let Ok(mut q) = self.pool.inner.lock() {
                        q.queued_ids.remove(&self.ym_id);
                    }
                }
            }
            let _queued_guard = QueuedIdGuard {
                pool: self,
                ym_id: job.entry.ym_id.clone(),
            };

            let run_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                // Yield bandwidth to active user-triggered downloads (up to 20s).
                let mut waited_ms = 0u64;
                while state.downloader.has_active_foreground() && waited_ms < 20_000 {
                    thread::sleep(Duration::from_millis(50));
                    waited_ms += 50;
                }

                if !state.is_enabled()
                    || !state.network_setting_enabled(crate::state::NetworkSetting::Prefetch)
                    || state.is_ignored(&job.uri)
                    || state.get_custom_file(&job.uri).is_some()
                {
                    return;
                }
                let req = TagRequest {
                    spotify_title: &job.title,
                    spotify_artists: &job.artists,
                    spotify_album: job.album.as_deref(),
                    tag_suffix: job.tag_suffix,
                };
                match state
                    .downloader
                    .prepare_background(&job.entry, &req, &state.logger)
                {
                    Ok(prep) => {
                        if let Ok(mut q) = self.inner.lock() {
                            q.failed_until.remove(&job.entry.ym_id);
                        }
                        if !prep.already_cached {
                            state
                                .downloader
                                .enforce_cache_limit(state.max_cache_mb(), &state.logger);
                        }
                        if let Some(lrc_url) = job.entry.lyrics_url.as_deref() {
                            let _ = state.lyrics.fetch_or_cached(
                                &job.entry.ym_id,
                                lrc_url,
                                &state.logger,
                            );
                        }
                    }
                    Err(err) => {
                        if !err.to_string().contains("cancelled") {
                            if let Ok(mut q) = self.inner.lock() {
                                q.failed_until.insert(
                                    job.entry.ym_id.clone(),
                                    Instant::now() + PREFETCH_FAIL_COOLDOWN,
                                );
                            }
                            state
                                .logger
                                .warn(crate::private_event!("Prefetch failed for {}: {err}", job.entry.ym_id));
                        }
                    }
                }
            }));
            if run_res.is_err() {
                state
                    .logger
                    .error(crate::private_event!("Prefetch worker panicked on {}", job.entry.ym_id));
            }
        }
    }
}
