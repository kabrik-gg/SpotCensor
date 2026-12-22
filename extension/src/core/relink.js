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

    async function playReplacementTrackUri(replacementUri, valid, opts = {}) {
        if (!valid()) return false;
        if (typeof replacementUri !== "string" || !replacementUri.startsWith("spotify:track:")) {
            return false;
        }
        const PlayerAPI = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
        const activeUri = getCurrentPlayingUri();
        const requeueCurrentUri =
            opts &&
            typeof opts.requeueCurrentUri === "string" &&
            isRealTrackUri(opts.requeueCurrentUri) &&
            opts.requeueCurrentUri !== replacementUri &&
            activeUri === opts.requeueCurrentUri
                ? opts.requeueCurrentUri
                : "";
        const items = requeueCurrentUri
            ? [{ uri: replacementUri }, { uri: requeueCurrentUri }]
            : [{ uri: replacementUri }];
        const existing = new Set((Spicetify.Queue?.nextTracks || []).map(x => (x.contextTrack || x).uid));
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
                await PlayerAPI.insertIntoQueue(items, { before: beforeTarget });
                if (!valid() || getCurrentPlayingUri() !== activeUri) {
                    if (getCurrentPlayingUri() === replacementUri) return true;
                    await undoStaleInsertion(replacementUri, existing);
                    return false;
                }
                await runInternalPlayerCall(async () => {
                    if (typeof PlayerAPI.skipToNext === "function") {
                        await PlayerAPI.skipToNext();
                    } else {
                        Spicetify.Player.next();
                    }
                });
                if (await waitForTrackUri(replacementUri, 1200)) {
                    if (!Spicetify.Player.isPlaying()) {
                        Spicetify.Player.play();
                    }
                    return true;
                }
            } catch (_) {}
        }

        if (!valid() || getCurrentPlayingUri() !== activeUri) return getCurrentPlayingUri() === replacementUri;
        if (activeUri && !beforeTarget && typeof Spicetify.addToQueue === "function") {
            try {
                await Spicetify.addToQueue(items);
                if (!valid() || getCurrentPlayingUri() !== activeUri) {
                    if (getCurrentPlayingUri() === replacementUri) return true;
                    await undoStaleInsertion(replacementUri, existing);
                    return false;
                }
                await runInternalPlayerCall(async () => {
                    if (PlayerAPI && typeof PlayerAPI.skipToNext === "function") {
                        await PlayerAPI.skipToNext();
                    } else {
                        Spicetify.Player.next();
                    }
                });
                if (await waitForTrackUri(replacementUri, 1000)) {
                    if (!Spicetify.Player.isPlaying()) {
                        Spicetify.Player.play();
                    }
                    return true;
                }
            } catch (_) {}
        }

        if (!valid() || getCurrentPlayingUri() !== activeUri) return getCurrentPlayingUri() === replacementUri;
        try {
            await runInternalPlayerCall(async () => {
                if (typeof Spicetify.Player.playUri === "function") {
                    await Spicetify.Player.playUri(replacementUri);
                } else if (PlayerAPI && typeof PlayerAPI.play === "function") {
                    await PlayerAPI.play({ uri: replacementUri }, {});
                } else {
                    throw new Error("no play API");
                }
            });
            if (await waitForTrackUri(replacementUri, 900)) {
                if (!Spicetify.Player.isPlaying()) {
                    Spicetify.Player.play();
                }
                if (requeueCurrentUri && typeof Spicetify.addToQueue === "function") {
                    setTimeout(() => {
                        if (valid()) {
                            void Spicetify.addToQueue([{ uri: requeueCurrentUri }]).catch(() => {});
                        }
                    }, 250);
                }
                return true;
            }
        } catch (_) {}

        return false;
    }

    function stripCensorTagsForMatch(title) {
        let cur = stripSuffix(title);
        const re = /\s*(?:\(|\[|-\s*)(?:clean\s*version|clean|censored\s*version|censored|edited|radio\s*edit|цензурн\p{L}*\s+верси\p{L}*|цензур\p{L}*|без\s+мата|приличн\p{L}*\s+верси\p{L}*|(?:0|6|12|16)\+)(?:\)|\]|\s*$)/iu;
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

        const matchesMaskedTitle = (plain, masked) => {
            if (!plain || !masked || !masked.includes("*")) return false;
            const tokenize = (s) =>
                String(s)
                    .toLowerCase()
                    .replace(/ё/g, "е")
                    .replace(/[^\p{L}\p{N}*]+/gu, " ")
                    .trim()
                    .split(/\s+/)
                    .filter(Boolean);
            const pTokens = tokenize(plain);
            const mTokens = tokenize(masked);
            if (pTokens.length === 0 || pTokens.length !== mTokens.length) return false;
            for (let i = 0; i < mTokens.length; i++) {
                const pTok = pTokens[i];
                const mTok = mTokens[i];
                if (mTok === pTok) continue;
                if (!mTok.includes("*")) return false;
                const literalLen = mTok.replace(/\*/g, "").length;
                if (literalLen < 1 || pTok.length < literalLen + 1) return false;
                const reBody = mTok
                    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
                    .replace(/\*+/g, ".+");
                if (!new RegExp(`^${reBody}$`, "u").test(pTok)) return false;
            }
            return true;
        };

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
                const tCleanTitle = stripCensorTagsForMatch(tTitle);
                if (!origHasNonOriginalKeyword && NON_ORIGINAL_TITLE_RE.test(tCleanTitle)) continue;

                const normTTitle = normalizeText(tCleanTitle);
                const normTCore = normalizeText(stripTitleParens(tCleanTitle));
                const fullTitleMatch = Boolean(origNormTitle && normTTitle === origNormTitle);
                const coreTitleMatch = Boolean(origCoreTitle.length >= 2 && normTCore === origCoreTitle);
                const maskedTitleMatch =
                    !requireExplicit &&
                    (matchesMaskedTitle(cleanTitle, tCleanTitle) || matchesMaskedTitle(tCleanTitle, cleanTitle));
                if (!fullTitleMatch && !coreTitleMatch && !maskedTitleMatch) continue;

                const tArtists = Array.isArray(t.artists)
                    ? t.artists.map((a) => a && a.name).filter(Boolean)
                    : [];
                const normTArtists = tArtists.map((a) => normalizeText(a)).filter(Boolean);

                const hasTokenSeq = (haystack, needle) => {
                    const ht = haystack.split(" ").filter(Boolean);
                    const nt = needle.split(" ").filter(Boolean);
                    if (nt.length === 0 || nt.length > ht.length) return false;
                    for (let i = 0; i <= ht.length - nt.length; i++) {
                        let ok = true;
                        for (let j = 0; j < nt.length; j++) {
                            if (ht[i + j] !== nt[j]) {
                                ok = false;
                                break;
                            }
                        }
                        if (ok) return true;
                    }
                    return false;
                };
                if (normOrigArtists.length > 0) {
                    const artistMatched = normTArtists.some((ta) =>
                        normOrigArtists.some(
                            (oa) =>
                                ta === oa ||
                                (ta.length >= 3 && oa.length >= 3 && (hasTokenSeq(ta, oa) || hasTokenSeq(oa, ta)))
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
                        explicit: t.explicit === true,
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
