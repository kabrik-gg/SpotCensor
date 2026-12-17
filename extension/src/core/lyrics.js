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
        const key = recordingKey(cleanMeta);
        if (lyricsCache.has(key)) {
            return lyricsCache.get(key);
        }
        try {
            const res = await apiPost("/api/lyrics", cleanMeta);
            if (!res?.found) return res;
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
                    const requested = url.split("color-lyrics/v2/track/")[1]?.split(/[/?#]/)[0];
                    if (!requested || !meta || resolveOriginalUri(meta.uri) !== "spotify:track:" + requested) {
                        return origGet(url, ...args);
                    }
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
                        if (u.searchParams.has("q")) return origFetch(input, init);
                        const cleanTrack = rawTrack !== null ? stripSuffix(rawTrack) : null;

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
                            return origFetch(input, init);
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
