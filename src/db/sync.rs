use super::*;

/// Synchronizes `list_v2.json` sources and resolves missing metadata via Yandex Music API.
struct SyncStatusGuard<'a> {
    status: &'a Arc<RwLock<SyncStatus>>,
}

impl Drop for SyncStatusGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut st) = self.status.write() {
            st.syncing = false;
        }
    }
}

pub fn sync_database(
    paths: &AppPaths,
    extra_urls: &[String],
    index: &Arc<RwLock<TrackIndex>>,
    status: &Arc<RwLock<SyncStatus>>,
    sync_cache: &Mutex<SyncCache>,
    force: bool,
    logger: &Logger,
) -> Result<(), SpotCensorError> {
    if let Ok(mut st) = status.write() {
        if st.syncing {
            return Ok(());
        }
        st.syncing = true;
        st.last_error = None;
    }
    let _guard = SyncStatusGuard { status };

    let res = sync_database_inner(paths, extra_urls, index, status, sync_cache, force, logger);

    if let Ok(mut st) = status.write() {
        st.syncing = false;
        if let Err(ref e) = res {
            st.last_error = Some(e.to_string());
        }
    }

    res
}

pub fn restore_index(paths: &AppPaths) -> (TrackIndex, SyncStatus) {
    let entries: Vec<TrackEntry> =
        load_json_or_default(&paths.db_cache_path.with_file_name("index-v1.json"));
    let count = entries.len();
    let status = SyncStatus {
        ready: count > 0,
        db_count: count,
        resolved_count: count,
        lyrics_count: entries.iter().filter(|e| e.lyrics_url.is_some()).count(),
        ..Default::default()
    };
    (TrackIndex::build(entries), status)
}

fn should_keep_previous_index(
    index_ready: bool,
    force: bool,
    sources_available: usize,
    sources_total: usize,
) -> bool {
    !force && index_ready && sources_available < sources_total
}

fn sync_database_inner(
    paths: &AppPaths,
    extra_urls: &[String],
    index: &Arc<RwLock<TrackIndex>>,
    status: &Arc<RwLock<SyncStatus>>,
    sync_cache: &Mutex<SyncCache>,
    force: bool,
    logger: &Logger,
) -> Result<(), SpotCensorError> {
    let agent = build_http_agent(25)?;
    let mut urls: Vec<String> = DEFAULT_LIST_URLS.iter().map(|s| (*s).to_string()).collect();
    for url in extra_urls {
        let trimmed = url.trim();
        if !trimmed.is_empty() && !urls.iter().any(|u| u == trimmed) {
            if is_safe_public_http_url(trimmed) {
                urls.push(trimmed.to_string());
            } else {
                logger.warn(crate::private_event!(
                    "Skipped unsafe extra_list_urls entry: {trimmed}"
                ));
            }
        }
    }

    let now_epoch = chrono::Utc::now().timestamp();
    let (prev_etags, prev_parsed, prev_latency, last_probe_epoch) = sync_cache
        .lock()
        .map(|sc| {
            (
                sc.etags.clone(),
                sc.parsed_by_url.clone(),
                sc.host_latency_ms.clone(),
                sc.last_probe_epoch,
            )
        })
        .unwrap_or_default();

    logger.info(crate::private_event!(
        "Fetching {} track list source(s)...",
        urls.len()
    ));

    let mut parsed_lists = Vec::new();
    let mut new_etags = HashMap::new();
    let mut new_parsed = HashMap::new();
    let mut any_changed = false;
    let mut last_fetch_err: Option<SpotCensorError> = None;

    for (idx, url) in urls.iter().enumerate() {
        let mut req_headers: Vec<(&str, &str)> = Vec::new();
        if !force {
            if let (Some(etag), Some(_)) = (prev_etags.get(url), prev_parsed.get(url)) {
                req_headers.push(("If-None-Match", etag.as_str()));
            }
        }

        if let Some((owner, repo, branch, _)) = parse_github_tree_url(url) {
            let api_url = format!(
                "https://api.github.com/repos/{owner}/{repo}/git/trees/{branch}?recursive=1"
            );
            let mut api_headers = vec![("Accept", "application/vnd.github+json")];
            if !force {
                if let (Some(etag), Some(_)) = (prev_etags.get(url), prev_parsed.get(url)) {
                    api_headers.push(("If-None-Match", etag.as_str()));
                }
            }
            if let Ok(resp) = safe_get(&agent, &api_url, &api_headers) {
                if resp.status() == 304 {
                    if let Some(cached_one) = prev_parsed.get(url).cloned() {
                        if let Some(etag) = prev_etags.get(url) {
                            new_etags.insert(url.clone(), etag.clone());
                        }
                        new_parsed.insert(url.clone(), cached_one.clone());
                        parsed_lists.push(cached_one);
                        continue;
                    }
                } else {
                    let api_etag = resp
                        .header("ETag")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    if let Ok(body) = resp.into_string() {
                        if let Ok((parsed_one, false)) = parse_github_tree_api(url, &body) {
                            logger.info(crate::private_event!(
                                "Source #{} ({}) loaded via GitHub API: {} tracks",
                                idx + 1,
                                url,
                                parsed_one.audio.len()
                            ));
                            if let Some(tag) = api_etag {
                                new_etags.insert(url.clone(), tag);
                            }
                            new_parsed.insert(url.clone(), parsed_one.clone());
                            any_changed = true;
                            parsed_lists.push(parsed_one);
                            continue;
                        }
                    }
                }
            }
        }

        match safe_get(&agent, url, &req_headers) {
            Ok(resp) if resp.status() == 304 => {
                if let Some(cached_one) = prev_parsed.get(url).cloned() {
                    if let Some(etag) = prev_etags.get(url) {
                        new_etags.insert(url.clone(), etag.clone());
                    }
                    new_parsed.insert(url.clone(), cached_one.clone());
                    parsed_lists.push(cached_one);
                }
            }
            Ok(resp) => {
                let etag = resp
                    .header("ETag")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let parsed_res = resp
                    .into_string()
                    .map_err(|e| SpotCensorError::Http(e.to_string()))
                    .and_then(|body| parse_source_for_url(url, &body));
                match parsed_res {
                    Ok(parsed_one) => {
                        logger.info(crate::private_event!(
                            "Source #{} ({}) loaded: {} tracks",
                            idx + 1,
                            url,
                            parsed_one.audio.len()
                        ));
                        if let Some(tag) = etag {
                            new_etags.insert(url.clone(), tag);
                        }
                        new_parsed.insert(url.clone(), parsed_one.clone());
                        any_changed = true;
                        parsed_lists.push(parsed_one);
                    }
                    Err(err) => {
                        logger.warn(crate::private_event!(
                            "Failed to load source #{} ({url}): {err}",
                            idx + 1
                        ));
                        if let Some(cached_one) = prev_parsed.get(url).cloned() {
                            if let Some(tag) = prev_etags.get(url) {
                                new_etags.insert(url.clone(), tag.clone());
                            }
                            new_parsed.insert(url.clone(), cached_one.clone());
                            parsed_lists.push(cached_one);
                        } else {
                            last_fetch_err = Some(err);
                        }
                    }
                }
            }
            Err(err) => {
                let http_err = SpotCensorError::Http(err.to_string());
                logger.warn(crate::private_event!(
                    "Failed to load source #{} ({url}): {http_err}",
                    idx + 1
                ));
                if let Some(cached_one) = prev_parsed.get(url).cloned() {
                    if let Some(tag) = prev_etags.get(url) {
                        new_etags.insert(url.clone(), tag.clone());
                    }
                    new_parsed.insert(url.clone(), cached_one.clone());
                    parsed_lists.push(cached_one);
                } else {
                    last_fetch_err = Some(http_err);
                }
            }
        }
    }

    if parsed_lists.is_empty() {
        return Err(last_fetch_err.unwrap_or_else(|| {
            SpotCensorError::Http("no database sources available".to_string())
        }));
    }

    // After a restart a failed source may have no per-source cache. Do not let a
    // partial merge replace the last usable index before every source is represented.
    let index_ready = status.read().is_ok_and(|value| value.ready);
    let partial_sources = new_parsed.len() < urls.len();
    if should_keep_previous_index(index_ready, force, new_parsed.len(), urls.len()) {
        if let Ok(mut cache) = sync_cache.lock() {
            cache.etags = new_etags;
            cache.parsed_by_url = new_parsed;
        }
        return Err(SpotCensorError::Http(
            "some database sources unavailable; kept the previous index".into(),
        ));
    }

    let need_probe = force || prev_latency.is_empty() || now_epoch - last_probe_epoch >= 3 * 3600;
    let already_ready = status
        .read()
        .is_ok_and(|s| s.ready && s.resolved_count == s.db_count);
    if !force && !any_changed && !need_probe && already_ready {
        if let Ok(mut sc) = sync_cache.lock() {
            sc.etags = new_etags;
            sc.parsed_by_url = new_parsed;
        }
        logger.info(crate::private_event!(
            "DB sync: all {} source(s) unchanged (304 Not Modified).",
            parsed_lists.len()
        ));
        return Ok(());
    }

    let (host_latency, probe_epoch) = if need_probe {
        (probe_host_latencies(&parsed_lists, logger), now_epoch)
    } else {
        (prev_latency, last_probe_epoch)
    };
    if let Ok(mut sc) = sync_cache.lock() {
        sc.etags = new_etags;
        sc.parsed_by_url = new_parsed;
        sc.host_latency_ms = host_latency.clone();
        sc.last_probe_epoch = probe_epoch;
    }

    let parsed = merge_parsed_lists_with_latency(parsed_lists, &host_latency);
    let db_count = parsed.audio.len();
    let lyrics_count = parsed.lyrics_urls.len();
    let mut cache: HashMap<String, CachedTrackMeta> = load_json_or_default(&paths.db_cache_path);

    // Build an immediate index from embedded + cached metadata so matching works while missing IDs resolve.
    let initial_entries = build_entries(
        &parsed.audio,
        &parsed.embedded_meta,
        &cache,
        &parsed.lyrics_urls,
    );
    let initial_resolved = initial_entries.len();
    if initial_resolved > 0 {
        if let Ok(mut idx) = index.write() {
            *idx = TrackIndex::build(initial_entries);
        }
        if let Ok(mut st) = status.write() {
            st.db_count = db_count;
            st.resolved_count = initial_resolved;
            st.lyrics_count = lyrics_count;
            st.generation = st.generation.wrapping_add(1);
            st.ready = initial_resolved > 0;
        }
    }
    // Collect real YM IDs missing from both embedded metadata and local cache.
    let missing_ids: Vec<String> = parsed
        .audio
        .iter()
        .filter(|a| !parsed.embedded_meta.contains_key(&a.ym_id) && !cache.contains_key(&a.ym_id))
        .map(|a| a.ym_id.clone())
        .collect();

    if !missing_ids.is_empty() {
        logger.info(crate::private_event!(
            "Resolving {} track metadata entries via Yandex Music API...",
            missing_ids.len()
        ));

        let mut updated_batches = 0usize;
        for chunk in missing_ids.chunks(YM_BATCH_SIZE) {
            let refs: Vec<&str> = chunk.iter().map(String::as_str).collect();
            match fetch_ym_batch(&agent, &refs) {
                Ok(tracks) => {
                    for t in tracks {
                        let Some(tid) = value_to_string(&t.id) else {
                            continue;
                        };
                        let Some(raw_title) = t
                            .title
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let artists: Vec<String> = t
                            .artists
                            .into_iter()
                            .filter_map(|a| a.name)
                            .map(|n| n.trim().to_string())
                            .filter(|n| !n.is_empty())
                            .collect();
                        if artists.is_empty() {
                            continue;
                        }
                        let title = match t
                            .version
                            .as_deref()
                            .map(str::trim)
                            .filter(|v| !v.is_empty())
                        {
                            Some(v) => format!("{raw_title} ({v})"),
                            None => raw_title,
                        };
                        let first_album = t.albums.into_iter().next();
                        let album = first_album
                            .as_ref()
                            .and_then(|a| a.title.as_deref())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        cache.insert(
                            tid,
                            CachedTrackMeta {
                                title,
                                artists,
                                album,
                                duration_ms: t.duration_ms,
                            },
                        );
                    }
                    updated_batches += 1;
                    if updated_batches.is_multiple_of(5) {
                        let _ = save_json_atomic(&paths.db_cache_path, &cache);
                    }
                }
                Err(e) => {
                    logger.warn(crate::private_event!("YM batch resolve error: {e}"));
                }
            }
            thread::sleep(Duration::from_millis(80));
        }

        if let Err(e) = save_json_atomic(&paths.db_cache_path, &cache) {
            logger.warn(crate::private_event!("Failed to save db_cache.json: {e}"));
        }
    }

    let final_entries = build_entries(
        &parsed.audio,
        &parsed.embedded_meta,
        &cache,
        &parsed.lyrics_urls,
    );
    let resolved_count = final_entries.len();
    if resolved_count == 0 {
        return Err(SpotCensorError::Http(
            "no resolved entries, keeping previous index".into(),
        ));
    }
    if let Err(e) = save_json_atomic(
        &paths.db_cache_path.with_file_name("index-v1.json"),
        &final_entries,
    ) {
        logger.warn(crate::private_event!("Cannot persist offline index: {e}"));
    }
    if let Ok(mut idx) = index.write() {
        *idx = TrackIndex::build(final_entries);
    }
    if let Ok(mut st) = status.write() {
        st.db_count = db_count;
        st.resolved_count = resolved_count;
        st.lyrics_count = lyrics_count;
        st.generation = st.generation.wrapping_add(1);
        st.ready = resolved_count > 0;
        if partial_sources {
            st.last_error = Some(
                "Часть источников недоступна; база обновлена частично".to_string(),
            );
        }
    }

    logger.info(crate::private_event!(
        "DB sync complete: {resolved_count}/{db_count} tracks indexed."
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::should_keep_previous_index;

    #[test]
    fn keeps_an_existing_index_when_any_source_is_missing() {
        assert!(should_keep_previous_index(true, false, 4, 5));
        assert!(!should_keep_previous_index(true, true, 4, 5));
        assert!(!should_keep_previous_index(true, false, 5, 5));
        assert!(!should_keep_previous_index(false, false, 4, 5));
    }
}
