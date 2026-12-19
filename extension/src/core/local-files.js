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

        if (localTitle.trim().endsWith("(*)") && !track.name.trim().endsWith("(*)")) return false;
        const artists = (track.artists || []).map(a => a?.name).filter(Boolean);
        return Boolean(artists.length && normalizeText(artists.join(", ")) === normalizeText(localArtist));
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

    async function findLocalTrack(localTitle, localArtist, album, durationMs) {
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
        const ranked = playable.map(track => {
            const name = track.album?.name || track.albumTitle;
            const albumMatch = Boolean(name && album && normalizeText(name) === normalizeText(album));
            const duration = Number(track.duration?.milliseconds || track.duration_ms);
            const diff = duration && durationMs ? Math.abs(duration - durationMs) : null;
            return { track, albumMatch, diff, mismatch: name && album && !albumMatch };
        }).filter(x => !x.mismatch && (x.diff === null || x.diff <= 20000))
          .sort((a,b) => Number(b.albumMatch) - Number(a.albumMatch) || (a.diff ?? Infinity) - (b.diff ?? Infinity));
        const [best, second] = ranked;
        if (!best || (second && best.track.uri !== second.track.uri &&
            best.albumMatch === second.albumMatch && best.diff === second.diff)) return null;
        return best.track;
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

    async function waitForLocalTrack(localTitle, localArtist, album, durationMs, timeoutMs = LOCAL_FIND_TIMEOUT_MS) {
        const immediate = await findLocalTrack(localTitle, localArtist, album, durationMs);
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

            let onUpdate = null;

            const finish = (found) => {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                if (rescanTimer) clearTimeout(rescanTimer);
                if (poller) clearInterval(poller);
                if (typeof unsub === "function") {
                    try { unsub(); } catch (_) {}
                }
                if (onUpdate && events && typeof events.removeListener === "function") {
                    try { events.removeListener("update", onUpdate); } catch (_) {}
                }
                resolve(found);
            };

            const check = async () => {
                if (done) return;
                try {
                    const found = await findLocalTrack(localTitle, localArtist, album, durationMs);
                    if (!done && found) finish(found);
                } catch (_) {}
            };

            if (events && typeof events.addListener === "function") {
                try {
                    onUpdate = () => {
                        if (!done) void check();
                    };
                    unsub = events.addListener("update", onUpdate);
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
