    async function tryRecoverViaSpotCensorDb(candidate, opId, requeueCurrentUri = "") {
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
            const localTrack = await waitForLocalTrack(prepRes.localTitle, prepRes.localArtist, prepRes.localAlbum, candidate.durationMs);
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
            const swapped = await swapToLocalTrack(localTrack.uri, () => enabled && opId === unavailableRecoveryOpId, {
                origUri: uri,
                requeueCurrentUri,
            });
            if (swapped && getCurrentPlayingUri() === localTrack.uri && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
            if (swapped) {
                if (uri.startsWith("spotify:track:")) {
                    lastSwappedOrigUri = uri;
                    lastSwappedLocalUri = localTrack.uri;
                    lastSeenUri = localTrack.uri;
                }
                recordReplacement(candidate, prepRes.ymId);
                extLog("info", `Recovered unavailable track via SpotCensor DB/Custom: ${label || uri} -> ${localTrack.uri}`);
                notify(`SpotCensor: включена локальная версия (${label || title})`);
            }
            return swapped;
        } catch (_) {
            return false;
        }
    }

    async function tryRecoverViaSoundCloud(candidate, isStillValid, saveToAutomatic = true, manual = false, requeueCurrentUri = "") {
        if (!candidate) return { ok: false, res: null };
        if (!daemonOnline) {
            await fetchStatus();
        }
        if (!daemonOnline) {
            return { ok: false, res: null };
        }

        const stillValid = () => enabled && isStillValid();
        if (!stillValid()) return { ok:false, res:null };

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
                saveToAutomatic: Boolean(saveToAutomatic),
                manual,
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
            const localTrack = await waitForLocalTrack(res.localTitle, res.localArtist, res.localAlbum, candidate.durationMs);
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
            const swapped = await swapToLocalTrack(localTrack.uri, stillValid, {
                origUri: uri,
                requeueCurrentUri,
            });
            if (swapped && getCurrentPlayingUri() === localTrack.uri && !Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
            if (swapped) {
                if (uri.startsWith("spotify:track:")) {
                    lastSwappedOrigUri = uri;
                    lastSwappedLocalUri = localTrack.uri;
                    lastSeenUri = localTrack.uri;
                }
                recordReplacement(candidate, res.ymId);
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

    async function revertFailedLocalSwap(origUri, localUri, autoSkippedToUri, valid) {
        if (!enabled || !origUri || !origUri.startsWith("spotify:track:")) return false;
        markFailedLocalBypass(origUri);
        tempBypassUri = origUri;
        tempBypassUntil = Date.now() + 30000;
        lastSwappedOrigUri = "";
        lastSwappedLocalUri = "";
        if (activeSwapAttempt && activeSwapAttempt.localUri === localUri) {
            activeSwapAttempt = null;
        }
        if (typeof window.__spotcensorWaveUnregisterReplacement === "function") {
            try {
                window.__spotcensorWaveUnregisterReplacement(origUri, localUri, autoSkippedToUri || "");
            } catch (_) {}
        }
        if (getCurrentPlayingUri() === origUri) {
            if (!Spicetify.Player.isPlaying()) {
                Spicetify.Player.play();
            }
            notify("SpotCensor: локальный файл недоступен — играет версия с цензурой");
            return true;
        }
        installingReplacementUri = origUri;
        try {
            const curUri = getCurrentPlayingUri();
            const requeueUri =
                autoSkippedToUri && autoSkippedToUri !== origUri && autoSkippedToUri !== localUri
                    ? autoSkippedToUri
                    : curUri && curUri !== origUri && curUri !== localUri
                      ? curUri
                      : "";
            const reverted = await playReplacementTrackUri(origUri, valid, { requeueCurrentUri: requeueUri });
            if (reverted) {
                notify("SpotCensor: локальный файл недоступен — играет версия с цензурой");
            }
            return Boolean(reverted);
        } finally {
            if (installingReplacementUri === origUri) {
                installingReplacementUri = "";
            }
        }
    }

    async function runUnavailableRecovery(initialCandidate, opId, key) {
        let candidate = enrichCandidateWithCache(initialCandidate);
        let recovered = false;

        try {
            if (!candidate || !enabled) return false;
            const valid = () => enabled && opId === unavailableRecoveryOpId;

            if (candidate.uri && candidate.uri.startsWith("spotify:local:")) {
                lastLocalFailureAt = Date.now();
                const origUri =
                    (activeSwapAttempt && activeSwapAttempt.localUri === candidate.uri && activeSwapAttempt.origUri) ||
                    resolveOriginalUri(candidate.uri) ||
                    (lastSwappedLocalUri === candidate.uri ? lastSwappedOrigUri : "");
                if (origUri && origUri.startsWith("spotify:track:")) {
                    const autoSkipped =
                        (activeRecoveryMeta && activeRecoveryMeta.opId === opId && activeRecoveryMeta.autoSkippedToUri) || "";
                    extLog("warn", `Local replacement failed to play, reverting to Spotify original: ${origUri}`);
                    recovered = await revertFailedLocalSwap(origUri, candidate.uri, autoSkipped, valid);
                } else {
                    extLog("warn", `Local track failed to play, skipping recovery loop: ${candidate.uri}`);
                }
                return recovered;
            }

            const uri = resolveOriginalUri(candidate.uri) || candidate.uri || "";
            const policy = await apiPost("/api/recovery", { uri, title: candidate.title || "" }).catch(() => null);
            if (!policy?.allowed || !valid()) return false;

            const autoSkippedUri = () =>
                (activeRecoveryMeta && activeRecoveryMeta.opId === opId && activeRecoveryMeta.autoSkippedToUri) || "";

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
            if (await tryRecoverViaSpotCensorDb(candidate, opId, autoSkippedUri())) {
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
                if (relink.explicit) {
                    markResolvedExplicit(relink.uri);
                    tempBypassUri = relink.uri;
                    tempBypassUntil = Date.now() + 15000;
                }
                const label = formatTrackLabel(relink) || formatTrackLabel(candidate);
                extLog("info", `Relinked unavailable track in Spotify: ${label} (${candidate.uri || "none"} -> ${relink.uri})`);
                installingReplacementUri = relink.uri;
                const ok = await playReplacementTrackUri(relink.uri, valid, { requeueCurrentUri: autoSkippedUri() });
                if (ok) {
                    notify(
                        relink.explicit
                            ? `SpotCensor: включена доступная версия (${label})`
                            : `SpotCensor: включена версия с цензурой (${label})`
                    );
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
                    valid,
                    true,
                    false,
                    autoSkippedUri()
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
            const skippedUri =
                activeRecoveryMeta && activeRecoveryMeta.opId === opId ? activeRecoveryMeta.autoSkippedToUri : "";
            if (activeRecoveryMeta && activeRecoveryMeta.opId === opId) {
                activeRecoveryMeta = null;
            }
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
            if (!recovered && opId === unavailableRecoveryOpId && skippedUri && getCurrentPlayingUri() === skippedUri) {
                queueMicrotask(() => void onSongChange());
            }
        }
    }

    function scheduleUnavailableRecovery(initialCandidate, deferredMessage = null) {
        if (!enabled) return "show";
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
        activeRecoveryMeta = {
            opId,
            candidateUri: candidate.uri || "",
            startedAt: now,
            autoSkippedToUri: "",
        };
        activeRecoveries.set(key, {
            opId,
            deferredMessage: deferredMessage || null,
            candidate,
        });
        void runUnavailableRecovery(candidate, opId, key);
        return "pending";
    }
