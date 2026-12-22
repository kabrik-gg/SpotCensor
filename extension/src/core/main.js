    async function init() {
        while (
            !window.Spicetify ||
            !Spicetify.Player ||
            !Spicetify.Platform ||
            !Spicetify.Platform.LocalFilesAPI ||
            !Spicetify.Platform.PlayerAPI ||
            !Spicetify.ContextMenu
        ) {
            await sleep(250);
        }

        await fetchStatus();
        if (enabled && daemonOnline && tracksDir) {
            try {
                await ensureLocalFilesReady(tracksDir);
            } catch (err) {
                console.warn("[SpotCensor] ensureLocalFilesReady on startup failed:", err);
            }
        }

        installUnavailableTrackToastHook();
        installLyricsHooks();
        registerContextMenus();
        Spicetify.Player.addEventListener("songchange", () => {
            void onSongChange();
        });

        let navTimer = null;
        const History = Spicetify.Platform && Spicetify.Platform.History;
        if (History && typeof History.listen === "function") {
            History.listen(() => {
                if (navTimer) clearTimeout(navTimer);
                navTimer = setTimeout(() => {
                    prefetchVisibleTracklist();
                }, 600);
            });
        }
        setTimeout(() => {
            prefetchVisibleTracklist();
        }, 1000);

        document.addEventListener(
            "click",
            (e) => {
                if (
                    e.target &&
                    typeof e.target.closest === "function" &&
                    e.target.closest('[data-testid="control-button-skip-back"]')
                ) {
                    lastBackIntentAt = Date.now();
                    lastUserActionAt = Date.now();
                } else if (
                    e.target &&
                    typeof e.target.closest === "function" &&
                    e.target.closest('[data-testid="control-button-skip-forward"]')
                ) {
                    lastUserActionAt = Date.now();
                }
            },
            { capture: true, passive: true }
        );

        document.addEventListener(
            "mousedown",
            (e) => {
                if (!daemonOnline || !enabled) return;
                const row = e.target && typeof e.target.closest === "function"
                    ? e.target.closest('[data-testid="tracklist-row"]')
                    : null;
                if (!row) return;
                const meta = extractTracklistRowMeta(row);
                if (meta) {
                    void sendPrefetchBatch([meta]);
                }
            },
            { capture: true, passive: true }
        );

        setInterval(() => {
            void fetchStatus().then((st) => {
                if (st?.enabled && st.tracksDir) {
                    void ensureLocalFilesReady(st.tracksDir).catch(() => {});
                }
            });
        }, STATUS_POLL_MS);

        console.log("[SpotCensor] Extension initialized. Daemon online:", daemonOnline, "enabled:", enabled);
        startCoverObserver();
        scheduleCoverArtSync();
        void syncLocalLikeButton();
        if (!daemonOnline) pendingMatch = getCurrentPlayingUri();
        if (daemonOnline && Spicetify.Player.data && Spicetify.Player.data.item && Spicetify.Player.isPlaying()) {
            void onSongChange();
        }
    }
