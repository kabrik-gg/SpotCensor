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
            headers: { "Content-Type": "application/json" },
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
        if (String(localTitle || "").trim().endsWith("(*)")) {
            const preferred = candidates.find((t) => String(t.name || "").trim().endsWith("(*)"));
            if (preferred) {
                return preferred;
            }
        }
        return candidates[0];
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

    async function swapToLocalTrack(localUri) {
        const PlayerAPI = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
        const nextItem = Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks)
            ? Spicetify.Queue.nextTracks[0]
            : null;
        const beforeTarget = nextItem && (nextItem.contextTrack || nextItem);

        // 1. Preferred: insert directly before next queued track and skip, preserving album/playlist context.
        if (PlayerAPI && typeof PlayerAPI.insertIntoQueue === "function" && beforeTarget && beforeTarget.uri) {
            try {
                await PlayerAPI.insertIntoQueue([{ uri: localUri }], { before: beforeTarget });
                if (typeof PlayerAPI.skipToNext === "function") {
                    await PlayerAPI.skipToNext();
                } else {
                    Spicetify.Player.next();
                }
                if (await waitForTrackUri(localUri, 600)) {
                    return true;
                }
            } catch (_) {}
        }

        // 2. Secondary: standard Spicetify queue insertion + next().
        if (typeof Spicetify.addToQueue === "function") {
            try {
                await Spicetify.addToQueue([{ uri: localUri }]);
                Spicetify.Player.next();
                if (await waitForTrackUri(localUri, 600)) {
                    return true;
                }
            } catch (_) {}
        }

        // 3. Play within local-files context (works reliably when switching from Search).
        if (PlayerAPI && typeof PlayerAPI.play === "function") {
            try {
                await PlayerAPI.play({ uri: "spotify:local-files" }, {}, { skipTo: { uri: localUri } });
                if (await waitForTrackUri(localUri, 600)) {
                    return true;
                }
            } catch (_) {}
        }

        // 4. Final fallback: play local URI directly.
        if (typeof Spicetify.Player.playUri === "function") {
            await Spicetify.Player.playUri(localUri);
            return waitForTrackUri(localUri, 400);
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
            (meta.duration ? Number(meta.duration) : null);

        if (!title || artists.length === 0) {
            return null;
        }
        return { uri, title, artists, album, durationMs };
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
        const currentItem = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        const curRawUri = (currentItem && (currentItem.uri || (currentItem.contextTrack && currentItem.contextTrack.uri))) || "";
        const prevSeenUri = lastSeenUri;
        if (curRawUri) {
            lastSeenUri = curRawUri;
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

        if (prevSeenUri === lastSwappedLocalUri && meta.uri === lastSwappedOrigUri) {
            const qNext = Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks)
                ? Spicetify.Queue.nextTracks[0]
                : null;
            const qNextUri = qNext && ((qNext.contextTrack && qNext.contextTrack.uri) || qNext.uri || "");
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

        const opId = ++currentOpId;
        void prefetchUpcoming();

        let matchRes;
        try {
            matchRes = await apiPost("/api/match", meta);
        } catch (_) {
            daemonOnline = false;
            return;
        }

        if (opId !== currentOpId) return;
        if (!matchRes || !matchRes.matched || matchRes.ignored) {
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
            try {
                prepRes = await apiPost("/api/prepare", meta);
            } catch (_) {
                if (wasPlaying && !Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
                return;
            }
        }

        if (opId !== currentOpId) return;
        const stillSameUri =
            Spicetify.Player.data &&
            Spicetify.Player.data.item &&
            Spicetify.Player.data.item.uri === meta.uri;
        if (!stillSameUri) {
            return;
        }

        if (!prepRes || !prepRes.ready) {
            if (prepRes && prepRes.error) {
                Spicetify.showNotification(`SpotCensor: ошибка загрузки (${prepRes.error})`, true);
            }
            if (wasPlaying && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
            return;
        }

        lastHandledUri = meta.uri;
        lastHandledAt = Date.now();

        try {
            await ensureLocalFilesReady(tracksDir);
            const localTrack = await waitForLocalTrack(prepRes.localTitle, prepRes.localArtist);
            if (opId !== currentOpId) return;

            if (!localTrack) {
                extLog("warn", `Local track timeout for "${prepRes.localTitle}" (${prepRes.localArtist})`);
                Spicetify.showNotification("SpotCensor: локальный файл не найден в индексе Spotify", true);
                if (wasPlaying && !Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
                return;
            }

            extLog("info", `Local track found: ${localTrack.uri}`);
            rememberOriginalTrackId(localTrack.uri, meta.uri, meta.title, meta.artists.join(", "));
            rememberOriginalCoverUrl(localTrack.uri, meta.title, meta.artists.join(", "), origCoverUrl);
            const swapped = await swapToLocalTrack(localTrack.uri);
            lastSwappedOrigUri = meta.uri;
            lastSwappedLocalUri = localTrack.uri;
            lastSeenUri = localTrack.uri;
            extLog(swapped ? "info" : "warn", `Swap ${swapped ? "succeeded" : "did not verify"} for ${localTrack.uri}`);
            if (wasPlaying && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }

            void apiPost("/api/record", {
                uri: meta.uri,
                title: meta.title,
                artist: meta.artists.join(", "),
                ymId: prepRes.ymId || "",
            }).catch(() => {});

            notify(`SpotCensor: ${meta.title} (оригинал)`);
        } catch (err) {
            extLog("error", `Swap failed: ${err && err.message}`);
            console.error("[SpotCensor] swap failed:", err);
            if (wasPlaying && !Spicetify.Player.isPlaying()) {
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
        const md = track.metadata || {};
        const raw =
            md.image_xlarge_url ||
            md.image_large_url ||
            md.image_url ||
            (track.album && Array.isArray(track.album.images) && track.album.images[0] && track.album.images[0].url) ||
            (Array.isArray(track.images) && track.images[0] && track.images[0].url) ||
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

    function applyCoverOverlay(container, coverUrl) {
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
            img.style.cssText =
                "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:inherit;z-index:3;pointer-events:none;";
            container.appendChild(img);
        }
        if (img.src !== coverUrl) {
            img.src = coverUrl;
        }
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
            return;
        }

        const widget = document.querySelector('[data-testid="now-playing-widget"]');
        applyCoverOverlay(findCoverContainerIn(widget, false), coverUrl);

        const rightSidebar = document.querySelector(".Root__right-sidebar");
        applyCoverOverlay(findCoverContainerIn(rightSidebar, true), coverUrl);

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
        const roots = [
            document.querySelector(".Root__now-playing-bar"),
            document.querySelector(".Root__right-sidebar"),
        ].filter(Boolean);
        const targets = roots.length > 0 ? roots : [document.body];
        const observer = new MutationObserver((mutations) => {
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
        });
        for (const t of targets) {
            observer.observe(t, { childList: true, subtree: true });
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

        const widget = document.querySelector('[data-testid="now-playing-widget"]');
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
