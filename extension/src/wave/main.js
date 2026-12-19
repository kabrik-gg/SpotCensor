  async function init() {
    while (
      typeof Spicetify === "undefined" ||
      !Spicetify.Player ||
      !Spicetify.Platform?.History ||
      !Spicetify.Platform?.PlayerAPI ||
      !Spicetify.Platform?.LibraryAPI ||
      !Spicetify.Platform?.PlaylistAPI ||
      !Spicetify.CosmosAsync
    ) {
      await new Promise((r) => setTimeout(r, 250));
    }

    try {
      localStorage.removeItem("spotcensor_wave_unavailable_v1");
    } catch (_) {}
    await loadWaveState();
    syncWaveSidebarMount();
    startObserver();
    if (!installWaveBackInterceptor()) {
      setTimeout(installWaveBackInterceptor, 600);
    }

    Spicetify.Platform.History.listen(() => {
      setTimeout(syncWaveSidebarMount, 80);
    });

    Spicetify.Player.addEventListener("songchange", onSongChange);
    Spicetify.Player.addEventListener("onplaypause", onPlayPause);

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        stopCanvasLoop();
      } else {
        syncWaveSidebarMount();
      }
    });
  }
