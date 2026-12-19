    function resolveOriginalUri(uri) {
        if (typeof uri !== "string") return "";
        if (uri.startsWith("spotify:track:")) return uri;
        if (!uri.startsWith("spotify:local:")) return "";
        const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        let title = "";
        let artist = "";
        if (item && item.uri === uri) {
            const md = item.metadata || {};
            title = stripSuffix(item.name || md.title || "");
            const joined = Array.isArray(item.artists)
                ? item.artists.map((a) => a && a.name).filter(Boolean).join(", ")
                : "";
            const firstArtist = (item.artists && item.artists[0] && item.artists[0].name) || "";
            artist = joined || md.artist_name || "";
            const origId = getOriginalTrackId(uri, title, artist)
                || (firstArtist && firstArtist !== artist ? getOriginalTrackId(uri, title, firstArtist) : "");
            return origId ? `spotify:track:${origId}` : "";
        }
        const origId = getOriginalTrackId(uri, title, artist);
        return origId ? `spotify:track:${origId}` : "";
    }

    function setLikeButtonVisual(btn, liked) {
        btn.dataset.liked = liked ? "1" : "0";
        btn.style.color = liked ? "#1db954" : "#b3b3b3";
        btn.setAttribute("aria-label", liked ? "Убрать лайк с оригинала" : "Лайкнуть оригинал в Spotify");
        btn.title = liked ? "Убрать лайк с оригинала в Spotify" : "Лайкнуть оригинал в Spotify";
        btn.innerHTML = liked
            ? '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M15.724 4.22A4.313 4.313 0 0 0 12.192.814a4.269 4.269 0 0 0-3.622 1.13.837.837 0 0 1-1.14 0 4.272 4.272 0 0 0-6.21 5.855l5.916 7.05a1.128 1.128 0 0 0 1.727 0l5.916-7.05a4.228 4.228 0 0 0 .945-3.577z"/></svg>'
            : '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1.69 2A4.582 4.582 0 0 1 8 2.023 4.583 4.583 0 0 1 11.88.817h.002a4.618 4.618 0 0 1 3.782 3.65v.003a4.543 4.543 0 0 1-1.011 3.84L9.35 14.629a1.765 1.765 0 0 1-2.093.464 1.762 1.762 0 0 1-.605-.463L1.348 8.309A4.582 4.582 0 0 1 1.689 2zm3.158.252A3.082 3.082 0 0 0 2.49 7.337l.005.005L7.8 13.664a.264.264 0 0 0 .311.069.262.262 0 0 0 .09-.069l5.312-6.33a3.043 3.043 0 0 0 .68-2.573 3.118 3.118 0 0 0-2.551-2.463 3.079 3.079 0 0 0-2.612.816l-.007.007a1.501 1.501 0 0 1-2.045 0l-.009-.008a3.082 3.082 0 0 0-2.121-.861z"/></svg>';
    }

    let likeRevision = 0;
    async function syncLocalLikeButton() {
        const revision = ++likeRevision;
        const existing = document.getElementById("spotcensor-like-btn");
        const item = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
        const uri = (item && item.uri) || "";
        const origUri = uri.startsWith("spotify:local:") ? resolveOriginalUri(uri) : "";
        const LibraryAPI = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
        if (!origUri || !LibraryAPI) {
            if (existing) existing.remove();
            return;
        }

        const widget = document.querySelector('[data-testid="now-playing-widget"], [data-testid="now-playing-widget-v2"]');
        if (!widget) return;

        let btn = existing;
        if (!btn) {
            btn = document.createElement("button");
            btn.id = "spotcensor-like-btn";
            btn.type = "button";
            btn.style.cssText =
                "background:transparent;border:none;cursor:pointer;padding:4px 8px;display:inline-flex;align-items:center;justify-content:center;transition:color .15s ease;margin-left:4px;";
            btn.addEventListener("click", async () => {
                const targetUri = btn.dataset.origUri;
                if (!targetUri || !Spicetify.Platform || !Spicetify.Platform.LibraryAPI) return;
                if (btn.disabled) return;
                const wasLiked = btn.dataset.liked === "1";
                const revision = ++likeRevision;
                btn.disabled = true;
                try {
                    if (wasLiked && typeof Spicetify.Platform.LibraryAPI.remove === "function") {
                        await Spicetify.Platform.LibraryAPI.remove({ uris: [targetUri] });
                        if (revision !== likeRevision) return;
                        setLikeButtonVisual(btn, false);
                        notify("SpotCensor: удалено из любимых треков");
                    } else if (!wasLiked && typeof Spicetify.Platform.LibraryAPI.add === "function") {
                        await Spicetify.Platform.LibraryAPI.add({ uris: [targetUri] });
                        if (revision !== likeRevision) return;
                        setLikeButtonVisual(btn, true);
                        notify("SpotCensor: добавлено в любимые треки");
                    }
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: не удалось обновить лайк", true);
                } finally {
                    if (revision === likeRevision) btn.disabled = false;
                }
            });
            widget.appendChild(btn);
        } else if (btn.parentElement !== widget) {
            widget.appendChild(btn);
        }

        btn.disabled = true;
        btn.dataset.origUri = origUri;
        let liked = false;
        if (typeof LibraryAPI.contains === "function") {
            try {
                const res = await LibraryAPI.contains(origUri);
                liked = Array.isArray(res) ? Boolean(res[0]) : Boolean(res);
            } catch (_) {}
        }
        if (revision !== likeRevision || btn.dataset.origUri !== origUri) return;
        setLikeButtonVisual(btn, liked);
        btn.disabled = false;
    }
