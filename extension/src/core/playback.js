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

    async function undoStaleInsertion(uri, existing) {
        const queue = (Spicetify.Queue?.nextTracks || []).map(x => x.contextTrack || x);
        const added = queue.filter(x => x.uri === uri && x.uid && !existing.has(x.uid));
        if (added.length !== 1) return;
        try { await Spicetify.removeFromQueue?.(added); } catch (_) {}
    }

    async function swapToLocalTrack(localUri, valid, opts = {}) {
        const original = getCurrentPlayingUri();
        const origTrackUri = (opts && typeof opts.origUri === "string" && opts.origUri) || original;
        const requeueCurrentUri =
            opts &&
            typeof opts.requeueCurrentUri === "string" &&
            isRealTrackUri(opts.requeueCurrentUri) &&
            opts.requeueCurrentUri !== localUri &&
            original === opts.requeueCurrentUri
                ? opts.requeueCurrentUri
                : "";
        const items = requeueCurrentUri ? [{ uri: localUri }, { uri: requeueCurrentUri }] : [{ uri: localUri }];
        lastSwapAutoSkippedTo = null;
        const active = () => valid() && getCurrentPlayingUri() === original;
        if (!active()) return false;
        const PlayerAPI = Spicetify.Platform?.PlayerAPI;
        const existing = new Set((Spicetify.Queue?.nextTracks || []).map(x => (x.contextTrack || x).uid));
        const beforeTarget = findFirstRealQueueItem(
            Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks) ? Spicetify.Queue.nextTracks : null
        );

        // 1. Preferred: insert directly before next real queued track and skip, preserving album/playlist context.
        if (PlayerAPI && typeof PlayerAPI.insertIntoQueue === "function" && beforeTarget && beforeTarget.uri) {
            try {
                await PlayerAPI.insertIntoQueue(items, { before: beforeTarget });
                if (!active()) {
                    if (getCurrentPlayingUri() === localUri) return true;
                    await undoStaleInsertion(localUri, existing);
                    return false;
                }
                activeSwapAttempt = {
                    origUri: origTrackUri,
                    localUri,
                    beforeUri: beforeTarget.uri,
                    at: Date.now(),
                };
                await runInternalPlayerCall(async () => {
                    if (typeof PlayerAPI.skipToNext === "function") {
                        await PlayerAPI.skipToNext();
                    } else {
                        Spicetify.Player.next();
                    }
                });
                const skipStartedAt = Date.now();
                const deadline = skipStartedAt + 1200;
                while (Date.now() < deadline) {
                    const curUri = getCurrentPlayingUri();
                    if (curUri === localUri) {
                        return true;
                    }
                    if (
                        curUri &&
                        curUri !== original &&
                        curUri !== localUri &&
                        Date.now() - lastUserActionAt > 1000
                    ) {
                        const localStillQueued = (Spicetify.Queue?.nextTracks || []).some(
                            (x) => (x.contextTrack || x).uri === localUri
                        );
                        if (
                            !localStillQueued &&
                            (lastLocalFailureAt >= activeSwapAttempt.at ||
                                (lastRawError && lastRawError.at >= activeSwapAttempt.at) ||
                                (curUri === beforeTarget.uri && Date.now() - skipStartedAt >= 320))
                        ) {
                            lastSwapAutoSkippedTo = {
                                origUri: origTrackUri,
                                localUri,
                                skippedToUri: curUri,
                                at: Date.now(),
                            };
                            return false;
                        }
                    }
                    await sleep(40);
                }
                if (getCurrentPlayingUri() === localUri) {
                    return true;
                }
                if (!active()) return getCurrentPlayingUri() === localUri;
                const nowHead = findFirstRealQueueItem(
                    Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks) ? Spicetify.Queue.nextTracks : null
                );
                if (nowHead && nowHead.uri === localUri) {
                    await runInternalPlayerCall(async () => {
                        if (typeof PlayerAPI.skipToNext === "function") {
                            await PlayerAPI.skipToNext();
                        } else {
                            Spicetify.Player.next();
                        }
                    });
                    if (await waitForTrackUri(localUri, 600)) {
                        return true;
                    }
                }
            } catch (_) {}
        }

        // 2. Secondary: standard Spicetify queue insertion + next() ONLY when no existing queue would be skipped over.
        if (!active()) return getCurrentPlayingUri() === localUri;
        if (!beforeTarget && typeof Spicetify.addToQueue === "function") {
            try {
                await Spicetify.addToQueue(items);
                if (!active()) {
                    if (getCurrentPlayingUri() === localUri) return true;
                    await undoStaleInsertion(localUri, existing);
                    return false;
                }
                activeSwapAttempt = { origUri: origTrackUri, localUri, beforeUri: "", at: Date.now() };
                await runInternalPlayerCall(() => Spicetify.Player.next());
                if (await waitForTrackUri(localUri, 1000)) {
                    return true;
                }
            } catch (_) {}
        }

        // 3. Play within local-files context (works reliably when switching from Search).
        if (!active()) return getCurrentPlayingUri() === localUri;
        if (PlayerAPI && typeof PlayerAPI.play === "function") {
            try {
                activeSwapAttempt = { origUri: origTrackUri, localUri, beforeUri: "", at: Date.now() };
                await runInternalPlayerCall(() =>
                    PlayerAPI.play({ uri: "spotify:local-files" }, {}, { skipTo: { uri: localUri } })
                );
                if (await waitForTrackUri(localUri, 800)) {
                    return true;
                }
            } catch (_) {}
        }

        // 4. Final fallback: play local URI directly.
        if (!active()) return getCurrentPlayingUri() === localUri;
        if (typeof Spicetify.Player.playUri === "function") {
            activeSwapAttempt = { origUri: origTrackUri, localUri, beforeUri: "", at: Date.now() };
            await runInternalPlayerCall(() => Spicetify.Player.playUri(localUri));
            return waitForTrackUri(localUri, 600);
        }
        return false;
    }
