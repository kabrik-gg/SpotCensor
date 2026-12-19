  function finishWaveOperation() {
    waveBusy = false;
    const restart = pendingWaveRestart;
    pendingWaveRestart = false;
    renderHeroState();
    if (restart && waveSessionActive) void startWave(true);
  }

  function queueSnapshot() {
    return (Spicetify.Queue?.nextTracks || []).map(x => x.contextTrack || x);
  }

  async function addTracksToSpotifyQueue(tracks, replace = false) {
    if (!tracks?.length) return;
    const api = Spicetify.Platform?.PlayerAPI;
    const before = queueSnapshot();
    const previousIds = new Set(before.map(t => t.uid));
    const old = before.filter(t => t.uid && waveQueueIds.has(t.uid));
    const items = tracks.map(({uri}) => ({uri}));
    const gen = waveSessionGen;
    if (typeof Spicetify.addToQueue === "function") await Spicetify.addToQueue(items);
    else if (typeof api?.addToQueue === "function") await api.addToQueue(items);
    else throw new Error("Queue API unavailable");

    // Never clear the user's queue. Retire only confirmed Wave entries after insertion.
    for (let attempt = 0; attempt < 10; attempt++) {
      if (gen !== waveSessionGen || !waveSessionActive) return;
      const after = queueSnapshot();
      const fresh = after.filter(t => t.uid && !previousIds.has(t.uid));
      const added = items.map(item => fresh.find(t => t.uri === item.uri));
      if (added.every(Boolean)) {
        const ids = new Set(after.map(t => t.uid));
        for (const id of waveQueueIds) if (!ids.has(id)) waveQueueIds.delete(id);
        for (const t of added) waveQueueIds.add(t.uid);
        const remove = Spicetify.removeFromQueue?.bind(Spicetify) || api?.removeFromQueue?.bind(api);
        if (replace && old.length && remove) {
          const stale = old.filter(t => ids.has(t.uid));
          if (stale.length) await remove(stale);
          for (const t of stale) waveQueueIds.delete(t.uid);
        }
        return;
      }
      await sleepTracked(100);
    }
    throw new Error("Queue insertion not confirmed");
  }

  async function startWave(forceRefresh) {
    if (waveBusy) {
      pendingWaveRestart = true;
      return;
    }
    waveBusy = true;
    const gen = ++waveSessionGen;
    clearWaveTimers();
    if (pendingBackTimeout) {
      clearTimeout(pendingBackTimeout);
      pendingBackTimeout = 0;
    }
    pendingBackTargetUri = "";
    pendingBackPlayUri = "";
    handlingWaveBack = false;
    installWaveBackInterceptor();
    resetSessionBoosts();
    renderHeroState();

    try {
      await loadWaveState();
      if (gen !== waveSessionGen) return;
      const pool = await buildCandidatePool(Boolean(forceRefresh));
      if (gen !== waveSessionGen) return;
      const batch = rankAndPickBatch(pool, BATCH_SIZE);
      if (batch.length === 0) {
        notify("Не удалось подобрать треки для Волны", true);
        return;
      }

      const [first, ...rest] = batch;
      if (gen !== waveSessionGen) return;

      waveSessionActive = true;
      sessionUris = new Set([first.uri]);
      queuedWaveUris = [];
      waveHistory = [first.uri];
      waveHistoryIndex = 0;
      waveContextUri = first.uri;
      pendingStartUri = first.uri;
      lastSeekZeroAt = 0;
      navigatingWaveHistory = false;
      startingWaveTimestamp = Date.now();

      await Spicetify.Player.playUri(first.uri);
      if (gen !== waveSessionGen || !waveSessionActive) return;

      if (rest.length > 0) {
        await sleepTracked(250);
        if (gen !== waveSessionGen || !waveSessionActive) return;
        try {
          await addTracksToSpotifyQueue(rest, true);
          if (gen === waveSessionGen && waveSessionActive) {
            for (const t of rest) {
              sessionUris.add(t.uri);
              queuedWaveUris.push(t.uri);
            }
          }
        } catch (e) { logWave(String(e), "warn"); notify("Не удалось подтвердить пополнение очереди", true); }
      }
    } catch (_) {
      notify("Ошибка запуска Моей волны", true);
    } finally {
      finishWaveOperation();
    }
  }

  async function refillWaveQueueIfNeeded() {
    if (!waveSessionActive || waveBusy) return;
    const upcoming = getRealUpcomingQueueCount();
    if (upcoming > REFILL_THRESHOLD) return;

    const gen = waveSessionGen;
    waveBusy = true;
    try {
      const pool = await buildCandidatePool(false);
      if (gen !== waveSessionGen || !waveSessionActive) return;
      const nextBatch = rankAndPickBatch(pool, BATCH_SIZE);
      if (nextBatch.length > 0) {
        await addTracksToSpotifyQueue(nextBatch);
        if (gen === waveSessionGen && waveSessionActive) {
          for (const t of nextBatch) {
            sessionUris.add(t.uri);
            queuedWaveUris.push(t.uri);
          }
          logWave(`Wave refill: +${nextBatch.length} tracks (upcoming=${upcoming})`);
        }
      }
    } catch (e) {
      logWave(String(e), "warn");
    } finally {
      finishWaveOperation();
    }
  }

  async function continueWaveFromStall() {
    if (!waveSessionActive || waveBusy) return;
    const gen = waveSessionGen;
    waveBusy = true;
    renderHeroState();
    try {
      let pool = await buildCandidatePool(false);
      if (gen !== waveSessionGen || !waveSessionActive) return;
      let batch = rankAndPickBatch(pool, BATCH_SIZE);
      if (batch.length === 0) {
        pool = await buildCandidatePool(true);
        if (gen !== waveSessionGen || !waveSessionActive) return;
        batch = rankAndPickBatch(pool, BATCH_SIZE);
      }
      if (batch.length === 0) return;

      const [first, ...rest] = batch;
      sessionUris.add(first.uri);
      queuedWaveUris = [];
      if (waveHistory[waveHistoryIndex] !== first.uri) {
        waveHistory = waveHistory.slice(0, waveHistoryIndex + 1);
        waveHistory.push(first.uri);
        if (waveHistory.length > 200) waveHistory.shift();
        waveHistoryIndex = waveHistory.length - 1;
      }
      waveContextUri = first.uri;
      pendingStartUri = first.uri;
      startingWaveTimestamp = Date.now();
      await Spicetify.Player.playUri(first.uri);
      if (gen !== waveSessionGen || !waveSessionActive) return;
      if (rest.length > 0) {
        await sleepTracked(250);
        if (gen !== waveSessionGen || !waveSessionActive) return;
        try {
          await addTracksToSpotifyQueue(rest);
          if (gen === waveSessionGen && waveSessionActive) {
            for (const t of rest) {
              sessionUris.add(t.uri);
              queuedWaveUris.push(t.uri);
            }
          }
        } catch (_) {}
      }
    } catch (_) {
    } finally {
      finishWaveOperation();
    }
  }
