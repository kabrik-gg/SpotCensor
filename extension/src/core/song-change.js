    async function onSongChange() {
        const opId = ++currentOpId;
        pendingMatch = "";
        const currentItem = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        const curRawUri = (currentItem && (currentItem.uri || (currentItem.contextTrack && currentItem.contextTrack.uri))) || "";
        const prevSeenUri = lastSeenUri;
        let deferForActiveRecovery = false;
        if (curRawUri) {
            lastSeenUri = curRawUri;
            if (curRawUri !== prevSeenUri && curRawUri !== installingReplacementUri && isRealTrackUri(curRawUri)) {
                const recentUserAction = Date.now() - lastUserActionAt < 1500;
                const isAutoSkipDuringRecovery = Boolean(
                    activeRecoveryMeta &&
                    Date.now() - activeRecoveryMeta.startedAt < 2500 &&
                    !recentUserAction &&
                    curRawUri !== activeRecoveryMeta.candidateUri &&
                    (!activeRecoveryMeta.autoSkippedToUri || activeRecoveryMeta.autoSkippedToUri === curRawUri)
                );
                if (isAutoSkipDuringRecovery) {
                    activeRecoveryMeta.autoSkippedToUri = curRawUri;
                    deferForActiveRecovery = true;
                } else {
                    unavailableRecoveryOpId += 1;
                }
            }
        }
        scheduleCoverArtSync();
        void syncLocalLikeButton();
        if (deferForActiveRecovery) return;

        const meta = extractTrackMeta(currentItem);
        if (!meta) {
            return;
        }

        const origCoverUrl = extractCoverUrl(currentItem);
        if (origCoverUrl) {
            rememberOriginalCoverUrl("", meta.title, meta.artists.join(", "), origCoverUrl);
        }

        const now = Date.now();
        if (daemonOnline && !enabled) return;
        if (meta.uri === tempBypassUri && now < tempBypassUntil) {
            return;
        }
        if (isFailedLocalBypassed(meta.uri)) {
            return;
        }
        if (
            typeof window.__spotcensorWaveNavigatingBack === "function" &&
            window.__spotcensorWaveNavigatingBack(meta.uri)
        ) {
            return;
        }

        const waveActive =
            typeof window.__spotcensorWaveActive === "function" &&
            window.__spotcensorWaveActive();
        const prevWasReplacementOfCurrent = Boolean(
            prevSeenUri &&
            prevSeenUri !== meta.uri &&
            ((prevSeenUri === lastSwappedLocalUri && meta.uri === lastSwappedOrigUri) ||
                (prevSeenUri.startsWith("spotify:local:") && resolveOriginalUri(prevSeenUri) === meta.uri))
        );
        const userClickedThisRow = Boolean(
            lastClickedRowTrack &&
            lastClickedRowTrack.uri === meta.uri &&
            now - lastClickedRowTrack.at < 2500
        );
        if (waveActive && prevWasReplacementOfCurrent && !userClickedThisRow) {
            if (
                typeof window.__spotcensorWaveHandleStubBack === "function" &&
                window.__spotcensorWaveHandleStubBack(meta.uri)
            ) {
                return;
            }
        }
        if (!waveActive && prevWasReplacementOfCurrent && !userClickedThisRow) {
            const qNext = findFirstRealQueueItem(
                Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks) ? Spicetify.Queue.nextTracks : null
            );
            const qNextUri = (qNext && qNext.uri) || "";
            const wasScheduledNext = Boolean(
                currentQueueSnapshot[0] && currentQueueSnapshot[0].uri === meta.uri
            );
            if (now - lastBackIntentAt < 2500 || qNextUri === prevSeenUri || !wasScheduledNext) {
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

        if (meta.uri === lastHandledUri && prevSeenUri === meta.uri && now - lastHandledAt < 3000) {
            return;
        }

        if (!daemonOnline) {
            await fetchStatus();
        }
        if (opId !== currentOpId) return;
        if (!daemonOnline) {
            pendingMatch = meta.uri;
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
            enabled &&
            opId === currentOpId &&
            getCurrentPlayingUri() === meta.uri &&
            !(typeof window.__spotcensorWaveNavigatingBack === "function" && window.__spotcensorWaveNavigatingBack(meta.uri));
        if (!isStillCurrent()) return;

        void prefetchUpcoming();

        let matchRes;
        try {
            matchRes = await apiPost("/api/match", meta);
        } catch (err) {
            if (err instanceof TypeError) {
                pendingMatch = meta.uri;
                daemonOnline = false;
            }
            return;
        }

        if (!isStillCurrent()) return;
        if (!matchRes || matchRes.ignored) {
            return;
        }
        if (!matchRes.matched) {
            if (!dbReady || dbSyncing) {
                pendingMatch = meta.uri;
                if (dbSyncing) return;
            }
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
                const ok = await playReplacementTrackUri(explicitRelink.uri, isStillCurrent);
                if (ok) {
                    lastSwappedOrigUri = meta.uri;
                    lastSwappedLocalUri = explicitRelink.uri;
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
        const resumeOriginal = () => {
            if (wasPlaying && getCurrentPlayingUri() === meta.uri && !Spicetify.Player.isPlaying()) Spicetify.Player.play();
        };
        try {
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
                const localTrack = await waitForLocalTrack(prepRes.localTitle, prepRes.localArtist, prepRes.localAlbum, meta.durationMs);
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
                if (typeof window.__spotcensorWaveRegisterReplacement === "function") {
                    try {
                        window.__spotcensorWaveRegisterReplacement(meta.uri, localTrack.uri);
                    } catch (_) {}
                }
                const swapStartedAt = Date.now();
                const swapped = await swapToLocalTrack(localTrack.uri, isStillCurrent, { origUri: meta.uri });
                extLog(swapped ? "info" : "warn", `Swap ${swapped ? "succeeded" : "did not verify"} for ${localTrack.uri}`);
                if (!swapped) {
                    if (
                        lastSwapAutoSkippedTo &&
                        lastSwapAutoSkippedTo.origUri === meta.uri &&
                        lastSwapAutoSkippedTo.localUri === localTrack.uri &&
                        Date.now() - lastSwapAutoSkippedTo.at < 3000 &&
                        Date.now() - lastUserActionAt > 1000
                    ) {
                        const skippedToUri = lastSwapAutoSkippedTo.skippedToUri;
                        lastSwapAutoSkippedTo = null;
                        await revertFailedLocalSwap(meta.uri, localTrack.uri, skippedToUri, () => enabled);
                        return;
                    }
                    if (getCurrentPlayingUri() === meta.uri && lastLocalFailureAt >= swapStartedAt) {
                        markFailedLocalBypass(meta.uri);
                    }
                }
                if (swapped) {
                    lastSwappedOrigUri = meta.uri;
                    lastSwappedLocalUri = localTrack.uri;
                    lastSeenUri = localTrack.uri;

                    recordReplacement(meta, prepRes.ymId);

                    notify(`SpotCensor: ${meta.title} (оригинал)`);
                }
                if (wasPlaying && (isStillCurrent() || (swapped && getCurrentPlayingUri() === localTrack.uri)) && !Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
            } catch (err) {
                extLog("error", `Swap failed: ${err && err.message}`);
                console.error("[SpotCensor] swap failed:", err);
                if (wasPlaying && isStillCurrent() && !Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
            }
        } finally {
            if ((!enabled || opId !== currentOpId) && !matchRes.alreadyCached) resumeOriginal();
        }
    }

    function recordReplacement(meta, ymId) {
        void apiPost("/api/record", {
            uri: meta.uri || "", title: meta.title || "",
            artist: meta.artists?.join(", ") || meta.artist || "", ymId: ymId || "",
        }).catch(() => {});
    }
