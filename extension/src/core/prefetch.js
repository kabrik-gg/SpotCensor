    function extractTrackMeta(item) {
        if (!item) return null;
        const track = item.contextTrack || item;
        const uri = track.uri || "";
        if (!uri.startsWith("spotify:track:")) {
            return null;
        }
        const meta = track.metadata || {};
        const mediaType = String(
            item.mediaType || track.mediaType || meta.media_type || meta["media.type"] || ""
        ).toLowerCase();
        const isVideo =
            mediaType === "video" ||
            item.type === "video" ||
            track.type === "video" ||
            meta.is_music_video === "true" ||
            meta.is_music_video === true;
        if (isVideo) {
            return null;
        }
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

        const uri = titleEl ? extractTrackUriFromHref(titleEl.getAttribute("href")) : "";
        return { uri, title, artists, album: null, durationMs };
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
            const key = recordingKey(item);
            if (pendingPrefetch.has(key)) continue;
            const prevAt = prewarmedKeys.get(key);
            if (prevAt && now - prevAt < PREWARM_TTL_MS) {
                continue;
            }
            pendingPrefetch.add(key);
            fresh.push(item);
            if (fresh.length >= 8) break;
        }
        if (fresh.length > 0) {
            try {
                const response = await apiPost("/api/prefetch", { tracks: fresh });
                for (const [i, item] of fresh.entries()) {
                    if (!response.acceptedIndices?.includes(i)) continue;
                    if (prewarmedKeys.size >= 200) prewarmedKeys.delete(prewarmedKeys.keys().next().value);
                    prewarmedKeys.set(recordingKey(item), Date.now());
                }
            } catch (_) {
                // Leave failed requests eligible for retry.
            } finally {
                for (const item of fresh) pendingPrefetch.delete(recordingKey(item));
            }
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
