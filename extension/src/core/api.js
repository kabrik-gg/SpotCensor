    "use strict";

    const API_BASE = "http://127.0.0.1:41957";
    const STATUS_POLL_MS = 15000;
    const LOCAL_FIND_TIMEOUT_MS = 10000;

    let generation = null;
    let dbReady = false, dbSyncing = false, pendingMatch = "";
    const pendingPrefetch = new Set();
    function recordingKey(m) {
        return JSON.stringify([m.uri || "", m.artists.map(normalizeText), normalizeText(m.title),
            normalizeText(m.album), m.durationMs || 0]);
    }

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
    const FAILED_LOCAL_BYPASS_TTL_MS = 30 * 60 * 1000;
    const failedLocalBypassUris = new Map();
    let internalPlayerCallDepth = 0;
    let lastUserActionAt = 0;
    let activeSwapAttempt = null;
    let lastSwapAutoSkippedTo = null;
    let activeRecoveryMeta = null;

    function markFailedLocalBypass(uri) {
        if (!uri || !uri.startsWith("spotify:track:")) return;
        if (failedLocalBypassUris.size >= 200) {
            failedLocalBypassUris.delete(failedLocalBypassUris.keys().next().value);
        }
        failedLocalBypassUris.set(uri, Date.now());
    }

    function isFailedLocalBypassed(uri) {
        if (!uri) return false;
        const at = failedLocalBypassUris.get(uri);
        if (!at) return false;
        if (Date.now() - at > FAILED_LOCAL_BYPASS_TTL_MS) {
            failedLocalBypassUris.delete(uri);
            return false;
        }
        return true;
    }

    function clearFailedLocalBypass(uri) {
        if (uri) failedLocalBypassUris.delete(uri);
        else failedLocalBypassUris.clear();
    }

    async function runInternalPlayerCall(fn) {
        internalPlayerCallDepth += 1;
        try {
            return await fn();
        } finally {
            internalPlayerCallDepth = Math.max(0, internalPlayerCallDepth - 1);
        }
    }

    window.__spotcensorIsTempBypassed = (uri) =>
        Boolean(uri && ((uri === tempBypassUri && Date.now() < tempBypassUntil) || isFailedLocalBypassed(uri)));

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
        const res = await localFetch(path, {
            method: "GET",

            cache: "no-store",
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return res.json();
    }

    async function apiPost(path, payload) {
        const res = await localFetch(path, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify(payload || {}),
            cache: "no-store",
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return res.json();
    }

    function extLog() { /* Extension diagnostics stay out of persistent logs. */ }

    async function fetchStatus() {
        try {
            const st = await apiGet("/api/status");
            const retry = generation !== st.generation || !daemonOnline || (!enabled && st.enabled) || (!dbReady && st.ready) || (dbSyncing && !st.syncing);
            daemonOnline = true;
            generation = st.generation;
            dbReady = Boolean(st.ready);
            dbSyncing = Boolean(st.syncing);
            if (retry) lyricsCache.clear();
            if (generation !== null && generation !== st.generation) failedLocalBypassUris.clear();
            if (!st.enabled && enabled) unavailableRecoveryOpId++;
            if (retry && st.enabled && Spicetify.Player.isPlaying() && pendingMatch && pendingMatch === getCurrentPlayingUri()
                && (Spicetify.Player.getProgress?.() || 0) < 30000) {
                pendingMatch = "";
                queueMicrotask(() => void onSongChange());
            }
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
