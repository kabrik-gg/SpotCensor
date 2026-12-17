  async function goToPreviousWaveTrack() {
    if (handlingWaveBack) return;
    handlingWaveBack = true;
    let awaitingSongChange = false;

    const savedHistoryIndex = waveHistoryIndex;
    const savedQueuedUris = [...queuedWaveUris];
    const savedReturnedViaBack = returnedViaBack;

    try {
      const rawProgress = Number(Spicetify?.Player?.getProgress?.() || 0);
      const recentlyRestarted = Date.now() - lastSeekZeroAt < 2500;
      logWave(
        `Wave back trigger: idx=${waveHistoryIndex}/${waveHistory.length} progress=${Math.round(rawProgress)}ms`
      );

      if ((!recentlyRestarted && rawProgress > 3000) || waveHistoryIndex <= 0) {
        lastSeekZeroAt = Date.now();
        if (typeof Spicetify?.Player?.seek === "function") {
          Spicetify.Player.seek(0);
        }
        return;
      }

      lastSeekZeroAt = 0;
      const prevUri = waveHistory[waveHistoryIndex - 1];
      if (!prevUri || !prevUri.startsWith("spotify:track:")) {
        if (typeof Spicetify?.Player?.seek === "function") {
          Spicetify.Player.seek(0);
        }
        return;
      }

      const fromIdx = waveHistoryIndex;
      const toIdx = waveHistoryIndex - 1;
      const currentUri =
        getCurrentPlayerTrack()?.canonicalUri || waveHistory[waveHistoryIndex] || "";

      logWave(`Wave back: ${fromIdx} -> ${toIdx} (${prevUri})`);
      waveHistoryIndex = toIdx;
      navigatingWaveHistory = true;
      returnedViaBack = true;
      startingWaveTimestamp = Date.now();
      sessionUris.add(prevUri);

      pendingBackTargetUri = prevUri;
      awaitingSongChange = true;
      if (pendingBackTimeout) clearTimeout(pendingBackTimeout);
      pendingBackTimeout = setTimeout(() => {
        pendingBackTimeout = 0;
        pendingBackTargetUri = "";
        handlingWaveBack = false;
      }, 1500);

      const items = [{ uri: prevUri }];
      if (currentUri && currentUri.startsWith("spotify:track:") && currentUri !== prevUri) {
        items.push({ uri: currentUri });
        if (queuedWaveUris[0] !== currentUri) {
          queuedWaveUris = [currentUri, ...queuedWaveUris.filter((u) => u !== currentUri)];
        }
      }

      const PlayerAPI = Spicetify?.Platform?.PlayerAPI;
      const beforeTarget = findFirstRealQueueItem(Spicetify?.Queue?.nextTracks);

      if (
        PlayerAPI &&
        typeof PlayerAPI.insertIntoQueue === "function" &&
        beforeTarget?.uri
      ) {
        try {
          await PlayerAPI.insertIntoQueue(items, { before: beforeTarget });
          if (typeof PlayerAPI.skipToNext === "function") {
            await PlayerAPI.skipToNext();
          } else {
            Spicetify.Player.next();
          }
          return;
        } catch (_) {}
      }

      const gen = waveSessionGen;
      waveContextUri = prevUri;
      await Spicetify.Player.playUri(prevUri);
      const requeue = items.slice(1).filter(t => !queueSnapshot().some(q => q.uri === t.uri));
      if (requeue.length > 0) {
        setTimeout(() => {
          if (gen === waveSessionGen && waveSessionActive) {
            addTracksToSpotifyQueue(requeue).catch(() => {});
          }
        }, 350);
      }
    } catch (_) {
      waveHistoryIndex = savedHistoryIndex;
      queuedWaveUris = savedQueuedUris;
      returnedViaBack = savedReturnedViaBack;
      navigatingWaveHistory = false;
      awaitingSongChange = false;
      pendingBackTargetUri = "";
      if (pendingBackTimeout) {
        clearTimeout(pendingBackTimeout);
        pendingBackTimeout = 0;
      }
    } finally {
      if (!awaitingSongChange) {
        handlingWaveBack = false;
      }
    }
  }

  function triggerWaveBack() {
    const now = Date.now();
    if (now - lastWaveBackTriggerAt < 350) {
      return;
    }
    lastWaveBackTriggerAt = now;
    goToPreviousWaveTrack();
  }

  function installWaveBackInterceptor() {
    let hooked = false;
    const PlayerAPI = Spicetify?.Platform?.PlayerAPI;
    if (
      PlayerAPI &&
      typeof PlayerAPI.skipToPrevious === "function" &&
      !PlayerAPI.skipToPrevious.__scwWaveBackWrapped
    ) {
      const origSkipToPrevious = PlayerAPI.skipToPrevious;
      const wrappedSkipToPrevious = function () {
        if (waveSessionActive && waveHistory.length > 0) {
          triggerWaveBack();
          return Promise.resolve();
        }
        return origSkipToPrevious.apply(this, arguments);
      };
      wrappedSkipToPrevious.__scwWaveBackWrapped = true;
      PlayerAPI.skipToPrevious = wrappedSkipToPrevious;
      hooked = true;
    }

    const emitters = new Set([
      PlayerAPI?.getEvents?.(),
      Spicetify?.Player?.origin?.getEvents?.(),
    ]);

    for (const emitter of emitters) {
      if (!emitter || typeof emitter.addListener !== "function") continue;
      if (emitter.__scwWaveBackHooked) {
        hooked = true;
        continue;
      }
      emitter.addListener("action", (ev) => {
        if (
          ev?.data?.action === "skipToPrevious" &&
          waveSessionActive &&
          waveHistory.length > 0
        ) {
          try {
            ev?.preventDefault?.();
          } catch (_) {}
          try {
            ev?.stopImmediatePropagation?.();
          } catch (_) {}
          triggerWaveBack();
        } else if (ev?.data?.action === "skipToNext" && waveSessionActive) {
          setTimeout(refillWaveQueueIfNeeded, 200);
        }
      });
      emitter.__scwWaveBackHooked = true;
      hooked = true;
    }

    if (!window.__scwWaveBackDomHooked) {
      document.addEventListener(
        "click",
        (event) => {
          const btn = event.target?.closest?.('button[data-testid="control-button-skip-back"]');
          if (!btn || !waveSessionActive || waveHistory.length === 0) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          triggerWaveBack();
        },
        true
      );
      window.__scwWaveBackDomHooked = true;
    }

    if (hooked) {
      logWave("Wave back action hook attached");
    }
    return hooked;
  }
