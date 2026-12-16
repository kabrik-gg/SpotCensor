(function SpotCensorExtension() {
    "use strict";

    const API_BASE = "http://127.0.0.1:41957";
    const STATUS_POLL_MS = 15000;
    const LOCAL_FIND_TIMEOUT_MS = 10000;

    let daemonOnline = false;
    let offlineNotified = false;
    let enabled = true;
    let quietMode = false;
    let tracksDir = "";
    let folderEnsuredFor = "";
    let currentOpId = 0;
    let lastHandledUri = "";
    let lastHandledAt = 0;
    let lastSeenUri = "";
    let lastSwappedOrigUri = "";
    let lastSwappedLocalUri = "";
    let lastBackIntentAt = 0;
    let tempBypassUri = "";
    let tempBypassUntil = 0;

    function notify(message, isError = false) {
        if (isError) {
            Spicetify.showNotification(message, true);
        } else if (!quietMode) {
            Spicetify.showNotification(message);
        }
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function normalizeText(str) {
        return String(str || "")
            .toLowerCase()
            .replace(/ё/g, "е")
            .replace(/['’`ʼ]/g, "")
            .replace(/[^\p{L}\p{N}]+/gu, " ")
            .trim()
            .replace(/\s+/g, " ");
    }

    function normalizePath(p) {
        return String(p || "")
            .replace(/\//g, "\\")
            .replace(/\\+$/, "")
            .toLowerCase();
    }

    async function apiGet(path) {
        const res = await fetch(`${API_BASE}${path}`, {
            method: "GET",
            headers: { "X-SpotCensor-Client": "1" },
            cache: "no-store",
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return res.json();
    }

    async function apiPost(path, payload) {
        const res = await fetch(`${API_BASE}${path}`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-SpotCensor-Client": "1",
            },
            body: JSON.stringify(payload || {}),
            cache: "no-store",
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return res.json();
    }

    function extLog(level, message) {
        if (!daemonOnline) return;
        void apiPost("/api/log", { level, message }).catch(() => {});
    }

    async function fetchStatus() {
        try {
            const st = await apiGet("/api/status");
            daemonOnline = true;
            offlineNotified = false;
            enabled = Boolean(st.enabled);
            quietMode = Boolean(st.quietMode);
            if (st.tracksDir) {
                tracksDir = st.tracksDir;
            }
            return st;
        } catch (_) {
            daemonOnline = false;
            return null;
        }
    }

    async function ensureLocalFilesReady(targetDir) {
        const LocalFilesAPI = Spicetify.Platform && Spicetify.Platform.LocalFilesAPI;
        if (!LocalFilesAPI || !targetDir) {
            return;
        }

        if (typeof LocalFilesAPI.getIsEnabled === "function" && !LocalFilesAPI.getIsEnabled()) {
            if (typeof LocalFilesAPI.setIsEnabled === "function") {
                LocalFilesAPI.setIsEnabled(true);
                await sleep(250);
            }
        }

        const normTarget = normalizePath(targetDir);
        if (folderEnsuredFor === normTarget) {
            return;
        }

        if (typeof LocalFilesAPI.getSources === "function" && typeof LocalFilesAPI.addFolder === "function") {
            const sources = await LocalFilesAPI.getSources();
            const folders = Array.isArray(sources && sources.folders) ? sources.folders : [];
            const exists = folders.some((f) => normalizePath(f && f.path) === normTarget);
            if (!exists) {
                await LocalFilesAPI.addFolder({ path: targetDir });
                await sleep(300);
            }
            folderEnsuredFor = normTarget;
        }
    }

    function matchesLocalTrack(track, localTitle, localArtist) {
        if (!track || !track.uri || !track.uri.startsWith("spotify:local:")) {
            return false;
        }
        const tName = normalizeText(track.name);
        const targetTitle = normalizeText(localTitle);
        if (!tName || !targetTitle || tName !== targetTitle) {
            return false;
        }

        const targetArtists = normalizeText(localArtist);
        if (!targetArtists) {
            return true;
        }
        const trackArtists = Array.isArray(track.artists)
            ? track.artists.map((a) => normalizeText(a && a.name)).filter(Boolean)
            : [];

        if (trackArtists.length === 0) {
            return true;
        }
        return trackArtists.some((a) => targetArtists.includes(a) || a.includes(targetArtists));
    }

    function isPlayableLocalTrack(track) {
        if (!track || typeof track !== "object") return false;
        const uri = String(track.uri || "");
        if (!uri || uri.endsWith(":-1")) {
            return false;
        }
        const durMs = track.duration && track.duration.milliseconds;
        if (durMs !== undefined && durMs !== null && Number(durMs) <= 0) {
            return false;
        }
        return true;
    }

    async function findLocalTrack(localTitle, localArtist) {
        const LocalFilesAPI = Spicetify.Platform && Spicetify.Platform.LocalFilesAPI;
        if (!LocalFilesAPI || typeof LocalFilesAPI.getTracks !== "function") {
            return null;
        }
        const tracks = await LocalFilesAPI.getTracks();
        if (!Array.isArray(tracks)) {
            return null;
        }
        const candidates = tracks.filter((t) => matchesLocalTrack(t, localTitle, localArtist));
        if (candidates.length === 0) {
            return null;
        }
        const playable = candidates.filter(isPlayableLocalTrack);
        if (playable.length === 0) {
            extLog("warn", `Local track indexed with invalid duration (-1), skipping swap for "${localTitle}"`);
            return null;
        }
        if (String(localTitle || "").trim().endsWith("(*)")) {
            const preferred = playable.find((t) => String(t.name || "").trim().endsWith("(*)"));
            if (preferred) {
                return preferred;
            }
        }
        return playable[0];
    }

    async function forceLocalRescan(targetDir) {
        const LocalFilesAPI = Spicetify.Platform && Spicetify.Platform.LocalFilesAPI;
        if (!LocalFilesAPI || !targetDir) {
            return;
        }
        if (typeof LocalFilesAPI.removeFolder === "function" && typeof LocalFilesAPI.addFolder === "function") {
            try {
                await LocalFilesAPI.removeFolder({ path: targetDir });
                await sleep(100);
            } catch (_) {}
            try {
                await LocalFilesAPI.addFolder({ path: targetDir });
                extLog("info", "Triggered Local Files rescan");
            } catch (err) {
                extLog("warn", `Local Files rescan addFolder failed: ${err && err.message}`);
            }
        }
    }

    async function waitForLocalTrack(localTitle, localArtist, timeoutMs = LOCAL_FIND_TIMEOUT_MS) {
        const immediate = await findLocalTrack(localTitle, localArtist);
        if (immediate) {
            return immediate;
        }

        const LocalFilesAPI = Spicetify.Platform && Spicetify.Platform.LocalFilesAPI;
        const events = LocalFilesAPI && typeof LocalFilesAPI.getEvents === "function"
            ? LocalFilesAPI.getEvents()
            : null;

        return new Promise((resolve) => {
            let done = false;
            let unsub = null;
            let timer = null;
            let rescanTimer = null;
            let poller = null;

            const finish = (found) => {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                if (rescanTimer) clearTimeout(rescanTimer);
                if (poller) clearInterval(poller);
                if (typeof unsub === "function") {
                    try { unsub(); } catch (_) {}
                }
                resolve(found);
            };

            const check = async () => {
                try {
                    const found = await findLocalTrack(localTitle, localArtist);
                    if (found) finish(found);
                } catch (_) {}
            };

            if (events && typeof events.addListener === "function") {
                try {
                    unsub = events.addListener("update", () => {
                        void check();
                    });
                } catch (_) {}
            }

            poller = setInterval(() => {
                void check();
            }, 100);

            rescanTimer = setTimeout(() => {
                if (!done && tracksDir) {
                    void forceLocalRescan(tracksDir);
                }
            }, 600);

            timer = setTimeout(() => finish(null), timeoutMs);
        });
    }

    async function waitForTrackUri(expectedUri, maxWaitMs = 600) {
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
            const curUri = Spicetify.Player.data && Spicetify.Player.data.item && Spicetify.Player.data.item.uri;
            if (curUri === expectedUri) {
                return true;
            }
            await sleep(40);
        }
        const curUri = Spicetify.Player.data && Spicetify.Player.data.item && Spicetify.Player.data.item.uri;
        return curUri === expectedUri;
    }

    function isRealTrackUri(uri) {
        return typeof uri === "string" && (uri.startsWith("spotify:track:") || uri.startsWith("spotify:local:"));
    }

    function findFirstRealQueueItem(items) {
        if (!Array.isArray(items)) return null;
        for (const raw of items) {
            const t = raw && (raw.contextTrack || raw);
            if (t && isRealTrackUri(t.uri)) {
                return t;
            }
        }
        return null;
    }

    function getCurrentPlayingUri() {
        const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        return (item && (item.uri || (item.contextTrack && item.contextTrack.uri))) || "";
    }

    async function swapToLocalTrack(localUri) {
        const PlayerAPI = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
        const beforeTarget = findFirstRealQueueItem(
            Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks) ? Spicetify.Queue.nextTracks : null
        );

        // 1. Preferred: insert directly before next real queued track and skip, preserving album/playlist context.
        if (PlayerAPI && typeof PlayerAPI.insertIntoQueue === "function" && beforeTarget && beforeTarget.uri) {
            try {
                await PlayerAPI.insertIntoQueue([{ uri: localUri }], { before: beforeTarget });
                if (typeof PlayerAPI.skipToNext === "function") {
                    await PlayerAPI.skipToNext();
                } else {
                    Spicetify.Player.next();
                }
                if (await waitForTrackUri(localUri, 1200)) {
                    return true;
                }
                const nowHead = findFirstRealQueueItem(
                    Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks) ? Spicetify.Queue.nextTracks : null
                );
                if (nowHead && nowHead.uri === localUri) {
                    if (typeof PlayerAPI.skipToNext === "function") {
                        await PlayerAPI.skipToNext();
                    } else {
                        Spicetify.Player.next();
                    }
                    if (await waitForTrackUri(localUri, 600)) {
                        return true;
                    }
                }
            } catch (_) {}
        }

        // 2. Secondary: standard Spicetify queue insertion + next() ONLY when no existing queue would be skipped over.
        if (!beforeTarget && typeof Spicetify.addToQueue === "function") {
            try {
                await Spicetify.addToQueue([{ uri: localUri }]);
                Spicetify.Player.next();
                if (await waitForTrackUri(localUri, 1000)) {
                    return true;
                }
            } catch (_) {}
        }

        // 3. Play within local-files context (works reliably when switching from Search).
        if (PlayerAPI && typeof PlayerAPI.play === "function") {
            try {
                await PlayerAPI.play({ uri: "spotify:local-files" }, {}, { skipTo: { uri: localUri } });
                if (await waitForTrackUri(localUri, 800)) {
                    return true;
                }
            } catch (_) {}
        }

        // 4. Final fallback: play local URI directly.
        if (typeof Spicetify.Player.playUri === "function") {
            await Spicetify.Player.playUri(localUri);
            return waitForTrackUri(localUri, 600);
        }
        return false;
    }

    function extractTrackMeta(item) {
        if (!item) return null;
        const track = item.contextTrack || item;
        const uri = track.uri || "";
        if (!uri.startsWith("spotify:track:")) {
            return null;
        }
        const meta = track.metadata || {};
        const title = track.name || meta.title || "";
        let artists = [];
        if (Array.isArray(track.artists) && track.artists.length > 0) {
            artists = track.artists.map((a) => a && a.name).filter(Boolean);
        } else if (meta.artist_name) {
            artists = [meta.artist_name];
        }
        const album = (track.album && track.album.name) || meta.album_title || null;
        const durationMs =
            (track.duration && track.duration.milliseconds) ||
            (meta.duration ? Number(mdDurationOrMeta(meta)) : null);
        const isExplicit =
            track.isExplicit === true ||
            track.explicit === true ||
            meta.is_explicit === "true" ||
            meta.is_explicit === true;

        if (!title || artists.length === 0) {
            return null;
        }
        return { uri, title, artists, album, durationMs, isExplicit };
    }

    function mdDurationOrMeta(meta) {
        return meta && meta.duration ? meta.duration : 0;
    }

    const PREWARM_TTL_MS = 30000;
    const prewarmedKeys = new Map();

    function parseDurationMs(text) {
        const parts = String(text || "").trim().split(":").map(Number);
        if (parts.some((n) => !Number.isFinite(n) || n < 0)) {
            return null;
        }
        if (parts.length === 2) {
            return (parts[0] * 60 + parts[1]) * 1000;
        }
        if (parts.length === 3) {
            return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
        }
        return null;
    }

    function extractTracklistRowMeta(rowEl) {
        if (!rowEl || typeof rowEl.querySelector !== "function") return null;
        const titleEl = rowEl.querySelector('[data-testid="internal-track-link"], a[href*="/track/"]');
        const title = titleEl && titleEl.textContent ? titleEl.textContent.trim() : "";
        if (!title) return null;

        const artistSet = new Set();
        const artistEls = rowEl.querySelectorAll('a[href*="/artist/"]');
        for (const el of artistEls) {
            const name = el && el.textContent ? el.textContent.trim() : "";
            if (name) artistSet.add(name);
        }
        const artists = Array.from(artistSet);
        if (artists.length === 0) return null;

        let durationMs = null;
        const timeNodes = rowEl.querySelectorAll("div, span");
        for (const node of timeNodes) {
            if (node.children && node.children.length > 0) continue;
            const txt = node.textContent ? node.textContent.trim() : "";
            if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt)) {
                durationMs = parseDurationMs(txt);
                break;
            }
        }

        return { uri: "", title, artists, album: null, durationMs };
    }

    async function sendPrefetchBatch(items) {
        if (!daemonOnline || !enabled || !Array.isArray(items) || items.length === 0) {
            return;
        }
        const now = Date.now();
        const fresh = [];
        for (const item of items) {
            if (!item || !item.title || !Array.isArray(item.artists) || item.artists.length === 0) {
                continue;
            }
            const key = `${normalizeText(item.artists.join(", "))}|${normalizeText(item.title)}`;
            const prevAt = prewarmedKeys.get(key);
            if (prevAt && now - prevAt < PREWARM_TTL_MS) {
                continue;
            }
            if (prewarmedKeys.size >= 200) {
                const oldestKey = prewarmedKeys.keys().next().value;
                prewarmedKeys.delete(oldestKey);
            }
            prewarmedKeys.set(key, now);
            fresh.push(item);
            if (fresh.length >= 8) break;
        }
        if (fresh.length > 0) {
            try {
                await apiPost("/api/prefetch", { tracks: fresh });
            } catch (_) {}
        }
    }

    async function prefetchUpcoming() {
        if (!daemonOnline || !enabled) return;
        const nextTracks = Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks)
            ? Spicetify.Queue.nextTracks
            : [];
        const batch = [];
        for (const item of nextTracks) {
            const meta = extractTrackMeta(item);
            if (meta) {
                batch.push(meta);
                if (batch.length >= 6) break;
            }
        }
        if (batch.length > 0) {
            await sendPrefetchBatch(batch);
        }
    }

    function prefetchVisibleTracklist() {
        if (!daemonOnline || !enabled) return;
        const loc = Spicetify.Platform && Spicetify.Platform.History && Spicetify.Platform.History.location;
        const path = (loc && loc.pathname) || (window.location && window.location.pathname) || "";
        if (
            !path.startsWith("/playlist/") &&
            !path.startsWith("/album/") &&
            !path.startsWith("/collection/tracks") &&
            !path.startsWith("/artist/")
        ) {
            return;
        }
        const rows = document.querySelectorAll('[data-testid="tracklist-row"]');
        const batch = [];
        for (const row of rows) {
            const meta = extractTracklistRowMeta(row);
            if (meta) {
                batch.push(meta);
                if (batch.length >= 8) break;
            }
        }
        if (batch.length > 0) {
            void sendPrefetchBatch(batch);
        }
    }

    async function onSongChange() {
        const opId = ++currentOpId;
        const currentItem = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        const curRawUri = (currentItem && (currentItem.uri || (currentItem.contextTrack && currentItem.contextTrack.uri))) || "";
        const prevSeenUri = lastSeenUri;
        if (curRawUri) {
            lastSeenUri = curRawUri;
            if (curRawUri !== prevSeenUri && curRawUri !== installingReplacementUri && isRealTrackUri(curRawUri)) {
                unavailableRecoveryOpId += 1;
            }
        }
        scheduleCoverArtSync();
        void syncLocalLikeButton();

        const meta = extractTrackMeta(currentItem);
        if (!meta) {
            return;
        }

        const origCoverUrl = extractCoverUrl(currentItem);
        if (origCoverUrl) {
            rememberOriginalCoverUrl("", meta.title, meta.artists.join(", "), origCoverUrl);
        }

        const now = Date.now();
        if (meta.uri === tempBypassUri && now < tempBypassUntil) {
            return;
        }

        const waveActive =
            typeof window.__spotcensorWaveActive === "function" &&
            window.__spotcensorWaveActive();
        if (!waveActive && prevSeenUri === lastSwappedLocalUri && meta.uri === lastSwappedOrigUri) {
            const qNext = findFirstRealQueueItem(
                Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks) ? Spicetify.Queue.nextTracks : null
            );
            const qNextUri = (qNext && qNext.uri) || "";
            if (now - lastBackIntentAt < 1800 || qNextUri === lastSwappedLocalUri) {
                lastSwappedOrigUri = "";
                lastSwappedLocalUri = "";
                extLog("info", "Skipped back past censored stub");
                const PlayerAPI = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
                if (PlayerAPI && typeof PlayerAPI.skipToPrevious === "function") {
                    await PlayerAPI.skipToPrevious();
                } else if (typeof Spicetify.Player.back === "function") {
                    Spicetify.Player.back();
                }
                return;
            }
        }

        if (meta.uri === lastHandledUri && now - lastHandledAt < 3000) {
            return;
        }

        if (!daemonOnline) {
            await fetchStatus();
        }
        if (opId !== currentOpId) return;
        if (!daemonOnline) {
            if (!offlineNotified) {
                offlineNotified = true;
                Spicetify.showNotification("SpotCensor: служба не запущена — запустите SpotCensor.exe", true);
            }
            return;
        }
        if (!enabled) {
            return;
        }

        const isStillCurrent = () =>
            opId === currentOpId && getCurrentPlayingUri() === meta.uri;
        if (!isStillCurrent()) return;

        void prefetchUpcoming();

        let matchRes;
        try {
            matchRes = await apiPost("/api/match", meta);
        } catch (err) {
            if (err instanceof TypeError) {
                daemonOnline = false;
            }
            return;
        }

        if (!isStillCurrent()) return;
        if (!matchRes || matchRes.ignored) {
            return;
        }
        if (!matchRes.matched) {
            const censorSignal = detectExplicitCensorSignal(meta);
            if (!censorSignal.isCensored) {
                return;
            }
            const nowMissAt = Date.now();
            const prevMissAt = scAutoMissCache.get(meta.uri);
            if (prevMissAt && nowMissAt - prevMissAt < SC_AUTO_MISS_TTL_MS) {
                return;
            }
            const candidate = {
                uri: meta.uri,
                title: meta.title,
                artist: meta.artists.join(", "),
                album: meta.album || "",
                durationMs: meta.durationMs || 0,
                coverUrl: origCoverUrl || "",
            };

            const explicitRelink = await findSpotifyRelinkTrack(candidate, { requireExplicit: true });
            if (explicitRelink && isStillCurrent()) {
                if (typeof window.__spotcensorWaveRegisterReplacement === "function") {
                    try {
                        window.__spotcensorWaveRegisterReplacement(meta.uri, explicitRelink.uri);
                    } catch (_) {}
                }
                markResolvedExplicit(explicitRelink.uri);
                tempBypassUri = explicitRelink.uri;
                tempBypassUntil = Date.now() + 15000;
                const label = formatTrackLabel(explicitRelink) || formatTrackLabel(candidate);
                extLog(
                    "info",
                    `Auto-relinked censored track (${censorSignal.reason}) to explicit Spotify version: ${label} (${meta.uri} -> ${explicitRelink.uri})`
                );
                const ok = await playReplacementTrackUri(explicitRelink.uri);
                if (ok) {
                    notify(`SpotCensor: включена explicit-версия (${label})`);
                    return;
                }
            }

            if (!isStillCurrent()) return;
            notify("SpotCensor: ищу оригинал без цензуры (SoundCloud)...");
            const scRes = await tryRecoverViaSoundCloud(candidate, isStillCurrent, false);
            if (scRes.ok) {
                lastSwappedOrigUri = meta.uri;
                lastSwappedLocalUri = getCurrentPlayingUri();
                const label = formatTrackLabel(candidate) || (scRes.res && scRes.res.scTitle) || meta.title;
                notify(`SpotCensor: заменено оригиналом с SoundCloud (${label})`);
                if (scRes.res && scRes.res.ymId) {
                    void apiPost("/api/record", {
                        uri: meta.uri,
                        title: meta.title,
                        artist: meta.artists.join(", "),
                        ymId: scRes.res.ymId,
                    }).catch(() => {});
                }
            } else if (isStillCurrent()) {
                if (scAutoMissCache.size >= 500) {
                    const oldest = scAutoMissCache.keys().next().value;
                    scAutoMissCache.delete(oldest);
                }
                scAutoMissCache.set(meta.uri, Date.now());
            }
            return;
        }

        const wasPlaying = Spicetify.Player.isPlaying();
        if (!matchRes.alreadyCached) {
            notify("SpotCensor: загружаю оригинал...");
            if (wasPlaying) {
                Spicetify.Player.pause();
            }
        }

        let prepRes;
        let prepMs = 0;
        if (matchRes.alreadyCached && matchRes.localTitle && matchRes.localArtist) {
            prepRes = {
                matched: true,
                ready: true,
                ymId: matchRes.ymId,
                localTitle: matchRes.localTitle,
                localArtist: matchRes.localArtist,
                localAlbum: matchRes.localAlbum,
                alreadyCached: true,
            };
        } else {
            const prepStarted = performance.now();
            try {
                prepRes = await apiPost("/api/prepare", meta);
                prepMs = Math.round(performance.now() - prepStarted);
            } catch (_) {
                if (wasPlaying && isStillCurrent() && !Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
                return;
            }
        }

        if (!isStillCurrent()) {
            return;
        }

        if (!prepRes || !prepRes.ready) {
            if (prepRes && prepRes.error) {
                Spicetify.showNotification(`SpotCensor: ошибка загрузки (${prepRes.error})`, true);
            }
            if (wasPlaying && isStillCurrent() && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
            return;
        }

        lastHandledUri = meta.uri;
        lastHandledAt = Date.now();

        try {
            await ensureLocalFilesReady(tracksDir);
            if (!isStillCurrent()) return;
            const indexStarted = performance.now();
            const localTrack = await waitForLocalTrack(prepRes.localTitle, prepRes.localArtist);
            const indexMs = Math.round(performance.now() - indexStarted);
            if (!isStillCurrent()) return;

            if (!localTrack) {
                extLog(
                    "warn",
                    `Local track timeout after ${indexMs}ms (prepare ${prepMs}ms) for "${prepRes.localTitle}" (${prepRes.localArtist})`
                );
                Spicetify.showNotification("SpotCensor: локальный файл не найден в индексе Spotify", true);
                if (wasPlaying && isStillCurrent() && !Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
                return;
            }

            extLog("info", `Local track found in ${indexMs}ms (prepare ${prepMs}ms): ${localTrack.uri}`);
            rememberOriginalTrackId(localTrack.uri, meta.uri, meta.title, meta.artists.join(", "));
            rememberOriginalCoverUrl(localTrack.uri, meta.title, meta.artists.join(", "), origCoverUrl);
            const swapped = await swapToLocalTrack(localTrack.uri);
            extLog(swapped ? "info" : "warn", `Swap ${swapped ? "succeeded" : "did not verify"} for ${localTrack.uri}`);
            if (swapped) {
                lastSwappedOrigUri = meta.uri;
                lastSwappedLocalUri = localTrack.uri;
                lastSeenUri = localTrack.uri;

                void apiPost("/api/record", {
                    uri: meta.uri,
                    title: meta.title,
                    artist: meta.artists.join(", "),
                    ymId: prepRes.ymId || "",
                }).catch(() => {});

                notify(`SpotCensor: ${meta.title} (оригинал)`);
            }
            if (wasPlaying && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
        } catch (err) {
            extLog("error", `Swap failed: ${err && err.message}`);
            console.error("[SpotCensor] swap failed:", err);
            if (wasPlaying && isStillCurrent() && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
        }
    }

    const ORIG_MAP_KEY = "spotcensor:origMap";
    const localToOriginalTrackId = (() => {
        try {
            const raw = localStorage.getItem(ORIG_MAP_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            if (Array.isArray(parsed)) {
                return new Map(parsed);
            }
        } catch (_) {}
        return new Map();
    })();

    function saveOriginalMap() {
        try {
            localStorage.setItem(ORIG_MAP_KEY, JSON.stringify(Array.from(localToOriginalTrackId.entries())));
        } catch (_) {}
    }

    function setOrigMapKey(key, val) {
        if (!key || !val) return;
        if (localToOriginalTrackId.has(key)) {
            localToOriginalTrackId.delete(key);
        }
        while (localToOriginalTrackId.size >= 250) {
            const oldest = localToOriginalTrackId.keys().next().value;
            localToOriginalTrackId.delete(oldest);
        }
        localToOriginalTrackId.set(key, val);
    }

    function rememberOriginalTrackId(localUri, origUri, title, artist) {
        if (!origUri || !origUri.startsWith("spotify:track:")) return;
        const origId = origUri.split(":")[2] || "";
        if (!origId) return;
        if (localUri) {
            setOrigMapKey(localUri, origId);
        }
        const metaKey = `${normalizeText(artist)}|${normalizeText(stripSuffix(title))}`;
        if (metaKey !== "|") {
            setOrigMapKey(metaKey, origId);
        }
        saveOriginalMap();
    }

    function getOriginalTrackId(localUri, title, artist) {
        if (localUri && localToOriginalTrackId.has(localUri)) {
            return localToOriginalTrackId.get(localUri) || "";
        }
        const metaKey = `${normalizeText(artist)}|${normalizeText(stripSuffix(title))}`;
        return localToOriginalTrackId.get(metaKey) || "";
    }

    window.__spotcensorGetOriginalTrackId = getOriginalTrackId;

    const COVER_MAP_KEY = "spotcensor:coverMap";
    const COVER_OVERLAY_CLASS = "spotcensor-cover-override";
    const attemptedCoverLookups = new Set();
    let coverSyncDebounce = 0;

    const localToOriginalCoverUrl = (() => {
        try {
            const raw = localStorage.getItem(COVER_MAP_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            if (Array.isArray(parsed)) {
                return new Map(parsed);
            }
        } catch (_) {}
        return new Map();
    })();

    function saveCoverMap() {
        try {
            localStorage.setItem(COVER_MAP_KEY, JSON.stringify(Array.from(localToOriginalCoverUrl.entries())));
        } catch (_) {}
    }

    function setCoverMapKey(key, val) {
        if (!key || !val) return;
        if (localToOriginalCoverUrl.has(key)) {
            localToOriginalCoverUrl.delete(key);
        }
        while (localToOriginalCoverUrl.size >= 500) {
            const oldest = localToOriginalCoverUrl.keys().next().value;
            localToOriginalCoverUrl.delete(oldest);
        }
        localToOriginalCoverUrl.set(key, val);
    }

    function toHttpsCoverUrl(raw) {
        if (!raw || typeof raw !== "string") return "";
        const trimmed = raw.trim();
        if (!trimmed) return "";
        if (trimmed.startsWith("spotify:image:")) {
            return `https://i.scdn.co/image/${trimmed.slice("spotify:image:".length)}`;
        }
        if (/^https?:\/\//i.test(trimmed)) {
            return trimmed;
        }
        return "";
    }

    function extractCoverUrl(item) {
        if (!item) return "";
        const track = item.contextTrack || item;
        const itemMd = item.metadata || {};
        const trackMd = track.metadata || {};
        const raw =
            itemMd.image_xlarge_url ||
            itemMd.image_large_url ||
            itemMd.image_url ||
            itemMd.image_small_url ||
            trackMd.image_xlarge_url ||
            trackMd.image_large_url ||
            trackMd.image_url ||
            trackMd.image_small_url ||
            (track.album && Array.isArray(track.album.images) && track.album.images[0] && track.album.images[0].url) ||
            (Array.isArray(track.images) && track.images[0] && track.images[0].url) ||
            (Array.isArray(item.images) && item.images[0] && item.images[0].url) ||
            "";
        return toHttpsCoverUrl(raw);
    }

    function buildCoverMetaKey(title, artist) {
        const primaryArtist = String(artist || "").split(",")[0] || "";
        return `t:${normalizeText(stripSuffix(title))}|${normalizeText(primaryArtist)}`;
    }

    function rememberOriginalCoverUrl(localUri, title, artist, coverUrl) {
        if (!coverUrl) return;
        if (localUri) {
            setCoverMapKey(localUri, coverUrl);
        }
        const metaKey = buildCoverMetaKey(title, artist);
        if (metaKey !== "t:|") {
            setCoverMapKey(metaKey, coverUrl);
        }
        saveCoverMap();
    }

    function getOriginalCoverUrl(localUri, title, artist) {
        if (localUri && localToOriginalCoverUrl.has(localUri)) {
            return localToOriginalCoverUrl.get(localUri) || "";
        }
        const metaKey = buildCoverMetaKey(title, artist);
        return localToOriginalCoverUrl.get(metaKey) || "";
    }

    window.__spotcensorGetOriginalCoverUrl = getOriginalCoverUrl;

    function clearCoverOverrides() {
        document.querySelectorAll(`.${COVER_OVERLAY_CLASS}`).forEach((el) => el.remove());
    }

    function applyCoverOverlay(container, coverUrl, borderRadius) {
        if (!container || !coverUrl) return;
        if (getComputedStyle(container).position === "static") {
            container.style.position = "relative";
        }
        let img = null;
        for (const child of container.children) {
            if (child.classList && child.classList.contains(COVER_OVERLAY_CLASS)) {
                img = child;
                break;
            }
        }
        if (!img) {
            img = document.createElement("img");
            img.className = COVER_OVERLAY_CLASS;
            img.alt = "";
            container.appendChild(img);
        }
        img.style.cssText = `position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:${borderRadius || "inherit"};z-index:5;pointer-events:none;`;
        if (img.src !== coverUrl) {
            img.src = coverUrl;
        }
    }

    async function fetchMissingCoverFromSpotify(localUri, title, artist) {
        const lookupKey = localUri || buildCoverMetaKey(title, artist);
        if (!lookupKey || attemptedCoverLookups.has(lookupKey)) {
            return;
        }
        attemptedCoverLookups.add(lookupKey);

        const origId = getOriginalTrackId(localUri, title, artist);
        if (!origId || !/^[A-Za-z0-9]{22}$/.test(origId)) {
            return;
        }
        if (!Spicetify.CosmosAsync || typeof Spicetify.CosmosAsync.get !== "function") {
            return;
        }

        try {
            const res = await Spicetify.CosmosAsync.get(`https://api.spotify.com/v1/tracks/${origId}`);
            const url = toHttpsCoverUrl(res && res.album && Array.isArray(res.album.images) && res.album.images[0] && res.album.images[0].url);
            if (!url) return;
            rememberOriginalCoverUrl(localUri, title, artist, url);
            syncOriginalCoverArt();
        } catch (_) {}
    }

    function findCoverContainerIn(root, requireLarge) {
        if (!root) return null;
        const nodes = root.querySelectorAll('[data-testid="cover-art-image"], .cover-art-icon');
        for (const node of nodes) {
            if (node.closest('[data-testid="tracklist-row"]')) {
                continue;
            }
            const container = node.parentElement;
            if (!container) continue;
            if (requireLarge) {
                const rect = container.getBoundingClientRect();
                if (rect.width < 100) continue;
            }
            return container;
        }
        return null;
    }

    function syncOriginalCoverArt() {
        const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        const uri = (item && (item.uri || (item.contextTrack && item.contextTrack.uri))) || "";
        if (!uri.startsWith("spotify:local:")) {
            clearCoverOverrides();
            return;
        }

        const track = item.contextTrack || item;
        const md = track.metadata || {};
        const title = stripSuffix(track.name || md.title || "");
        const artist =
            (Array.isArray(track.artists) && track.artists.map((a) => a && a.name).filter(Boolean).join(", ")) ||
            md.artist_name ||
            "";
        const coverUrl = getOriginalCoverUrl(uri, title, artist);
        if (!coverUrl) {
            clearCoverOverrides();
            void fetchMissingCoverFromSpotify(uri, title, artist);
            return;
        }

        const widget = document.querySelector('[data-testid="now-playing-widget-v2"], [data-testid="now-playing-widget"]');
        const barCover =
            document.querySelector('[data-testid="now-playing-widget-v2"] [data-testid="cover-art-button"]') ||
            document.querySelector('[data-testid="now-playing-widget-v2"] [data-testid="cover-art-container"]') ||
            document.querySelector('[data-testid="now-playing-widget"] [data-testid="cover-art-button"]') ||
            document.querySelector('[data-testid="now-playing-widget"] [data-testid="cover-art-container"]') ||
            findCoverContainerIn(widget, false);
        applyCoverOverlay(barCover, coverUrl, "4px");

        const rightSidebar = document.querySelector(".Root__right-sidebar");
        const sideCover =
            document.querySelector('.Root__right-sidebar [data-testid="cover-art-slot"]') ||
            document.querySelector(".Root__right-sidebar .main-nowPlayingView-coverArtContainer") ||
            findCoverContainerIn(rightSidebar, true);
        applyCoverOverlay(sideCover, coverUrl, "8px");

        if (typeof navigator !== "undefined" && navigator.mediaSession && navigator.mediaSession.metadata) {
            try {
                navigator.mediaSession.metadata.artwork = [
                    { src: coverUrl, sizes: "640x640", type: "image/jpeg" },
                ];
            } catch (_) {}
        }
    }

    function scheduleCoverArtSync() {
        syncOriginalCoverArt();
        setTimeout(syncOriginalCoverArt, 120);
        setTimeout(syncOriginalCoverArt, 500);
    }

    function startCoverObserver() {
        const triggerSync = (mutations) => {
            const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
            const uri = (item && (item.uri || (item.contextTrack && item.contextTrack.uri))) || "";
            if (!uri.startsWith("spotify:local:")) return;
            const onlySelf = mutations.every(
                (m) =>
                    m.removedNodes.length === 0 &&
                    m.addedNodes.length > 0 &&
                    Array.from(m.addedNodes).every(
                        (n) => n.classList && n.classList.contains(COVER_OVERLAY_CLASS)
                    )
            );
            if (onlySelf) return;
            if (coverSyncDebounce) clearTimeout(coverSyncDebounce);
            coverSyncDebounce = setTimeout(() => {
                coverSyncDebounce = 0;
                syncOriginalCoverArt();
            }, 90);
        };

        const observer = new MutationObserver(triggerSync);
        let observedBar = null;
        let observedRight = null;

        const attachContainers = () => {
            const nowPlayingBar = document.querySelector(".Root__now-playing-bar");
            if (nowPlayingBar && nowPlayingBar !== observedBar) {
                observedBar = nowPlayingBar;
                observer.observe(nowPlayingBar, { childList: true, subtree: true });
            }
            const rightSidebar = document.querySelector(".Root__right-sidebar");
            if (rightSidebar && rightSidebar !== observedRight) {
                observedRight = rightSidebar;
                observer.observe(rightSidebar, { childList: true, subtree: true });
            }
        };

        attachContainers();
        const topContainer = document.querySelector(".Root__top-container");
        if (topContainer) {
            const topObserver = new MutationObserver(() => attachContainers());
            topObserver.observe(topContainer, { childList: true, subtree: false });
        }
    }

    const lyricsCache = new Map();

    function stripSuffix(title) {
        return String(title || "").trim().replace(/\s*\(\*\)\s*$/, "").trim();
    }

    function getCurrentPlayerMeta() {
        const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        if (!item) return null;
        const track = item.contextTrack || item;
        const meta = track.metadata || {};
        const title = stripSuffix(track.name || meta.title || "");
        let artists = [];
        if (Array.isArray(track.artists) && track.artists.length > 0) {
            artists = track.artists.map((a) => a && a.name).filter(Boolean);
        } else if (meta.artist_name) {
            artists = [meta.artist_name];
        }
        const album = (track.album && track.album.name) || meta.album_title || null;
        const durationMs =
            (track.duration && track.duration.milliseconds) ||
            (meta.duration ? Number(meta.duration) : null);
        if (!title || artists.length === 0) return null;
        return { uri: track.uri || "", title, artists, album, durationMs };
    }

    async function fetchSpotCensorLyrics(meta) {
        if (!daemonOnline || !enabled || !meta || !meta.title || !Array.isArray(meta.artists) || meta.artists.length === 0) {
            return null;
        }
        const cleanMeta = {
            uri: meta.uri || "",
            title: stripSuffix(meta.title),
            artists: meta.artists,
            album: meta.album || null,
            durationMs: meta.durationMs || null,
        };
        const key = `${normalizeText(cleanMeta.artists.join(", "))}|${normalizeText(cleanMeta.title)}`;
        if (lyricsCache.has(key)) {
            return lyricsCache.get(key);
        }
        try {
            const res = await apiPost("/api/lyrics", cleanMeta);
            if (lyricsCache.size >= 50) {
                const firstKey = lyricsCache.keys().next().value;
                lyricsCache.delete(firstKey);
            }
            lyricsCache.set(key, res);
            return res;
        } catch (_) {
            return null;
        }
    }

    function installLyricsHooks() {
        if (Spicetify.CosmosAsync && typeof Spicetify.CosmosAsync.get === "function" && !Spicetify.CosmosAsync.get.__spotcensorWrapped) {
            const origGet = Spicetify.CosmosAsync.get.bind(Spicetify.CosmosAsync);
            const wrappedGet = async function (url, ...args) {
                if (typeof url === "string" && url.includes("color-lyrics/v2/track/")) {
                    const meta = getCurrentPlayerMeta();
                    const res = await fetchSpotCensorLyrics(meta);
                    if (res && res.found && res.spotifyColorLyrics) {
                        extLog("info", `Served uncensored color-lyrics for "${meta.title}" (${res.source || "spotcensor"}:${res.ymId || "lrclib"})`);
                        return res.spotifyColorLyrics;
                    }
                }
                return origGet(url, ...args);
            };
            wrappedGet.__spotcensorWrapped = true;
            Spicetify.CosmosAsync.get = wrappedGet;
        }

        if (typeof window.fetch === "function" && !window.fetch.__spotcensorWrapped) {
            const origFetch = window.fetch.bind(window);
            const wrappedFetch = async function (input, init) {
                const urlStr = typeof input === "string" ? input : (input && input.url) || "";
                if (urlStr.startsWith("https://lrclib.net/api/get") || urlStr.startsWith("https://lrclib.net/api/search")) {
                    try {
                        const u = new URL(urlStr);
                        const isSearch = u.pathname.endsWith("/search");
                        const rawTrack = u.searchParams.get("track_name");
                        const rawQ = u.searchParams.get("q");
                        const cleanTrack = rawTrack !== null ? stripSuffix(rawTrack) : null;
                        const cleanQ = rawQ !== null ? stripSuffix(rawQ) : null;

                        let meta = null;
                        if (cleanTrack && u.searchParams.get("artist_name")) {
                            const durSec = Number(u.searchParams.get("duration") || 0);
                            meta = {
                                title: cleanTrack,
                                artists: [u.searchParams.get("artist_name")],
                                album: u.searchParams.get("album_name") || null,
                                durationMs: Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : null,
                            };
                        } else {
                            meta = getCurrentPlayerMeta();
                        }

                        const res = await fetchSpotCensorLyrics(meta);
                        if (res && res.found) {
                            extLog("info", `Served uncensored LRCLIB lyrics for "${meta.title}" (ym:${res.ymId})`);
                            const obj = {
                                id: Number(res.ymId) || 1,
                                trackName: meta.title,
                                artistName: meta.artists.join(", "),
                                albumName: meta.album || "",
                                duration: meta.durationMs ? Math.round(meta.durationMs / 1000) : 0,
                                instrumental: false,
                                plainLyrics: res.plainLyrics || "",
                                syncedLyrics: res.syncedLyrics || "",
                            };
                            const payload = isSearch ? [obj] : obj;
                            return new Response(JSON.stringify(payload), {
                                status: 200,
                                headers: { "Content-Type": "application/json; charset=utf-8" },
                            });
                        }

                        let changed = false;
                        if (cleanTrack !== null && cleanTrack !== rawTrack) {
                            u.searchParams.set("track_name", cleanTrack);
                            changed = true;
                        }
                        if (cleanQ !== null && cleanQ !== rawQ) {
                            u.searchParams.set("q", cleanQ);
                            changed = true;
                        }
                        if (changed) {
                            return origFetch(u.toString(), init);
                        }
                    } catch (_) {}
                }
                return origFetch(input, init);
            };
            wrappedFetch.__spotcensorWrapped = true;
            window.fetch = wrappedFetch;
        }
    }

    function resolveOriginalUri(uri) {
        if (typeof uri !== "string") return "";
        if (uri.startsWith("spotify:track:")) return uri;
        if (!uri.startsWith("spotify:local:")) return "";
        const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        let title = "";
        let artist = "";
        if (item && item.uri === uri) {
            const md = item.metadata || {};
            title = stripSuffix(item.name || md.title || "");
            artist = (item.artists && item.artists[0] && item.artists[0].name) || md.artist_name || "";
        }
        const origId = getOriginalTrackId(uri, title, artist);
        return origId ? `spotify:track:${origId}` : "";
    }

    function setLikeButtonVisual(btn, liked) {
        btn.dataset.liked = liked ? "1" : "0";
        btn.style.color = liked ? "#1db954" : "#b3b3b3";
        btn.setAttribute("aria-label", liked ? "Убрать лайк с оригинала" : "Лайкнуть оригинал в Spotify");
        btn.title = liked ? "Убрать лайк с оригинала в Spotify" : "Лайкнуть оригинал в Spotify";
        btn.innerHTML = liked
            ? '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M15.724 4.22A4.313 4.313 0 0 0 12.192.814a4.269 4.269 0 0 0-3.622 1.13.837.837 0 0 1-1.14 0 4.272 4.272 0 0 0-6.21 5.855l5.916 7.05a1.128 1.128 0 0 0 1.727 0l5.916-7.05a4.228 4.228 0 0 0 .945-3.577z"/></svg>'
            : '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.69 2A4.582 4.582 0 0 1 8 2.023 4.583 4.583 0 0 1 11.88.817h.002a4.618 4.618 0 0 1 3.782 3.65v.003a4.543 4.543 0 0 1-1.011 3.84L9.35 14.629a1.765 1.765 0 0 1-2.093.464 1.762 1.762 0 0 1-.605-.463L1.348 8.309A4.582 4.582 0 0 1 1.689 2zm3.158.252A3.082 3.082 0 0 0 2.49 7.337l.005.005L7.8 13.664a.264.264 0 0 0 .311.069.262.262 0 0 0 .09-.069l5.312-6.33a3.043 3.043 0 0 0 .68-2.573 3.118 3.118 0 0 0-2.551-2.463 3.079 3.079 0 0 0-2.612.816l-.007.007a1.501 1.501 0 0 1-2.045 0l-.009-.008a3.082 3.082 0 0 0-2.121-.861z"/></svg>';
    }

    async function syncLocalLikeButton() {
        const existing = document.getElementById("spotcensor-like-btn");
        const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        const uri = (item && item.uri) || "";
        const origUri = uri.startsWith("spotify:local:") ? resolveOriginalUri(uri) : "";
        const LibraryAPI = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
        if (!origUri || !LibraryAPI) {
            if (existing) existing.remove();
            return;
        }

        const widget = document.querySelector('[data-testid="now-playing-widget"], [data-testid="now-playing-widget-v2"]');
        if (!widget) return;

        let btn = existing;
        if (!btn) {
            btn = document.createElement("button");
            btn.id = "spotcensor-like-btn";
            btn.type = "button";
            btn.style.cssText =
                "background:transparent;border:none;cursor:pointer;padding:4px 8px;display:inline-flex;align-items:center;justify-content:center;transition:color .15s ease;margin-left:4px;";
            btn.addEventListener("click", async () => {
                const targetUri = btn.dataset.origUri;
                if (!targetUri || !Spicetify.Platform || !Spicetify.Platform.LibraryAPI) return;
                const wasLiked = btn.dataset.liked === "1";
                try {
                    if (wasLiked && typeof Spicetify.Platform.LibraryAPI.remove === "function") {
                        await Spicetify.Platform.LibraryAPI.remove({ uris: [targetUri] });
                        setLikeButtonVisual(btn, false);
                        notify("SpotCensor: удалено из любимых треков");
                    } else if (!wasLiked && typeof Spicetify.Platform.LibraryAPI.add === "function") {
                        await Spicetify.Platform.LibraryAPI.add({ uris: [targetUri] });
                        setLikeButtonVisual(btn, true);
                        notify("SpotCensor: добавлено в любимые треки");
                    }
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: не удалось обновить лайк", true);
                }
            });
            widget.appendChild(btn);
        } else if (btn.parentElement !== widget) {
            widget.appendChild(btn);
        }

        btn.dataset.origUri = origUri;
        let liked = false;
        if (typeof LibraryAPI.contains === "function") {
            try {
                const res = await LibraryAPI.contains(origUri);
                liked = Array.isArray(res) ? Boolean(res[0]) : Boolean(res);
            } catch (_) {}
        }
        setLikeButtonVisual(btn, liked);
    }

    // --- Unavailable-track toast enrichment ---

    const knownTrackMetaByUri = new Map();
    const pendingTrackMetaFetches = new Map();
    const UNAVAILABLE_SIGNAL_TTL_MS = 2500;
    const UNAVAILABLE_PREFIXES = [
        "Этот трек недоступен",
        "Этот трек нельзя включить в твоей стране",
        "Spotify can't play this right now",
        "Spotify can't play this track in your region",
    ];

    let prevQueueSnapshot = [];
    let currentQueueSnapshot = [];
    let prevItemsSnapshot = [];
    let lastPlayerState = null;
    let lastRawError = null;
    let lastClickedRowTrack = null;
    let lastPlayIntent = null;
    let lastSkipDirection = null;
    let lastAutoSkippedTrack = null;
    let unavailableHookInstalled = false;
    let snackbarPatchRetries = 0;
    let snackbarPatchInstalled = false;
    let realSnackbarInstance = null;
    let snackbarProtoPatched = false;

    const recentRecoveryAttempts = new Map();
    const activeRecoveries = new Map();
    const recentRecoveryResults = new Map();
    const scAutoMissCache = new Map();
    const relinkBlacklist = new Map();
    const resolvedExplicitUris = new Map();
    const handledUnavailableMessages = new Map();
    const recentWindowsUnavailableNotifs = new Map();
    const processedSnackObjects = new WeakSet();
    const RECOVERY_COOLDOWN_MS = 8000;
    const SC_AUTO_MISS_TTL_MS = 60 * 60 * 1000;
    const RELINK_BLACKLIST_TTL_MS = 10 * 60 * 1000;
    const RESOLVED_EXPLICIT_TTL_MS = 30 * 60 * 1000;
    const HANDLED_SNACK_TTL_MS = 10 * 1000;
    const WINDOWS_UNAVAILABLE_DEDUP_MS = 4000;
    const NON_ORIGINAL_TITLE_RE = /(remix|sped up|slowed|karaoke|instrumental|cover|tribute|\blive\b|acoustic|nightcore|8d)/i;
    let unavailableRecoveryOpId = 0;
    let lastLocalFailureAt = 0;
    let installingReplacementUri = "";
    let lastSkippedErrorReason = null;

    function addRelinkBlacklist(uri) {
        if (!uri) return;
        if (relinkBlacklist.size >= 500) {
            relinkBlacklist.delete(relinkBlacklist.keys().next().value);
        }
        relinkBlacklist.set(uri, Date.now());
    }

    function isRelinkBlacklisted(uri) {
        if (!uri) return false;
        const at = relinkBlacklist.get(uri);
        if (!at) return false;
        if (Date.now() - at > RELINK_BLACKLIST_TTL_MS) {
            relinkBlacklist.delete(uri);
            return false;
        }
        return true;
    }

    function markResolvedExplicit(uri) {
        if (!uri) return;
        if (resolvedExplicitUris.size >= 500) {
            resolvedExplicitUris.delete(resolvedExplicitUris.keys().next().value);
        }
        resolvedExplicitUris.set(uri, Date.now());
    }

    function isRecentlyResolvedExplicit(uri) {
        if (!uri) return false;
        const at = resolvedExplicitUris.get(uri);
        if (!at) return false;
        if (Date.now() - at > RESOLVED_EXPLICIT_TTL_MS) {
            resolvedExplicitUris.delete(uri);
            return false;
        }
        return true;
    }

    function markHandledUnavailableMessage(msg) {
        const key = typeof msg === "string" ? msg.trim() : "";
        if (!key) return;
        if (handledUnavailableMessages.size >= 100) {
            handledUnavailableMessages.delete(handledUnavailableMessages.keys().next().value);
        }
        handledUnavailableMessages.set(key, Date.now());
    }

    function isHandledUnavailableMessage(msg) {
        const key = typeof msg === "string" ? msg.trim() : "";
        if (!key) return false;
        const at = handledUnavailableMessages.get(key);
        if (!at) return false;
        if (Date.now() - at > HANDLED_SNACK_TTL_MS) {
            handledUnavailableMessages.delete(key);
            return false;
        }
        return true;
    }

    function rememberBasicTrackMeta(uri, artist, title, album, durationMs) {
        const cleanUri = typeof uri === "string" ? uri.trim() : "";
        const cleanArtist = typeof artist === "string" ? artist.trim() : "";
        const cleanTitle = stripSuffix(title);
        const cleanAlbum = typeof album === "string" ? album.trim() : "";
        const cleanDurationMs = Number.isFinite(Number(durationMs)) && Number(durationMs) > 0 ? Math.round(Number(durationMs)) : 0;
        if (!cleanUri || (!cleanArtist && !cleanTitle)) return;

        const prev = knownTrackMetaByUri.get(cleanUri);
        if (prev) {
            if (cleanArtist && !prev.artist) prev.artist = cleanArtist;
            if (cleanTitle && !prev.title) prev.title = cleanTitle;
            if (cleanAlbum && !prev.album) prev.album = cleanAlbum;
            if (cleanDurationMs && !prev.durationMs) prev.durationMs = cleanDurationMs;
            return;
        }
        if (knownTrackMetaByUri.size >= 2000) {
            const oldestKey = knownTrackMetaByUri.keys().next().value;
            knownTrackMetaByUri.delete(oldestKey);
        }
        knownTrackMetaByUri.set(cleanUri, {
            artist: cleanArtist,
            title: cleanTitle,
            album: cleanAlbum,
            durationMs: cleanDurationMs,
        });
    }

    function decodeLocalComponent(part) {
        const raw = String(part || "").replace(/\+/g, " ");
        try {
            return decodeURIComponent(raw).trim();
        } catch (_) {
            return raw.trim();
        }
    }

    function decodeLocalTrackUri(uri) {
        if (typeof uri !== "string" || !uri.startsWith("spotify:local:")) return null;
        const parts = uri.split(":");
        if (parts.length < 5) return null;
        const artist = decodeLocalComponent(parts[2]);
        const title = stripSuffix(decodeLocalComponent(parts[4]));
        if (!artist && !title) return null;
        return { uri, artist, title };
    }

    function extractBasicTrackInfo(rawItem) {
        if (!rawItem || typeof rawItem !== "object") return null;
        const track = rawItem.contextTrack || rawItem.track || rawItem;
        const md = track.metadata || {};
        const uri = typeof track.uri === "string" ? track.uri : "";
        if (uri && !isRealTrackUri(uri)) {
            return null;
        }
        let title = stripSuffix(track.name || md.title || "");
        let artist = "";
        if (Array.isArray(track.artists) && track.artists.length > 0) {
            artist = track.artists.map((a) => a && a.name).filter(Boolean).join(", ");
        } else if (typeof md.artist_name === "string" && md.artist_name.trim()) {
            artist = md.artist_name.trim();
        } else if (typeof md.artists === "string" && md.artists.trim()) {
            artist = md.artists.trim();
        }
        if (uri.startsWith("spotify:local:") && (!artist || !title)) {
            const decoded = decodeLocalTrackUri(uri);
            if (decoded) {
                if (!artist) artist = decoded.artist;
                if (!title) title = decoded.title;
            }
        }
        const album = String((track.album && track.album.name) || md.album_title || "").trim();
        const durationMsRaw =
            (track.duration && track.duration.milliseconds) ||
            track.duration_ms ||
            (md.duration ? Number(md.duration) : 0);
        const durationMs = Number.isFinite(Number(durationMsRaw)) && Number(durationMsRaw) > 0
            ? Math.round(Number(durationMsRaw))
            : 0;
        const isPlayable =
            track.isPlayable === false ||
            track.is_playable === false ||
            track.playability?.playable === false ||
            md.unplayable === "true" ||
            md.is_playable === "false"
                ? false
                : true;
        if (uri) {
            rememberBasicTrackMeta(uri, artist, title, album, durationMs);
        }
        if (!uri && !artist && !title) return null;
        return { uri, artist, title, album, durationMs, isPlayable };
    }

    function ingestTrackInfoList(items) {
        const out = [];
        if (!Array.isArray(items)) return out;
        for (const item of items) {
            const info = extractBasicTrackInfo(item);
            if (info) out.push(info);
        }
        return out;
    }

    function extractTrackUriFromHref(href) {
        const match = String(href || "").match(/\/track\/([A-Za-z0-9]{22})/);
        return match ? `spotify:track:${match[1]}` : "";
    }

    function extractTracklistRowLabel(rowEl) {
        if (!rowEl || typeof rowEl.querySelector !== "function") return null;
        const titleEl = rowEl.querySelector('[data-testid="internal-track-link"], a[href*="/track/"]');
        let title = titleEl && titleEl.textContent ? stripSuffix(titleEl.textContent) : "";
        let uri = titleEl && titleEl.getAttribute ? extractTrackUriFromHref(titleEl.getAttribute("href")) : "";

        const artistSet = new Set();
        const artistEls = rowEl.querySelectorAll('a[href*="/artist/"]');
        for (const el of artistEls) {
            const name = el && el.textContent ? el.textContent.trim() : "";
            if (name) artistSet.add(name);
        }
        let artist = Array.from(artistSet).join(", ");

        if (!title || !artist) {
            const titleCell =
                rowEl.querySelector('[aria-colindex="2"]') ||
                Array.from(rowEl.querySelectorAll('[role="gridcell"]')).find((cell) => {
                    const txt = cell && cell.textContent ? cell.textContent.trim() : "";
                    return Boolean(txt) && !/^\d+$/.test(txt) && !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt);
                });
            if (titleCell) {
                const candidates = [];
                const seen = new Set();
                const pushText = (raw) => {
                    const txt = String(raw || "").replace(/\s+/g, " ").trim();
                    if (!txt) return;
                    if (/^(?:E|EXPLICIT|LYRICS)$/i.test(txt)) return;
                    if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt)) return;
                    if (seen.has(txt)) return;
                    seen.add(txt);
                    candidates.push(txt);
                };
                try {
                    const walker = document.createTreeWalker(titleCell, NodeFilter.SHOW_TEXT);
                    let node;
                    while ((node = walker.nextNode())) {
                        pushText(node.nodeValue);
                    }
                } catch (_) {
                    for (const line of String(titleCell.innerText || titleCell.textContent || "").split(/\r?\n/)) {
                        pushText(line);
                    }
                }
                if (!title && candidates[0]) {
                    title = stripSuffix(candidates[0]);
                }
                if (!artist && candidates.length > 1) {
                    const titleLower = title.toLowerCase();
                    const artistParts = [];
                    for (let i = 1; i < candidates.length; i++) {
                        const part = candidates[i];
                        if (part.toLowerCase() === titleLower) continue;
                        if (part === "," || part === ", ") continue;
                        artistParts.push(part);
                    }
                    if (artistParts.length > 0) {
                        artist = artistParts.join(", ").replace(/,\s*,/g, ",").trim();
                    }
                }
            }
        }

        if (uri) {
            rememberBasicTrackMeta(uri, artist, title);
        }
        if (!uri && !artist && !title) return null;
        return { uri, artist, title };
    }

    function lookupTrackLabelSync(uri) {
        if (!uri) return null;
        const cached = knownTrackMetaByUri.get(uri);
        if (cached && (cached.artist || cached.title)) {
            return {
                uri,
                artist: cached.artist || "",
                title: cached.title || "",
                album: cached.album || "",
                durationMs: cached.durationMs || 0,
            };
        }
        if (typeof window.__spotcensorWaveGetTrackMeta === "function") {
            try {
                const waveMeta = window.__spotcensorWaveGetTrackMeta(uri);
                if (waveMeta && (waveMeta.artist || waveMeta.title)) {
                    rememberBasicTrackMeta(uri, waveMeta.artist, waveMeta.title);
                    return {
                        uri,
                        artist: String(waveMeta.artist || "").trim(),
                        title: stripSuffix(waveMeta.title || ""),
                        album: "",
                        durationMs: 0,
                    };
                }
            } catch (_) {}
        }
        if (uri.startsWith("spotify:local:")) {
            const decoded = decodeLocalTrackUri(uri);
            if (decoded) {
                rememberBasicTrackMeta(uri, decoded.artist, decoded.title);
                return { ...decoded, album: "", durationMs: 0 };
            }
        }
        return null;
    }

    async function fetchTrackLabelByUri(uri) {
        if (typeof uri !== "string" || !uri.startsWith("spotify:track:")) return null;
        const syncHit = lookupTrackLabelSync(uri);
        if (syncHit && syncHit.artist && syncHit.title && syncHit.durationMs > 0) {
            return syncHit;
        }
        if (pendingTrackMetaFetches.has(uri)) {
            return pendingTrackMetaFetches.get(uri);
        }
        const trackId = uri.split(":")[2];
        if (!trackId || !Spicetify.CosmosAsync || typeof Spicetify.CosmosAsync.get !== "function") {
            return syncHit;
        }

        const promise = (async () => {
            try {
                const data = await Promise.race([
                    Spicetify.CosmosAsync.get(`https://api.spotify.com/v1/tracks/${trackId}`),
                    sleep(2500).then(() => null),
                ]);
                if (!data) return syncHit;
                const title = stripSuffix(data.name || "");
                const artist = Array.isArray(data.artists)
                    ? data.artists.map((a) => a && a.name).filter(Boolean).join(", ")
                    : "";
                const album = String((data.album && data.album.name) || "").trim();
                const durationMs = Number.isFinite(Number(data.duration_ms)) && Number(data.duration_ms) > 0
                    ? Math.round(Number(data.duration_ms))
                    : 0;
                if (title || artist) {
                    rememberBasicTrackMeta(uri, artist, title, album, durationMs);
                    return { uri, artist, title, album, durationMs };
                }
            } catch (_) {}
            return syncHit;
        })().finally(() => {
            pendingTrackMetaFetches.delete(uri);
        });

        pendingTrackMetaFetches.set(uri, promise);
        return promise;
    }

    function enrichCandidateWithCache(candidate) {
        if (!candidate) return null;
        const uri = candidate.uri || "";
        let artist = typeof candidate.artist === "string" ? candidate.artist.trim() : "";
        let title = stripSuffix(candidate.title || "");
        let album = typeof candidate.album === "string" ? candidate.album.trim() : "";
        let durationMs = Number.isFinite(Number(candidate.durationMs)) && Number(candidate.durationMs) > 0
            ? Math.round(Number(candidate.durationMs))
            : 0;
        if (uri && (!artist || !title || !album || !durationMs)) {
            const cached = lookupTrackLabelSync(uri);
            if (cached) {
                if (!artist && cached.artist) artist = cached.artist;
                if (!title && cached.title) title = cached.title;
                if (!album && cached.album) album = cached.album;
                if (!durationMs && cached.durationMs) durationMs = cached.durationMs;
            }
        }
        if (!uri && !artist && !title) return null;
        return {
            uri,
            artist,
            title,
            album,
            durationMs,
            source: typeof candidate.source === "string" ? candidate.source : "",
        };
    }

    function formatTrackLabel(info) {
        if (!info) return "";
        const artist = typeof info.artist === "string" ? info.artist.trim() : "";
        const title = stripSuffix(info.title || "");
        if (artist && title) return `${artist} — ${title}`;
        return title || artist || "";
    }

    function updateQueueSnapshots(nextList) {
        if (!Array.isArray(nextList)) return;
        const prevHead = currentQueueSnapshot[0];
        if (prevHead && prevHead.uri) {
            const nowHead = nextList[0];
            const stillInNext = nextList.some((t) => t && t.uri === prevHead.uri);
            const curPlayingUri =
                (lastPlayerState && lastPlayerState.item && lastPlayerState.item.uri) ||
                (Spicetify.Player.data && Spicetify.Player.data.item && Spicetify.Player.data.item.uri) ||
                "";
            if (!stillInNext && prevHead.uri !== curPlayingUri && (!nowHead || nowHead.uri !== prevHead.uri)) {
                lastAutoSkippedTrack = {
                    uri: prevHead.uri,
                    artist: prevHead.artist || "",
                    title: prevHead.title || "",
                    album: prevHead.album || "",
                    durationMs: prevHead.durationMs || 0,
                    at: Date.now(),
                };
            }
        }
        prevQueueSnapshot = currentQueueSnapshot;
        currentQueueSnapshot = nextList;
    }

    function resolveUnavailableTrackCandidate() {
        const now = Date.now();
        const withSource = (hit, source) => (hit ? { ...hit, source } : null);

        if (lastRawError && now - lastRawError.at <= UNAVAILABLE_SIGNAL_TTL_MS) {
            if (lastRawError.uri) {
                const hit = enrichCandidateWithCache(lastRawError);
                if (hit) return withSource(hit, "error");
            }
            const hit = enrichCandidateWithCache(lastRawError);
            if (hit) return withSource(hit, "error");
        }
        if (lastClickedRowTrack && now - lastClickedRowTrack.at <= UNAVAILABLE_SIGNAL_TTL_MS) {
            const hit = enrichCandidateWithCache(lastClickedRowTrack);
            if (hit) return withSource(hit, "click");
        }
        if (lastPlayIntent && now - lastPlayIntent.at <= UNAVAILABLE_SIGNAL_TTL_MS) {
            const hit = enrichCandidateWithCache(lastPlayIntent);
            if (hit) return withSource(hit, "intent");
        }
        if (lastSkipDirection && now - lastSkipDirection.at <= UNAVAILABLE_SIGNAL_TTL_MS && lastSkipDirection.candidate) {
            const hit = enrichCandidateWithCache(lastSkipDirection.candidate);
            if (hit) return withSource(hit, "skip");
        }
        if (lastAutoSkippedTrack && now - lastAutoSkippedTrack.at <= UNAVAILABLE_SIGNAL_TTL_MS) {
            const hit = enrichCandidateWithCache(lastAutoSkippedTrack);
            if (hit) return withSource(hit, "autoskip");
        }
        if (lastPlayerState && lastPlayerState.item && lastPlayerState.item.isPlayable === false) {
            const hit = enrichCandidateWithCache(lastPlayerState.item);
            if (hit) return withSource(hit, "state");
        }

        const currentPlayingUri =
            (lastPlayerState && lastPlayerState.item && lastPlayerState.item.uri) ||
            (Spicetify.Player.data && Spicetify.Player.data.item && Spicetify.Player.data.item.uri) ||
            "";
        const fallbackHead =
            currentQueueSnapshot[0] ||
            prevQueueSnapshot[0] ||
            (Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks)
                ? extractBasicTrackInfo(Spicetify.Queue.nextTracks[0])
                : null);
        if (fallbackHead && fallbackHead.uri && fallbackHead.uri !== currentPlayingUri) {
            const hit = enrichCandidateWithCache(fallbackHead);
            if (hit) return withSource(hit, "queue_guess");
        }
        return null;
    }

    function isUnavailableTrackMessage(msg) {
        if (typeof msg !== "string") return false;
        const trimmed = msg.trim();
        if (!trimmed || isHandledUnavailableMessage(trimmed)) return false;
        if (/(?:импортируй его\.|import it\.|стране\.?|region\.?|right now\.?)\s*\(.+\)\s*$/i.test(trimmed)) {
            return false;
        }
        return UNAVAILABLE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
    }

    function appendTrackToUnavailableMessage(msg, artist, title) {
        const label = formatTrackLabel({ artist, title });
        if (!label) return msg;
        return `${String(msg || "").trim()} (${label})`;
    }

    function findUnavailableSnackbarTextNodes(rootEl) {
        const nodes = [];
        if (!rootEl) return nodes;
        try {
            const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
                if (isUnavailableTrackMessage(node.nodeValue)) {
                    nodes.push(node);
                }
            }
        } catch (_) {}
        return nodes;
    }

    function updateRenderedSnackbarByTextOrId(snackId, artist, title) {
        const label = formatTrackLabel({ artist, title });
        if (!label) return;

        const Snackbar = realSnackbarInstance || Spicetify.Snackbar;
        if (Snackbar && typeof Snackbar.setState === "function" && snackId !== undefined && snackId !== null) {
            try {
                Snackbar.setState((prev) => {
                    if (!prev) return prev;
                    const patchList = (list) => {
                        if (!Array.isArray(list)) return { changed: false, list };
                        let changed = false;
                        const next = list.map((s) => {
                            if (
                                s &&
                                s.id === snackId &&
                                typeof s.message === "string" &&
                                isUnavailableTrackMessage(s.message)
                            ) {
                                changed = true;
                                return Object.assign({}, s, {
                                    message: appendTrackToUnavailableMessage(s.message, artist, title),
                                    __scEnriched: true,
                                });
                            }
                            return s;
                        });
                        return { changed, list: changed ? next : list };
                    };
                    const nextSnacks = patchList(prev.snacks);
                    const nextQueue = patchList(prev.queue);
                    if (!nextSnacks.changed && !nextQueue.changed) return null;
                    return {
                        snacks: nextSnacks.list,
                        queue: nextQueue.list,
                    };
                });
            } catch (_) {}
        }

        const domNodes = document.querySelectorAll('.notistack-Snackbar, [role="alert"], #notistack-snackbar');
        for (const el of domNodes) {
            if (!el || el.dataset.scEnriched === "1") continue;
            const textNodes = findUnavailableSnackbarTextNodes(el);
            if (textNodes.length === 0) continue;
            el.dataset.scEnriched = "1";
            for (const tn of textNodes) {
                tn.nodeValue = appendTrackToUnavailableMessage(tn.nodeValue, artist, title);
            }
        }
    }

    function splitArtists(artistStr) {
        return String(artistStr || "")
            .split(/\s*,\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
    }

    function stripTitleParens(str) {
        return String(str || "")
            .replace(/\s*\([^)]*\)/g, " ")
            .replace(/\s*\[[^\]]*\]/g, " ")
            .replace(/\s+-\s*(?:remaster(?:ed)?|live|acoustic|radio edit|single version|album version|explicit|clean|bonus track).*$/i, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    async function playReplacementTrackUri(replacementUri) {
        if (typeof replacementUri !== "string" || !replacementUri.startsWith("spotify:track:")) {
            return false;
        }
        const PlayerAPI = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
        const activeUri = getCurrentPlayingUri();
        const beforeTarget = findFirstRealQueueItem(
            Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks) ? Spicetify.Queue.nextTracks : null
        );

        if (
            activeUri &&
            PlayerAPI &&
            typeof PlayerAPI.insertIntoQueue === "function" &&
            beforeTarget &&
            beforeTarget.uri
        ) {
            try {
                await PlayerAPI.insertIntoQueue([{ uri: replacementUri }], { before: beforeTarget });
                if (typeof PlayerAPI.skipToNext === "function") {
                    await PlayerAPI.skipToNext();
                } else {
                    Spicetify.Player.next();
                }
                if (await waitForTrackUri(replacementUri, 1200)) {
                    if (!Spicetify.Player.isPlaying()) {
                        Spicetify.Player.play();
                    }
                    return true;
                }
            } catch (_) {}
        }

        try {
            if (typeof Spicetify.Player.playUri === "function") {
                await Spicetify.Player.playUri(replacementUri);
            } else if (PlayerAPI && typeof PlayerAPI.play === "function") {
                await PlayerAPI.play({ uri: replacementUri }, {});
            } else {
                return false;
            }
            if (await waitForTrackUri(replacementUri, 900)) {
                if (!Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
                return true;
            }
        } catch (_) {}

        return false;
    }

    function stripCensorTagsForMatch(title) {
        let cur = stripSuffix(title);
        const re = /\s*(?:\(|\[|-\s*)(?:clean\s*version|clean|censored\s*version|censored|edited|radio\s*edit|цензур\p{L}*|без\s+мата|приличн\p{L}*\s+верси\p{L}*|(?:0|6|12|16)\+)(?:\)|\]|\s*$)/iu;
        for (let i = 0; i < 4; i++) {
            const next = cur.replace(re, "").trim();
            if (next === cur) break;
            cur = next;
        }
        return cur;
    }

    function detectExplicitCensorSignal(meta) {
        if (!meta || meta.isExplicit === true || isRecentlyResolvedExplicit(meta.uri)) {
            return { isCensored: false, reason: "" };
        }
        const rawTitle = stripSuffix(meta.title || "");
        const rawAlbum = String(meta.album || "").trim();
        if (/\*{2,}|[\p{L}]\*[\p{L}]/u.test(rawTitle)) {
            return { isCensored: true, reason: "masked_title" };
        }
        if (/(?:\(|\[|-\s*)(?:clean|censored|edited|clean\s*version|censored\s*version|цензур\p{L}*|без\s+мата)(?:\)|\]|\s*$)/iu.test(rawTitle)) {
            return { isCensored: true, reason: "clean_tag" };
        }
        if (/(?:\(|\[)(?:clean|censored|edited|clean\s*version|censored\s*version|цензур\p{L}*)(?:\)|\])/iu.test(rawAlbum)) {
            return { isCensored: true, reason: "clean_album" };
        }
        if (
            /(?:^|\s|[\(\[])(?:0|6|12|16)\+(?=$|[\)\]])/.test(rawAlbum) ||
            /(?:\(|\[)(?:0|6|12|16)\+(?:\)|\])/.test(rawTitle)
        ) {
            return { isCensored: true, reason: "age_censored" };
        }
        return { isCensored: false, reason: "" };
    }

    async function checkSpotifyTrackPlayability(uri) {
        if (typeof uri !== "string" || !uri.startsWith("spotify:track:")) return null;
        const trackId = uri.split(":")[2];
        if (!trackId || !Spicetify.CosmosAsync || typeof Spicetify.CosmosAsync.get !== "function") {
            return null;
        }
        try {
            const data = await Promise.race([
                Spicetify.CosmosAsync.get(`https://api.spotify.com/v1/tracks/${trackId}?market=from_token`),
                sleep(2500).then(() => null),
            ]);
            if (!data) return null;
            const title = stripSuffix(data.name || "");
            const artist = Array.isArray(data.artists)
                ? data.artists.map((a) => a && a.name).filter(Boolean).join(", ")
                : "";
            const album = String((data.album && data.album.name) || "").trim();
            const durationMs = Number.isFinite(Number(data.duration_ms)) && Number(data.duration_ms) > 0
                ? Math.round(Number(data.duration_ms))
                : 0;
            if (title || artist) {
                rememberBasicTrackMeta(uri, artist, title, album, durationMs);
            }
            const playable =
                data.is_playable !== false &&
                !(data.restrictions && data.restrictions.reason);
            return { playable, title, artist, album, durationMs };
        } catch (_) {
            return null;
        }
    }

    async function findSpotifyRelinkTrack(candidate, opts = {}) {
        if (!candidate || !candidate.title) return null;
        if (!Spicetify.CosmosAsync || typeof Spicetify.CosmosAsync.get !== "function") {
            return null;
        }

        const requireExplicit = Boolean(opts && opts.requireExplicit);
        const cleanTitle = stripCensorTagsForMatch(candidate.title);
        const origNormTitle = normalizeText(cleanTitle);
        const origCoreTitle = normalizeText(stripTitleParens(cleanTitle));
        if (!origNormTitle && origCoreTitle.length < 2) return null;

        const origArtists = splitArtists(candidate.artist || "");
        const primaryArtist = origArtists[0] || "";
        const normOrigArtists = origArtists.map((a) => normalizeText(a)).filter(Boolean);
        const origHasNonOriginalKeyword = NON_ORIGINAL_TITLE_RE.test(cleanTitle);
        const origDurationMs = Number(candidate.durationMs) || 0;

        const safeQuote = (s) => String(s || "").replace(/"/g, " ").trim();
        const queries = [];
        if (primaryArtist) {
            queries.push(`track:"${safeQuote(cleanTitle)}" artist:"${safeQuote(primaryArtist)}"`);
            queries.push(`${safeQuote(primaryArtist)} ${safeQuote(cleanTitle)}`);
        } else {
            queries.push(safeQuote(cleanTitle));
        }

        const scoreTrackList = (items) => {
            let best = null;
            let bestScore = -Infinity;
            for (const t of items) {
                if (!t || typeof t.uri !== "string" || !t.uri.startsWith("spotify:track:")) continue;
                if (candidate.uri && t.uri === candidate.uri) continue;
                if (isRelinkBlacklisted(t.uri)) continue;
                if (t.is_playable === false || (t.restrictions && t.restrictions.reason)) continue;
                if (requireExplicit && t.explicit !== true) continue;

                const tTitle = stripSuffix(t.name || "");
                if (!origHasNonOriginalKeyword && NON_ORIGINAL_TITLE_RE.test(tTitle)) continue;

                const normTTitle = normalizeText(tTitle);
                const normTCore = normalizeText(stripTitleParens(tTitle));
                const fullTitleMatch = Boolean(origNormTitle && normTTitle === origNormTitle);
                const coreTitleMatch = Boolean(origCoreTitle.length >= 2 && normTCore === origCoreTitle);
                if (!fullTitleMatch && !coreTitleMatch) continue;

                const tArtists = Array.isArray(t.artists)
                    ? t.artists.map((a) => a && a.name).filter(Boolean)
                    : [];
                const normTArtists = tArtists.map((a) => normalizeText(a)).filter(Boolean);

                if (normOrigArtists.length > 0) {
                    const artistMatched = normTArtists.some((ta) =>
                        normOrigArtists.some(
                            (oa) =>
                                ta === oa ||
                                (ta.length >= 3 && oa.length >= 3 && (ta.includes(oa) || oa.includes(ta)))
                        )
                    );
                    if (!artistMatched) continue;
                }

                const tDurationMs = Number(t.duration_ms) || 0;
                if (origDurationMs > 0 && tDurationMs > 0 && Math.abs(tDurationMs - origDurationMs) > 15000) {
                    continue;
                }

                let score = 0;
                if (fullTitleMatch) score += 20;
                if (t.is_playable === true) score += 10;
                const normPrimary = normalizeText(primaryArtist);
                if (normPrimary && normTArtists.some((ta) => ta === normPrimary)) score += 10;
                if (t.explicit === true) score += 5;
                score += Math.min(5, (Number(t.popularity) || 0) / 20);
                if (origDurationMs > 0 && tDurationMs > 0 && Math.abs(tDurationMs - origDurationMs) <= 3000) {
                    score += 5;
                }

                if (score > bestScore) {
                    bestScore = score;
                    best = {
                        uri: t.uri,
                        title: tTitle,
                        artist: tArtists.join(", "),
                        durationMs: tDurationMs,
                    };
                }
            }
            return best;
        };

        for (const q of queries) {
            if (!q) continue;
            try {
                const url = `https://api.spotify.com/v1/search?type=track&limit=10&market=from_token&q=${encodeURIComponent(q)}`;
                const res = await Promise.race([
                    Spicetify.CosmosAsync.get(url),
                    sleep(3000).then(() => null),
                ]);
                const items = res && res.tracks && Array.isArray(res.tracks.items) ? res.tracks.items : [];
                const hit = scoreTrackList(items);
                if (hit) return hit;
            } catch (_) {}
        }

        return null;
    }

    async function tryRecoverViaSpotCensorDb(candidate, opId) {
        if (!candidate) return false;
        if (!daemonOnline) {
            await fetchStatus();
        }
        if (!daemonOnline || !enabled) {
            return false;
        }

        const artists = splitArtists(candidate.artist || "");
        const title = stripSuffix(candidate.title || "");
        const uri = typeof candidate.uri === "string" ? candidate.uri : "";
        if (!uri && (!title || artists.length === 0)) {
            return false;
        }

        const meta = {
            uri,
            title,
            artists,
            album: candidate.album || null,
            durationMs: candidate.durationMs || null,
        };

        let matchRes;
        try {
            matchRes = await apiPost("/api/match", meta);
        } catch (_) {
            daemonOnline = false;
            return false;
        }
        if (opId !== unavailableRecoveryOpId) return false;
        if (!matchRes || !matchRes.matched || matchRes.ignored) {
            return false;
        }

        let prepRes;
        if (matchRes.alreadyCached && matchRes.localTitle && matchRes.localArtist) {
            prepRes = {
                matched: true,
                ready: true,
                ymId: matchRes.ymId,
                localTitle: matchRes.localTitle,
                localArtist: matchRes.localArtist,
                localAlbum: matchRes.localAlbum,
                alreadyCached: true,
            };
        } else {
            notify("SpotCensor: трек недоступен — загружаю из базы...");
            try {
                prepRes = await apiPost("/api/prepare", meta);
            } catch (_) {
                return false;
            }
        }

        if (opId !== unavailableRecoveryOpId || !prepRes || !prepRes.ready) {
            return false;
        }

        try {
            await ensureLocalFilesReady(tracksDir);
            const localTrack = await waitForLocalTrack(prepRes.localTitle, prepRes.localArtist);
            if (!localTrack || opId !== unavailableRecoveryOpId) {
                return false;
            }

            const label = formatTrackLabel({ artist: artists.join(", "), title }) || formatTrackLabel(prepRes);
            if (uri.startsWith("spotify:track:")) {
                rememberOriginalTrackId(localTrack.uri, uri, title, artists.join(", "));
            }
            if (typeof window.__spotcensorWaveRegisterReplacement === "function") {
                try {
                    window.__spotcensorWaveRegisterReplacement(uri, localTrack.uri);
                } catch (_) {}
            }

            lastHandledUri = uri || localTrack.uri;
            lastHandledAt = Date.now();
            const swapped = await swapToLocalTrack(localTrack.uri);
            if (swapped && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
            if (swapped) {
                extLog("info", `Recovered unavailable track via SpotCensor DB/Custom: ${label || uri} -> ${localTrack.uri}`);
                notify(`SpotCensor: включена локальная версия (${label || title})`);
            }
            return swapped;
        } catch (_) {
            return false;
        }
    }

    async function tryRecoverViaSoundCloud(candidate, isStillValid, saveToCustom = true) {
        if (!candidate) return { ok: false, res: null };
        if (!daemonOnline) {
            await fetchStatus();
        }
        if (!daemonOnline) {
            return { ok: false, res: null };
        }

        const stillValid = () => (typeof isStillValid === "function" ? Boolean(isStillValid()) : true);

        const artists = splitArtists(candidate.artist || "");
        const title = stripSuffix(candidate.title || "");
        const uri = typeof candidate.uri === "string" ? candidate.uri : "";
        if (!title && !uri) {
            return { ok: false, res: null };
        }

        let res;
        try {
            res = await apiPost("/api/soundcloud/prepare", {
                uri,
                title,
                artists,
                album: candidate.album || null,
                durationMs: candidate.durationMs || null,
                saveToCustom: Boolean(saveToCustom),
            });
        } catch (_) {
            daemonOnline = false;
            return { ok: false, res: null };
        }

        if (!stillValid()) {
            return { ok: false, res };
        }
        if (!res || !res.ready || !res.localTitle || !res.localArtist) {
            return { ok: false, res };
        }

        try {
            await ensureLocalFilesReady(tracksDir);
            const localTrack = await waitForLocalTrack(res.localTitle, res.localArtist);
            if (!localTrack) {
                return { ok: false, res };
            }
            if (!stillValid()) {
                return { ok: false, res };
            }

            const label = formatTrackLabel({ artist: artists.join(", "), title }) || formatTrackLabel(res);
            if (uri.startsWith("spotify:track:")) {
                rememberOriginalTrackId(localTrack.uri, uri, title, artists.join(", "));
            }
            if (candidate.coverUrl) {
                rememberOriginalCoverUrl(localTrack.uri, title, artists.join(", "), candidate.coverUrl);
            }
            if (typeof window.__spotcensorWaveRegisterReplacement === "function") {
                try {
                    window.__spotcensorWaveRegisterReplacement(uri, localTrack.uri);
                } catch (_) {}
            }

            lastHandledUri = uri || localTrack.uri;
            lastHandledAt = Date.now();
            const swapped = await swapToLocalTrack(localTrack.uri);
            if (swapped && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
            if (swapped) {
                extLog(
                    "info",
                    `Replaced track via SoundCloud: ${label || uri} -> sc:${res.scTitle || ""} (${localTrack.uri})`
                );
            }
            return { ok: swapped, res };
        } catch (_) {
            return { ok: false, res };
        }
    }

    function getRecoveryKey(candidate) {
        if (!candidate) return "";
        const key =
            candidate.uri ||
            `${normalizeText(candidate.artist || "")}|${normalizeText(candidate.title || "")}`;
        return key && key !== "|" ? key : "";
    }

    function enqueueFallbackUnavailableSnackbar(baseMessage, candidate) {
        const finalMsg = appendTrackToUnavailableMessage(
            baseMessage,
            candidate && candidate.artist,
            candidate && candidate.title
        );
        markHandledUnavailableMessage(finalMsg);
        if (Spicetify.Snackbar && typeof Spicetify.Snackbar.enqueueSnackbar === "function") {
            try {
                Spicetify.Snackbar.enqueueSnackbar(finalMsg);
                return;
            } catch (_) {}
        }
        if (typeof Spicetify.showNotification === "function") {
            Spicetify.showNotification(finalMsg, true);
        }
    }

    async function showUnavailableWindowsToast(baseMessage, candidate) {
        const cleanBase = String(baseMessage || "Этот трек недоступен.").trim();
        const label = formatTrackLabel(candidate);
        const toastBody = label ? `${label}\n${cleanBase}` : cleanBase;

        const now = Date.now();
        const prevAt = recentWindowsUnavailableNotifs.get(toastBody);
        if (prevAt && now - prevAt < WINDOWS_UNAVAILABLE_DEDUP_MS) {
            return true;
        }
        if (recentWindowsUnavailableNotifs.size >= 100) {
            recentWindowsUnavailableNotifs.delete(recentWindowsUnavailableNotifs.keys().next().value);
        }
        recentWindowsUnavailableNotifs.set(toastBody, now);

        try {
            const res = await Promise.race([
                apiPost("/api/notify", {
                    title: "SpotCensor — Трек недоступен",
                    message: toastBody,
                    warning: false,
                    silent: true,
                }),
                sleep(2000).then(() => null),
            ]);
            if (res && res.shown) {
                extLog("info", `Windows toast shown: ${label || cleanBase}`);
                return true;
            }
        } catch (_) {}

        enqueueFallbackUnavailableSnackbar(baseMessage, candidate);
        return false;
    }

    function showDeferredUnavailableToast(baseMessage, candidate) {
        void showUnavailableWindowsToast(baseMessage, candidate);
    }

    async function runUnavailableRecovery(initialCandidate, opId, key) {
        let candidate = enrichCandidateWithCache(initialCandidate);
        let recovered = false;

        try {
            if (!candidate) return false;

            if (candidate.uri && candidate.uri.startsWith("spotify:local:")) {
                lastLocalFailureAt = Date.now();
                const origUri = resolveOriginalUri(candidate.uri);
                if (origUri && origUri.startsWith("spotify:track:")) {
                    tempBypassUri = origUri;
                    tempBypassUntil = Date.now() + 15000;
                    extLog("warn", `Local replacement failed to play, reverting to Spotify original: ${origUri}`);
                    installingReplacementUri = origUri;
                    const reverted = await playReplacementTrackUri(origUri);
                    recovered = Boolean(reverted);
                } else {
                    extLog("warn", `Local track failed to play, skipping recovery loop: ${candidate.uri}`);
                }
                return recovered;
            }

            if (
                candidate.uri &&
                candidate.uri.startsWith("spotify:track:") &&
                (!candidate.title || !candidate.artist || !candidate.durationMs)
            ) {
                const fetched = await fetchTrackLabelByUri(candidate.uri);
                if (opId !== unavailableRecoveryOpId) return false;
                if (fetched) {
                    candidate = {
                        uri: candidate.uri,
                        artist: candidate.artist || fetched.artist || "",
                        title: candidate.title || fetched.title || "",
                        album: candidate.album || fetched.album || "",
                        durationMs: candidate.durationMs || fetched.durationMs || 0,
                        source: candidate.source || "",
                    };
                }
            }

            if (opId !== unavailableRecoveryOpId) return false;
            if (await tryRecoverViaSpotCensorDb(candidate, opId)) {
                recovered = true;
                return true;
            }

            if (opId !== unavailableRecoveryOpId) return false;
            const relink = await findSpotifyRelinkTrack(candidate);
            if (relink && opId === unavailableRecoveryOpId) {
                if (typeof window.__spotcensorWaveRegisterReplacement === "function") {
                    try {
                        window.__spotcensorWaveRegisterReplacement(candidate.uri, relink.uri);
                    } catch (_) {}
                }
                const label = formatTrackLabel(relink) || formatTrackLabel(candidate);
                extLog("info", `Relinked unavailable track in Spotify: ${label} (${candidate.uri || "none"} -> ${relink.uri})`);
                installingReplacementUri = relink.uri;
                const ok = await playReplacementTrackUri(relink.uri);
                if (ok) {
                    notify(`SpotCensor: включена доступная версия (${label})`);
                    recovered = true;
                    return true;
                }
                addRelinkBlacklist(relink.uri);
            }

            if (opId !== unavailableRecoveryOpId) return false;
            const canTryAutoSoundCloud =
                candidate.uri &&
                candidate.uri.startsWith("spotify:track:") &&
                (candidate.source !== "queue_guess" || Date.now() - lastLocalFailureAt >= 5000);
            if (canTryAutoSoundCloud) {
                if (candidate.source !== "error" && candidate.source !== "state") {
                    const playCheck = await checkSpotifyTrackPlayability(candidate.uri);
                    if (opId !== unavailableRecoveryOpId) return false;
                    if (playCheck && playCheck.playable === true) {
                        extLog("info", `Skipping SoundCloud fallback — track is playable in Spotify: ${candidate.uri}`);
                        return false;
                    }
                }
                const scAttempt = await tryRecoverViaSoundCloud(
                    candidate,
                    () => opId === unavailableRecoveryOpId,
                    true
                );
                if (scAttempt.ok) {
                    const label = formatTrackLabel(candidate) || (scAttempt.res && scAttempt.res.scTitle) || "";
                    notify(`SpotCensor: найдено на SoundCloud (${label})`);
                    recovered = true;
                    return true;
                }
            }
            return false;
        } finally {
            installingReplacementUri = "";
            if (key) {
                if (recovered || opId === unavailableRecoveryOpId) {
                    if (recentRecoveryResults.size >= 200) {
                        const oldestRes = recentRecoveryResults.keys().next().value;
                        recentRecoveryResults.delete(oldestRes);
                    }
                    recentRecoveryResults.set(key, { recovered, at: Date.now() });
                }

                const active = activeRecoveries.get(key);
                if (active && active.opId === opId) {
                    activeRecoveries.delete(key);
                    if (!recovered && opId === unavailableRecoveryOpId && active.deferredMessage) {
                        showDeferredUnavailableToast(active.deferredMessage, candidate || active.candidate);
                    }
                }
            }
        }
    }

    function scheduleUnavailableRecovery(initialCandidate, deferredMessage = null) {
        const candidate = enrichCandidateWithCache(initialCandidate);
        if (!candidate) return "show";

        const key = getRecoveryKey(candidate);
        if (!key) return "show";

        const existingActive = activeRecoveries.get(key);
        if (existingActive) {
            if (deferredMessage && !existingActive.deferredMessage) {
                existingActive.deferredMessage = deferredMessage;
            }
            return "pending";
        }

        const now = Date.now();
        const prevResult = recentRecoveryResults.get(key);
        if (prevResult && now - prevResult.at < RECOVERY_COOLDOWN_MS) {
            return prevResult.recovered ? "suppressed" : "show";
        }

        const prevAt = recentRecoveryAttempts.get(key);
        if (prevAt && now - prevAt < RECOVERY_COOLDOWN_MS) {
            return "show";
        }
        if (recentRecoveryAttempts.size >= 200) {
            const oldestKey = recentRecoveryAttempts.keys().next().value;
            recentRecoveryAttempts.delete(oldestKey);
        }
        recentRecoveryAttempts.set(key, now);

        if (candidate.uri && candidate.uri.startsWith("spotify:track:")) {
            addRelinkBlacklist(candidate.uri);
        }

        const opId = ++unavailableRecoveryOpId;
        activeRecoveries.set(key, {
            opId,
            deferredMessage: deferredMessage || null,
            candidate,
        });
        void runUnavailableRecovery(candidate, opId, key);
        return "pending";
    }

    function processSnackItemForUnavailableTrack(snack) {
        if (!snack || processedSnackObjects.has(snack) || typeof snack.message !== "string") {
            return { suppress: false, snack };
        }
        processedSnackObjects.add(snack);
        if (!isUnavailableTrackMessage(snack.message)) {
            return { suppress: false, snack };
        }

        const candidate = resolveUnavailableTrackCandidate();
        if (!candidate) {
            void showUnavailableWindowsToast(snack.message, null);
            return { suppress: true, snack };
        }

        const skipRecent =
            lastSkippedErrorReason && Date.now() - lastSkippedErrorReason.at <= UNAVAILABLE_SIGNAL_TTL_MS;
        if (!skipRecent) {
            const decision = scheduleUnavailableRecovery(candidate, snack.message);
            if (decision === "pending" || decision === "suppressed") {
                return { suppress: true, snack };
            }
        }

        if (candidate.artist || candidate.title) {
            void showUnavailableWindowsToast(snack.message, candidate);
        } else if (candidate.uri && candidate.uri.startsWith("spotify:track:")) {
            void fetchTrackLabelByUri(candidate.uri).then((resolved) => {
                void showUnavailableWindowsToast(snack.message, resolved || candidate);
            });
        } else {
            void showUnavailableWindowsToast(snack.message, candidate);
        }
        return { suppress: true, snack };
    }

    function patchSnackbarInstance(inst) {
        if (!inst || typeof inst.handleDisplaySnack !== "function") {
            return false;
        }
        if (inst.handleDisplaySnack.__scUnavailableWrapped) {
            realSnackbarInstance = inst;
            snackbarPatchInstalled = true;
            return true;
        }
        const origHandleDisplaySnack = inst.handleDisplaySnack;
        const wrappedHandleDisplaySnack = function (nextState) {
            const transformList = (list) => {
                const out = [];
                for (const snack of list) {
                    try {
                        const res = processSnackItemForUnavailableTrack(snack);
                        if (!res.suppress) out.push(res.snack);
                    } catch (_) {
                        out.push(snack);
                    }
                }
                return out;
            };
            try {
                if (nextState && Array.isArray(nextState.queue)) {
                    nextState.queue = transformList(nextState.queue);
                }
                if (nextState && Array.isArray(nextState.snacks)) {
                    nextState.snacks = transformList(nextState.snacks);
                }
            } catch (_) {}
            return origHandleDisplaySnack.apply(this, arguments);
        };
        wrappedHandleDisplaySnack.__scUnavailableWrapped = true;
        inst.handleDisplaySnack = wrappedHandleDisplaySnack;
        realSnackbarInstance = inst;
        snackbarPatchInstalled = true;
        extLog("info", "Patched live SnackbarProvider instance");
        return true;
    }

    function findAndPatchRealSnackbarViaFiber(ProviderClass) {
        if (!ProviderClass) return false;
        const roots = [
            document.getElementById("main"),
            document.querySelector(".Root__top-container"),
            document.body && document.body.firstElementChild,
        ].filter(Boolean);

        let rootFiber = null;
        for (const el of roots) {
            const keys = Object.keys(el);
            const containerKey = keys.find((k) => k.startsWith("__reactContainer$"));
            if (containerKey && el[containerKey]) {
                const val = el[containerKey];
                rootFiber = val.current || (val._internalRoot && val._internalRoot.current) || val;
                if (rootFiber) break;
            }
            const fiberKey = keys.find((k) => k.startsWith("__reactFiber$"));
            if (fiberKey && el[fiberKey]) {
                let f = el[fiberKey];
                while (f.return) f = f.return;
                rootFiber = f;
                break;
            }
        }
        if (!rootFiber) return false;

        let patched = false;
        const stack = [rootFiber];
        let visited = 0;
        while (stack.length > 0 && visited < 6000) {
            const fiber = stack.pop();
            if (!fiber) continue;
            visited += 1;
            if (fiber.type === ProviderClass && fiber.stateNode) {
                if (patchSnackbarInstance(fiber.stateNode)) {
                    patched = true;
                }
            }
            if (fiber.sibling) stack.push(fiber.sibling);
            if (fiber.child) stack.push(fiber.child);
        }
        return patched;
    }

    function installSnackbarPatch() {
        const Snackbar = Spicetify.Snackbar;
        const ProviderClass = Snackbar && Snackbar.SnackbarProvider;

        if (ProviderClass && ProviderClass.prototype && typeof ProviderClass.prototype.render === "function") {
            if (!ProviderClass.prototype.render.__scUnavailableWrapped) {
                const origRender = ProviderClass.prototype.render;
                const wrappedRender = function () {
                    patchSnackbarInstance(this);
                    const prevState = this.state;
                    const snacks = prevState && Array.isArray(prevState.snacks) ? prevState.snacks : null;
                    if (!snacks || snacks.length === 0) {
                        return origRender.apply(this, arguments);
                    }
                    const suppressedIds = [];
                    const keptSnacks = [];
                    for (const snack of snacks) {
                        try {
                            const res = processSnackItemForUnavailableTrack(snack);
                            if (res.suppress) {
                                if (snack && snack.id !== undefined && snack.id !== null) {
                                    suppressedIds.push(snack.id);
                                }
                            } else {
                                keptSnacks.push(res.snack);
                            }
                        } catch (_) {
                            keptSnacks.push(snack);
                        }
                    }
                    if (suppressedIds.length > 0) {
                        const inst = this;
                        const idSet = new Set(suppressedIds);
                        queueMicrotask(() => {
                            try {
                                if (typeof inst.setState === "function") {
                                    inst.setState((s) => {
                                        if (!s || !Array.isArray(s.snacks)) return null;
                                        const next = s.snacks.filter((x) => !x || !idSet.has(x.id));
                                        return next.length === s.snacks.length ? null : { snacks: next };
                                    });
                                }
                            } catch (_) {}
                        });
                        this.state = Object.assign({}, prevState, { snacks: keptSnacks });
                        try {
                            return origRender.apply(this, arguments);
                        } finally {
                            this.state = prevState;
                        }
                    }
                    return origRender.apply(this, arguments);
                };
                wrappedRender.__scUnavailableWrapped = true;
                ProviderClass.prototype.render = wrappedRender;
            }
            snackbarProtoPatched = true;
            findAndPatchRealSnackbarViaFiber(ProviderClass);
        }

        if (Snackbar && typeof Snackbar.handleDisplaySnack === "function") {
            patchSnackbarInstance(Snackbar);
        }

        if (!snackbarProtoPatched && snackbarPatchRetries < 30) {
            snackbarPatchRetries += 1;
            setTimeout(installSnackbarPatch, 400);
        }
    }

    function handleDomSnackbarElement(el) {
        if (!el || el.nodeType !== 1 || el.dataset.scEnriched === "1") return;
        const textNodes = findUnavailableSnackbarTextNodes(el);
        if (textNodes.length === 0) return;

        el.dataset.scEnriched = "1";
        const rawMsg = textNodes[0] && textNodes[0].nodeValue ? textNodes[0].nodeValue : "";
        const candidate = resolveUnavailableTrackCandidate();

        el.style.display = "none";
        markHandledUnavailableMessage(rawMsg);
        if (candidate && (candidate.artist || candidate.title)) {
            void showUnavailableWindowsToast(rawMsg, candidate);
        } else if (candidate && candidate.uri && candidate.uri.startsWith("spotify:track:")) {
            void fetchTrackLabelByUri(candidate.uri).then((resolved) => {
                void showUnavailableWindowsToast(rawMsg, resolved || candidate);
            });
        } else {
            void showUnavailableWindowsToast(rawMsg, candidate);
        }
    }

    function installSnackbarDomObserver() {
        if (!document.body || typeof MutationObserver !== "function") return;
        const selector = '.notistack-Snackbar, [role="alert"], #notistack-snackbar';
        const looksLikeSnackbarRoot = (el) => {
            const cls = typeof el.className === "string" ? el.className : "";
            const id = el.id || "";
            const role = el.getAttribute ? el.getAttribute("role") : "";
            return (
                cls.includes("notistack") ||
                cls.includes("Snackbar") ||
                id.includes("snackbar") ||
                role === "alert" ||
                (typeof el.querySelector === "function" && Boolean(el.querySelector('[role="alert"]')))
            );
        };
        const observer = new MutationObserver((mutations) => {
            if (snackbarPatchInstalled && snackbarProtoPatched) return;
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (!node || node.nodeType !== 1 || !looksLikeSnackbarRoot(node)) continue;
                    if (typeof node.matches === "function" && node.matches(selector)) {
                        handleDomSnackbarElement(node);
                    }
                    if (typeof node.querySelectorAll === "function") {
                        const found = node.querySelectorAll(selector);
                        for (const el of found) {
                            handleDomSnackbarElement(el);
                        }
                    }
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    function installUnavailableTrackToastHook() {
        if (unavailableHookInstalled) return;
        unavailableHookInstalled = true;

        const PlayerAPI = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
        const events = PlayerAPI && typeof PlayerAPI.getEvents === "function" ? PlayerAPI.getEvents() : null;

        if (events && typeof events.addListener === "function") {
            events.addListener("update", (ev) => {
                const state = ev && ev.data ? ev.data : ev;
                if (!state) return;
                const currentInfo = extractBasicTrackInfo(state.item);
                const nextList = ingestTrackInfoList(state.nextItems);
                const prevList = ingestTrackInfoList(state.previousItems);
                lastPlayerState = { item: currentInfo };
                if (prevList.length > 0) {
                    prevItemsSnapshot = prevList;
                }
                if (nextList.length > 0 || (Array.isArray(state.nextItems) && state.nextItems.length === 0)) {
                    updateQueueSnapshots(nextList);
                }
            });

            events.addListener("queue_update", (ev) => {
                const data = ev && ev.data ? ev.data : ev;
                if (!data) return;
                extractBasicTrackInfo(data.current);
                const queued = ingestTrackInfoList(data.queued);
                const nextUp = ingestTrackInfoList(data.nextUp);
                const merged = queued.concat(nextUp);
                if (merged.length > 0 || (Array.isArray(data.queued) && Array.isArray(data.nextUp))) {
                    updateQueueSnapshots(merged);
                }
            });

            events.addListener("error", (ev) => {
                const err = ev && ev.data ? ev.data : ev;
                if (!err || typeof err !== "object") return;
                const code = String(err.code || "").toLowerCase();
                if (
                    code !== "one_track_unplayable" &&
                    code !== "one_track_unplayable_auto_stopped" &&
                    code !== "all_tracks_unplayable_auto_stopped"
                ) {
                    return;
                }
                const reasons = Array.isArray(err.reasons)
                    ? err.reasons.map((r) => String(r).toLowerCase())
                    : [];
                const skipReasons = [
                    "banned_by_user_track",
                    "banned_by_user_artist",
                    "not_available_offline",
                    "not_available_in_non_premium",
                    "user_capping_reached",
                    "explicit_content_filtered",
                ];
                if (reasons.some((r) => skipReasons.includes(r))) {
                    lastSkippedErrorReason = { reason: reasons.join(","), at: Date.now() };
                    return;
                }
                const candidate = resolveUnavailableTrackCandidate();
                if (candidate) {
                    scheduleUnavailableRecovery(candidate);
                }
            });
        }

        const contextPlayer = PlayerAPI && PlayerAPI._contextPlayer;
        if (contextPlayer && typeof contextPlayer.getError === "function") {
            try {
                contextPlayer.getError({}, (rawErr) => {
                    if (!rawErr || typeof rawErr !== "object") return;
                    const errData = rawErr.data && typeof rawErr.data === "object" ? rawErr.data : {};
                    const dataKeys = Object.keys(errData);
                    const uriRegex = /spotify:(?:track|local):[^\s,"']+/;
                    let uri = "";
                    for (const key of dataKeys) {
                        const match = String(errData[key] || "").match(uriRegex);
                        if (match) {
                            uri = match[0];
                            break;
                        }
                    }
                    if (!uri && rawErr.message) {
                        const match = String(rawErr.message).match(uriRegex);
                        if (match) uri = match[0];
                    }
                    const artist = String(errData.artist_name || errData.artist || "").trim();
                    const title = stripSuffix(errData.track_name || errData.title || "");
                    if (uri && (artist || title)) {
                        rememberBasicTrackMeta(uri, artist, title);
                    }
                    if (uri && uri.startsWith("spotify:local:")) {
                        lastLocalFailureAt = Date.now();
                    }
                    lastRawError = {
                        uri,
                        artist,
                        title,
                        code: rawErr.code,
                        at: Date.now(),
                    };
                    if (uri || dataKeys.length > 0) {
                        extLog(
                            "info",
                            `Playback error signal code=${String(rawErr.code)} keys=[${dataKeys.join(",")}] uri=${uri || "none"}`
                        );
                    }
                });
            } catch (_) {}
        }

        if (PlayerAPI) {
            if (typeof PlayerAPI.play === "function" && !PlayerAPI.play.__scUnavailableWrapped) {
                const origPlay = PlayerAPI.play;
                const wrappedPlay = function (context, origin, options) {
                    try {
                        const targetUri =
                            (options && options.skipTo && options.skipTo.uri) ||
                            (context && typeof context.uri === "string" && /^spotify:(?:track|local):/.test(context.uri)
                                ? context.uri
                                : "");
                        if (targetUri) {
                            lastPlayIntent = { uri: targetUri, at: Date.now() };
                        }
                    } catch (_) {}
                    return origPlay.apply(this, arguments);
                };
                wrappedPlay.__scUnavailableWrapped = true;
                PlayerAPI.play = wrappedPlay;
            }

            if (typeof PlayerAPI.skipTo === "function" && !PlayerAPI.skipTo.__scUnavailableWrapped) {
                const origSkipTo = PlayerAPI.skipTo;
                const wrappedSkipTo = function (track) {
                    try {
                        const targetUri = track && typeof track.uri === "string" ? track.uri : "";
                        if (targetUri) {
                            lastPlayIntent = { uri: targetUri, at: Date.now() };
                        }
                    } catch (_) {}
                    return origSkipTo.apply(this, arguments);
                };
                wrappedSkipTo.__scUnavailableWrapped = true;
                PlayerAPI.skipTo = wrappedSkipTo;
            }

            if (typeof PlayerAPI.skipToNext === "function" && !PlayerAPI.skipToNext.__scUnavailableWrapped) {
                const origSkipNext = PlayerAPI.skipToNext;
                const wrappedSkipNext = function () {
                    try {
                        const candidate =
                            currentQueueSnapshot[0] ||
                            (Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks)
                                ? extractBasicTrackInfo(Spicetify.Queue.nextTracks[0])
                                : null);
                        lastSkipDirection = { dir: "next", candidate, at: Date.now() };
                    } catch (_) {}
                    return origSkipNext.apply(this, arguments);
                };
                wrappedSkipNext.__scUnavailableWrapped = true;
                PlayerAPI.skipToNext = wrappedSkipNext;
            }

            if (typeof PlayerAPI.skipToPrevious === "function" && !PlayerAPI.skipToPrevious.__scUnavailableWrapped) {
                const origSkipPrev = PlayerAPI.skipToPrevious;
                const wrappedSkipPrev = function () {
                    try {
                        const candidate =
                            prevItemsSnapshot.length > 0
                                ? prevItemsSnapshot[prevItemsSnapshot.length - 1]
                                : null;
                        lastSkipDirection = { dir: "prev", candidate, at: Date.now() };
                    } catch (_) {}
                    return origSkipPrev.apply(this, arguments);
                };
                wrappedSkipPrev.__scUnavailableWrapped = true;
                PlayerAPI.skipToPrevious = wrappedSkipPrev;
            }
        }

        const recordClickedRow = (e) => {
            const row =
                e.target && typeof e.target.closest === "function"
                    ? e.target.closest('[data-testid="tracklist-row"]')
                    : null;
            if (!row) return;
            const info = extractTracklistRowLabel(row);
            if (info) {
                lastClickedRowTrack = {
                    uri: info.uri || "",
                    artist: info.artist || "",
                    title: info.title || "",
                    at: Date.now(),
                };
            }
        };
        document.addEventListener("mousedown", recordClickedRow, { capture: true, passive: true });
        document.addEventListener("click", recordClickedRow, { capture: true, passive: true });

        installSnackbarPatch();
        installSnackbarDomObserver();
    }

    function registerContextMenus() {
        const isTrackUri = (uris) =>
            Array.isArray(uris) && uris.length === 1 && typeof uris[0] === "string" && uris[0].startsWith("spotify:track:");
        const isLocalMappedUri = (uris) =>
            Array.isArray(uris) && uris.length === 1 && typeof uris[0] === "string" && uris[0].startsWith("spotify:local:") && Boolean(resolveOriginalUri(uris[0]));
        const hasOriginalUri = (uris) =>
            Array.isArray(uris) && uris.length === 1 && Boolean(resolveOriginalUri(uris[0]));

        new Spicetify.ContextMenu.Item(
            "SpotCensor: лайкнуть оригинал в Spotify",
            async (uris) => {
                const origUri = resolveOriginalUri(uris[0]);
                const LibraryAPI = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
                if (!origUri || !LibraryAPI || typeof LibraryAPI.add !== "function") return;
                try {
                    await LibraryAPI.add({ uris: [origUri] });
                    await syncLocalLikeButton();
                    notify("SpotCensor: добавлено в любимые треки");
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: не удалось поставить лайк", true);
                }
            },
            isLocalMappedUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: переключить на версию Spotify",
            async (uris) => {
                const origUri = resolveOriginalUri(uris[0]);
                if (!origUri) return;
                tempBypassUri = origUri;
                tempBypassUntil = Date.now() + 10000;
                if (typeof Spicetify.Player.playUri === "function") {
                    await Spicetify.Player.playUri(origUri);
                }
            },
            isLocalMappedUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: игнорировать трек",
            async (uris) => {
                const origUri = resolveOriginalUri(uris[0]);
                if (!origUri) return;
                try {
                    await apiPost("/api/ignore", { uri: origUri, ignore: true });
                    Spicetify.showNotification("SpotCensor: трек добавлен в исключения");
                    if (uris[0].startsWith("spotify:local:") && typeof Spicetify.Player.playUri === "function") {
                        tempBypassUri = origUri;
                        tempBypassUntil = Date.now() + 10000;
                        await Spicetify.Player.playUri(origUri);
                    }
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: служба не запущена", true);
                }
            },
            hasOriginalUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: вернуть подмену",
            async (uris) => {
                try {
                    await apiPost("/api/ignore", { uri: uris[0], ignore: false });
                    Spicetify.showNotification("SpotCensor: подмена снова включена");
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: служба не запущена", true);
                }
            },
            isTrackUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: найти оригинал (SoundCloud)",
            async (uris) => {
                const targetUri = uris[0];
                if (!targetUri) return;
                let candidate = null;
                const currentItem = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
                if (currentItem && currentItem.uri === targetUri) {
                    const meta = extractTrackMeta(currentItem);
                    if (meta) {
                        candidate = {
                            uri: meta.uri,
                            title: meta.title,
                            artist: meta.artists.join(", "),
                            album: meta.album || "",
                            durationMs: meta.durationMs || 0,
                            coverUrl: extractCoverUrl(currentItem),
                        };
                    }
                }
                if (!candidate || !candidate.title || !candidate.artist) {
                    const fetched = await fetchTrackLabelByUri(targetUri);
                    if (fetched) {
                        candidate = {
                            uri: targetUri,
                            title: fetched.title || "",
                            artist: fetched.artist || "",
                            album: fetched.album || "",
                            durationMs: fetched.durationMs || 0,
                        };
                    }
                }
                if (!candidate || !candidate.title) {
                    Spicetify.showNotification("SpotCensor: не удалось получить метаданные трека", true);
                    return;
                }

                Spicetify.showNotification("SpotCensor: ищу оригинал на SoundCloud...");
                const result = await tryRecoverViaSoundCloud(candidate, null, true);
                if (result.ok) {
                    Spicetify.showNotification("SpotCensor: оригинал загружен с SoundCloud и сохранён в Custom");
                } else {
                    Spicetify.showNotification("SpotCensor: оригинал на SoundCloud не найден", true);
                }
            },
            isTrackUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: имя файла для Custom",
            async (uris) => {
                const id = uris[0].split(":")[2] || "";
                if (!id) return;
                const fileName = `${id}.mp3`;
                try {
                    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                        await navigator.clipboard.writeText(fileName);
                    }
                    Spicetify.showNotification(`Скопировано: ${fileName} (положите в папку Custom)`);
                } catch (_) {
                    Spicetify.showNotification(`Имя файла: ${fileName}`);
                }
            },
            isTrackUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: обновить базу",
            async () => {
                try {
                    await apiPost("/api/sync", {});
                    Spicetify.showNotification("SpotCensor: обновление базы запущено");
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: служба не запущена", true);
                }
            },
            () => true
        ).register();
    }

    async function init() {
        while (
            !window.Spicetify ||
            !Spicetify.Player ||
            !Spicetify.Platform ||
            !Spicetify.Platform.LocalFilesAPI ||
            !Spicetify.Platform.PlayerAPI ||
            !Spicetify.ContextMenu
        ) {
            await sleep(250);
        }

        await fetchStatus();
        if (daemonOnline && tracksDir) {
            try {
                await ensureLocalFilesReady(tracksDir);
            } catch (err) {
                console.warn("[SpotCensor] ensureLocalFilesReady on startup failed:", err);
            }
        }

        installUnavailableTrackToastHook();
        installLyricsHooks();
        registerContextMenus();
        Spicetify.Player.addEventListener("songchange", () => {
            void onSongChange();
        });

        let navTimer = null;
        const History = Spicetify.Platform && Spicetify.Platform.History;
        if (History && typeof History.listen === "function") {
            History.listen(() => {
                if (navTimer) clearTimeout(navTimer);
                navTimer = setTimeout(() => {
                    prefetchVisibleTracklist();
                }, 600);
            });
        }
        setTimeout(() => {
            prefetchVisibleTracklist();
        }, 1000);

        document.addEventListener(
            "click",
            (e) => {
                if (
                    e.target &&
                    typeof e.target.closest === "function" &&
                    e.target.closest('[data-testid="control-button-skip-back"]')
                ) {
                    lastBackIntentAt = Date.now();
                }
            },
            { capture: true, passive: true }
        );

        document.addEventListener(
            "mousedown",
            (e) => {
                if (!daemonOnline || !enabled) return;
                const row = e.target && typeof e.target.closest === "function"
                    ? e.target.closest('[data-testid="tracklist-row"]')
                    : null;
                if (!row) return;
                const meta = extractTracklistRowMeta(row);
                if (meta) {
                    void sendPrefetchBatch([meta]);
                }
            },
            { capture: true, passive: true }
        );

        setInterval(() => {
            void fetchStatus().then((st) => {
                if (st && st.tracksDir) {
                    void ensureLocalFilesReady(st.tracksDir).catch(() => {});
                }
            });
        }, STATUS_POLL_MS);

        console.log("[SpotCensor] Extension initialized. Daemon online:", daemonOnline, "enabled:", enabled);
        startCoverObserver();
        scheduleCoverArtSync();
        void syncLocalLikeButton();
        if (daemonOnline && Spicetify.Player.data && Spicetify.Player.data.item && Spicetify.Player.isPlaying()) {
            void onSongChange();
        }
    }

    void init();
})();
