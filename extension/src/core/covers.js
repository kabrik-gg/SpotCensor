    const COVER_MAP_KEY = "spotcensor:coverMap";
    const COVER_OVERLAY_CLASS = "spotcensor-cover-override";
    const attemptedCoverLookups = new Set();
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
        const itemMd = item.metadata || {};
        const trackMd = track.metadata || {};
        const raw =
            itemMd.image_xlarge_url ||
            itemMd.image_large_url ||
            itemMd.image_url ||
            itemMd.image_small_url ||
            trackMd.image_xlarge_url ||
            trackMd.image_large_url ||
            trackMd.image_url ||
            trackMd.image_small_url ||
            (track.album && Array.isArray(track.album.images) && track.album.images[0] && track.album.images[0].url) ||
            (Array.isArray(track.images) && track.images[0] && track.images[0].url) ||
            (Array.isArray(item.images) && item.images[0] && item.images[0].url) ||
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

    function applyCoverOverlay(container, coverUrl, borderRadius) {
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
            container.appendChild(img);
        }
        img.style.cssText = `position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:${borderRadius || "inherit"};z-index:5;pointer-events:none;`;
        if (img.src !== coverUrl) {
            img.src = coverUrl;
        }
    }

    async function fetchMissingCoverFromSpotify(localUri, title, artist) {
        const lookupKey = localUri || buildCoverMetaKey(title, artist);
        if (!lookupKey || attemptedCoverLookups.has(lookupKey)) {
            return;
        }
        attemptedCoverLookups.add(lookupKey);

        const origId = getOriginalTrackId(localUri, title, artist);
        if (!origId || !/^[A-Za-z0-9]{22}$/.test(origId)) {
            return;
        }
        if (!Spicetify.CosmosAsync || typeof Spicetify.CosmosAsync.get !== "function") {
            return;
        }

        try {
            const res = await Spicetify.CosmosAsync.get(`https://api.spotify.com/v1/tracks/${origId}`);
            const url = toHttpsCoverUrl(res && res.album && Array.isArray(res.album.images) && res.album.images[0] && res.album.images[0].url);
            if (!url) return;
            rememberOriginalCoverUrl(localUri, title, artist, url);
            syncOriginalCoverArt();
        } catch (_) {}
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
            void fetchMissingCoverFromSpotify(uri, title, artist);
            return;
        }

        const widget = document.querySelector('[data-testid="now-playing-widget-v2"], [data-testid="now-playing-widget"]');
        const barCover =
            document.querySelector('[data-testid="now-playing-widget-v2"] [data-testid="cover-art-button"]') ||
            document.querySelector('[data-testid="now-playing-widget-v2"] [data-testid="cover-art-container"]') ||
            document.querySelector('[data-testid="now-playing-widget"] [data-testid="cover-art-button"]') ||
            document.querySelector('[data-testid="now-playing-widget"] [data-testid="cover-art-container"]') ||
            findCoverContainerIn(widget, false);
        applyCoverOverlay(barCover, coverUrl, "4px");

        const rightSidebar = document.querySelector(".Root__right-sidebar");
        const sideCover =
            document.querySelector('.Root__right-sidebar [data-testid="cover-art-slot"]') ||
            document.querySelector(".Root__right-sidebar .main-nowPlayingView-coverArtContainer") ||
            findCoverContainerIn(rightSidebar, true);
        applyCoverOverlay(sideCover, coverUrl, "8px");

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
        const triggerSync = (mutations) => {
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
        };

        const observer = new MutationObserver(triggerSync);
        let observedBar = null;
        let observedRight = null;

        const attachContainers = () => {
            const nowPlayingBar = document.querySelector(".Root__now-playing-bar");
            if (nowPlayingBar && nowPlayingBar !== observedBar) {
                observedBar = nowPlayingBar;
                observer.observe(nowPlayingBar, { childList: true, subtree: true });
            }
            const rightSidebar = document.querySelector(".Root__right-sidebar");
            if (rightSidebar && rightSidebar !== observedRight) {
                observedRight = rightSidebar;
                observer.observe(rightSidebar, { childList: true, subtree: true });
            }
        };

        attachContainers();
        const topContainer = document.querySelector(".Root__top-container");
        if (topContainer) {
            const topObserver = new MutationObserver(() => attachContainers());
            topObserver.observe(topContainer, { childList: true, subtree: false });
        }
    }
