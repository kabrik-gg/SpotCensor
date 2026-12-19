  async function sendFeedback(action, track) {
    if (!track) return;
    const canonicalUri = track.canonicalUri || track.rawUri;
    const meta = trackMetaByUri.get(canonicalUri);
    const channel = meta?.channel || "mix";

    let dAlpha = 0;
    let dBeta = 0;
    if (action === "like") dAlpha = 2.0;
    else if (action === "replay") dAlpha = 1.5;
    else if (action === "completed") dAlpha = 1.2;
    else if (action === "played") dAlpha = 0.6;
    else if (action === "skip") dBeta = 0.8;
    else if (action === "hard_skip") dBeta = 1.8;
    else if (action === "dislike") dBeta = 2.5;

    const curDelta = sessionChannelDelta.get(channel) || { alpha: 0, beta: 0 };
    curDelta.alpha += dAlpha;
    curDelta.beta += dBeta;
    sessionChannelDelta.set(channel, curDelta);

    try {
      const updated = await apiPost("/api/wave/feedback", {
        action,
        trackUri: canonicalUri,
        artist: extractPrimaryArtist(track.artist),
        channel,
      });
      const latest = sessionChannelDelta.get(channel);
      if (latest) {
        latest.alpha = Math.max(0, latest.alpha - dAlpha);
        latest.beta = Math.max(0, latest.beta - dBeta);
        if (latest.alpha <= 1e-6 && latest.beta <= 1e-6) {
          sessionChannelDelta.delete(channel);
        }
      }
      if (updated && typeof updated === "object") {
        waveState = { ...waveState, ...updated };
      }
      renderHeroState();
    } catch (_) {}
  }

  async function pivotWaveQueue() {
    if (!waveSessionActive || waveBusy) return;
    const gen = waveSessionGen;
    waveBusy = true;
    try {
      if (gen !== waveSessionGen || !waveSessionActive) return;
      const pool = await buildCandidatePool(false);
      if (gen !== waveSessionGen || !waveSessionActive) return;
      const batch = rankAndPickBatch(pool, BATCH_SIZE);
      if (batch.length > 0) {
        await addTracksToSpotifyQueue(batch, true);
        if (gen === waveSessionGen && waveSessionActive) {
          for (const t of batch) {
            sessionUris.add(t.uri);
          }
          queuedWaveUris = batch.map((t) => t.uri);
          consecutiveSkips = 0;
          logWave(`Wave v2 pivot: re-ranked queue (+${batch.length})`);
        }
      }
    } catch (e) {
      logWave(String(e), "warn");
      notify("Не удалось перестроить очередь Волны", true);
    } finally {
      finishWaveOperation();
    }
  }

  async function handleMainButtonClick() {
    if (waveBusy) return;

    const current = getCurrentPlayerTrack();
    const currentInWave =
      waveSessionActive &&
      current &&
      (sessionUris.has(current.canonicalUri) || sessionUris.has(current.rawUri));

    if (currentInWave) {
      Spicetify.Player.togglePlay();
      setTimeout(renderHeroState, 120);
      return;
    }

    await startWave(true);
  }

  async function handleSettingChange(field, value) {
    try {
      const updated = await apiPost("/api/wave/settings", { [field]: value });
      if (updated && typeof updated === "object") {
        waveState = { ...waveState, ...updated };
      }
      candidatePool = [];
      renderHeroState();
      if (waveSessionActive || waveBusy) {
        await startWave(true);
      }
    } catch (_) {
      notify("Не удалось сохранить настройку Волны", true);
    }
  }

  async function handleResetHistory() {
    try {
      const updated = await apiPost("/api/wave/reset", {});
      if (updated && typeof updated === "object") {
        waveState = { ...waveState, ...updated };
      }
      sessionUris.clear();
      const curTrack = getCurrentPlayerTrack();
      if (waveSessionActive && curTrack) {
        if (curTrack.canonicalUri) sessionUris.add(curTrack.canonicalUri);
        if (curTrack.rawUri) sessionUris.add(curTrack.rawUri);
      }
      sessionArtistBoost.clear();
      sessionClusterBoost.clear();
      sessionChannelDelta.clear();
      recentWindow = [];
      sessionRecentLikedSeed = null;
      consecutiveSkips = 0;
      candidatePool = [];
      lastActionTrack = null;
      notify("История вкусов Волны очищена");
      renderHeroState();
    } catch (_) {
      notify("Не удалось сбросить историю", true);
    }
  }

  async function handleLike() {
    const track = getCurrentPlayerTrack();
    if (!track) return;
    if (trackedWaveItem?.track.canonicalUri === track.canonicalUri) trackedWaveItem.explicit = true;
    lastActionTrack = { uri: track.canonicalUri, state: "like" };
    const meta = trackMetaByUri.get(track.canonicalUri);
    const artistKey = meta?.artistKey || normalizeText(extractPrimaryArtist(track.artist));
    bumpSessionMap(sessionArtistBoost, artistKey, 14, -30, 35);
    if (meta?.seedCluster) {
      bumpSessionMap(sessionClusterBoost, meta.seedCluster, 12, -30, 30);
    }
    if (track.canonicalUri.startsWith("spotify:track:")) {
      sessionRecentLikedSeed = track.canonicalUri;
      void fetchSeedMixTracks(track.canonicalUri, "mix", track.canonicalUri).then((fresh) => {
        if (!Array.isArray(fresh) || fresh.length === 0) return;
        const existing = new Set(candidatePool.map((c) => c.uri));
        for (const item of fresh) {
          if (!existing.has(item.uri)) {
            existing.add(item.uri);
            candidatePool.push(item);
            rememberTrackMeta(item);
          }
        }
      });
    }
    await sendFeedback("like", track);
    notify(`Лайк: ${track.title}`);
  }

  async function handleDislike() {
    const track = getCurrentPlayerTrack();
    if (!track) return;
    if (trackedWaveItem?.track.canonicalUri === track.canonicalUri) {
      if (trackedWaveItem.explicit === "dislike") return;
      trackedWaveItem.explicit = "dislike";
    } else if (
      lastActionTrack &&
      lastActionTrack.uri === track.canonicalUri &&
      lastActionTrack.state === "dislike"
    ) {
      return;
    }
    const evaluated = trackedWaveItem;
    lastActionTrack = { uri: track.canonicalUri, state: "dislike" };
    const meta = trackMetaByUri.get(track.canonicalUri);
    const artistKey = meta?.artistKey || normalizeText(extractPrimaryArtist(track.artist));
    bumpSessionMap(sessionArtistBoost, artistKey, -20, -35, 35);
    if (meta?.seedCluster) {
      bumpSessionMap(sessionClusterBoost, meta.seedCluster, -16, -35, 30);
    }
    consecutiveSkips = 0;
    await sendFeedback("dislike", track);
    candidatePool = candidatePool.filter((t) => t.uri !== track.canonicalUri);
    notify(`Скрыто: ${track.title}`);
    if (trackedWaveItem !== evaluated || getCurrentPlayerTrack()?.canonicalUri !== track.canonicalUri) return;
    if (waveSessionActive && getRealUpcomingQueueCount() <= 1) {
      await startWave(true);
    } else {
      Spicetify.Player.next();
      if (waveSessionActive) {
        if (pendingPivotTimer) clearTimeout(pendingPivotTimer);
        const gen = waveSessionGen;
        pendingPivotTimer = setTimeout(() => {
          pendingPivotTimer = 0;
          if (gen === waveSessionGen && waveSessionActive) {
            void pivotWaveQueue();
          }
        }, 250);
      }
    }
  }

  function handleNextTrack() {
    if (!waveSessionActive) {
      startWave(true);
      return;
    }
    Spicetify.Player.next();
    refillWaveQueueIfNeeded();
  }

  async function handleSeedCurrentTrack() {
    if (seedTrack) {
      seedTrack = null;
      candidatePool = [];
      notify("Возврат к общей Моей волне");
      await startWave(true);
      return;
    }
    const current = getCurrentPlayerTrack();
    if (!current || !current.canonicalUri.startsWith("spotify:track:")) {
      notify("Сначала включите любой трек", true);
      return;
    }
    seedTrack = {
      canonicalUri: current.canonicalUri,
      title: current.title,
      artist: current.artist,
    };
    candidatePool = [];
    notify(`Волна по треку: ${current.title}`);
    await startWave(true);
  }
