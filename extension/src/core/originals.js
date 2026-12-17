    const ORIG_MAP_KEY = "spotcensor:origMap";
    const localToOriginalTrackId = (() => {
        try {
            const raw = localStorage.getItem(ORIG_MAP_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            if (Array.isArray(parsed)) {
                return new Map(parsed);
            }
        } catch (_) {}
        return new Map();
    })();

    function saveOriginalMap() {
        try {
            localStorage.setItem(ORIG_MAP_KEY, JSON.stringify(Array.from(localToOriginalTrackId.entries())));
        } catch (_) {}
    }

    function setOrigMapKey(key, val) {
        if (!key || !val) return;
        if (localToOriginalTrackId.has(key)) {
            localToOriginalTrackId.delete(key);
        }
        while (localToOriginalTrackId.size >= 250) {
            const oldest = localToOriginalTrackId.keys().next().value;
            localToOriginalTrackId.delete(oldest);
        }
        localToOriginalTrackId.set(key, val);
    }

    function rememberOriginalTrackId(localUri, origUri, title, artist) {
        if (!origUri || !origUri.startsWith("spotify:track:")) return;
        const origId = origUri.split(":")[2] || "";
        if (!origId) return;
        if (localUri) {
            setOrigMapKey(localUri, origId);
        }
        const metaKey = `${normalizeText(artist)}|${normalizeText(stripSuffix(title))}`;
        if (metaKey !== "|") {
            setOrigMapKey(metaKey, origId);
        }
        saveOriginalMap();
    }

    function getOriginalTrackId(localUri, title, artist) {
        if (localUri && localToOriginalTrackId.has(localUri)) {
            return localToOriginalTrackId.get(localUri) || "";
        }
        const metaKey = `${normalizeText(artist)}|${normalizeText(stripSuffix(title))}`;
        return localToOriginalTrackId.get(metaKey) || "";
    }

    window.__spotcensorGetOriginalTrackId = getOriginalTrackId;
