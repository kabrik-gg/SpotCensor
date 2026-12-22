    function registerContextMenus() {
        const isTrackUri = (uris) =>
            Array.isArray(uris) && uris.length === 1 && typeof uris[0] === "string" && uris[0].startsWith("spotify:track:");
        const isLocalMappedUri = (uris) =>
            Array.isArray(uris) && uris.length === 1 && typeof uris[0] === "string" && uris[0].startsWith("spotify:local:") && Boolean(resolveOriginalUri(uris[0]));
        const hasOriginalUri = (uris) =>
            Array.isArray(uris) && uris.length === 1 && Boolean(resolveOriginalUri(uris[0]));

        new Spicetify.ContextMenu.Item(
            "SpotCensor: лайкнуть оригинал в Spotify",
            async (uris) => {
                const origUri = resolveOriginalUri(uris[0]);
                const LibraryAPI = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
                if (!origUri || !LibraryAPI || typeof LibraryAPI.add !== "function") return;
                try {
                    await LibraryAPI.add({ uris: [origUri] });
                    await syncLocalLikeButton();
                    notify("SpotCensor: добавлено в любимые треки");
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: не удалось поставить лайк", true);
                }
            },
            isLocalMappedUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: переключить на версию Spotify",
            async (uris) => {
                const origUri = resolveOriginalUri(uris[0]);
                if (!origUri) return;
                tempBypassUri = origUri;
                tempBypassUntil = Date.now() + 10000;
                if (typeof Spicetify.Player.playUri === "function") {
                    await Spicetify.Player.playUri(origUri);
                }
            },
            isLocalMappedUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: игнорировать трек",
            async (uris) => {
                const origUri = resolveOriginalUri(uris[0]);
                if (!origUri) return;
                try {
                    await apiPost("/api/ignore", { uri: origUri, ignore: true });
                    unavailableRecoveryOpId++;
                    if (getCurrentPlayingUri() === origUri) currentOpId++;
                    Spicetify.showNotification("SpotCensor: трек добавлен в исключения");
                    if (getCurrentPlayingUri() === uris[0] && uris[0].startsWith("spotify:local:") && typeof Spicetify.Player.playUri === "function") {
                        tempBypassUri = origUri;
                        tempBypassUntil = Date.now() + 10000;
                        await Spicetify.Player.playUri(origUri);
                    }
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: служба не запущена", true);
                }
            },
            hasOriginalUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: вернуть подмену",
            async (uris) => {
                try {
                    await apiPost("/api/ignore", { uri: uris[0], ignore: false });
                    clearFailedLocalBypass(uris[0]);
                    Spicetify.showNotification("SpotCensor: подмена снова включена");
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: служба не запущена", true);
                }
            },
            isTrackUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: найти оригинал (SoundCloud)",
            async (uris) => {
                const op = currentOpId;
                const targetUri = resolveOriginalUri(uris[0]);
                if (!targetUri) return;
                let candidate = null;
                const currentItem = Spicetify.Player && Spicetify.Player.data && Spicetify.Player.data.item;
                if (currentItem && (currentItem.uri === uris[0] || currentItem.uri === targetUri)) {
                    const meta = extractTrackMeta(currentItem);
                    if (meta) {
                        candidate = {
                            uri: targetUri,
                            title: meta.title,
                            artist: meta.artists.join(", "),
                            album: meta.album || "",
                            durationMs: meta.durationMs || 0,
                            coverUrl: extractCoverUrl(currentItem),
                        };
                    }
                }
                if (!candidate || !candidate.title || !candidate.artist) {
                    const fetched = await fetchTrackLabelByUri(targetUri);
                    if (fetched) {
                        candidate = {
                            uri: targetUri,
                            title: fetched.title || "",
                            artist: fetched.artist || "",
                            album: fetched.album || "",
                            durationMs: fetched.durationMs || 0,
                        };
                    }
                }
                if (!candidate || !candidate.title) {
                    Spicetify.showNotification("SpotCensor: не удалось получить метаданные трека", true);
                    return;
                }

                Spicetify.showNotification("SpotCensor: ищу оригинал на SoundCloud...");
                if (op !== currentOpId) return;
                clearFailedLocalBypass(targetUri);
                const result = await tryRecoverViaSoundCloud(candidate, () => enabled && op === currentOpId, true, true);
                if (result.ok) {
                    Spicetify.showNotification(result.res?.savedToAutomatic
                        ? "SpotCensor: оригинал сохранён в Automatic"
                        : "SpotCensor: оригинал воспроизводится из кэша");
                } else {
                    Spicetify.showNotification(result.res?.savedToAutomatic
                        ? "SpotCensor: файл сохранён в Automatic, воспроизведение не начато"
                        : "SpotCensor: не удалось включить оригинал с SoundCloud", true);
                }
            },
            hasOriginalUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: выбрать файл из Custom",
            async (uris) => {
                const uri = resolveOriginalUri(uris[0]);
                if (!uri) return;
                const name = window.prompt("Имя файла MP3 или M4A в Custom. Пустая строка сбрасывает привязку.");
                if (name === null) return;
                try {
                    await apiPost("/api/custom", {uri, fileName: name.trim() || null});
                    clearFailedLocalBypass(uri);
                    Spicetify.showNotification(name.trim() ? "Файл выбран" : "Привязка сброшена");
                } catch (_) {
                    Spicetify.showNotification("Не удалось сохранить привязку. Проверьте имя файла.", true);
                }
            },
            hasOriginalUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: имя файла для Custom",
            async (uris) => {
                const targetUri = resolveOriginalUri(uris[0]);
                const id = targetUri.split(":")[2] || "";
                if (!id) return;
                const fileName = `${id}.mp3`;
                try {
                    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                        await navigator.clipboard.writeText(fileName);
                    }
                    Spicetify.showNotification(`Скопировано: ${fileName} (положите в папку Custom)`);
                } catch (_) {
                    Spicetify.showNotification(`Имя файла: ${fileName}`);
                }
            },
            hasOriginalUri
        ).register();

        new Spicetify.ContextMenu.Item(
            "SpotCensor: обновить базу",
            async () => {
                try {
                    await apiPost("/api/sync", {});
                    clearFailedLocalBypass();
                    lyricsCache.clear();
                    Spicetify.showNotification("SpotCensor: обновление базы запущено");
                } catch (_) {
                    Spicetify.showNotification("SpotCensor: служба не запущена", true);
                }
            },
            () => true
        ).register();
    }
