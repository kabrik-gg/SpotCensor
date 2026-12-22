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
    window.__spotcensorWasTrackRowClicked = (uri) =>
        Boolean(uri && lastClickedRowTrack && lastClickedRowTrack.uri === uri && Date.now() - lastClickedRowTrack.at < 2500);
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
        if (
            activeSwapAttempt &&
            now - activeSwapAttempt.at <= 3500 &&
            !(lastRawError && lastRawError.uri && now - lastRawError.at <= UNAVAILABLE_SIGNAL_TTL_MS) &&
            now - lastUserActionAt > 1200
        ) {
            const hit =
                enrichCandidateWithCache({ uri: activeSwapAttempt.localUri, artist: "", title: "" }) || {
                    uri: activeSwapAttempt.localUri,
                    artist: "",
                    title: "",
                    album: "",
                    durationMs: 0,
                };
            return withSource(hit, "swap_attempt");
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
