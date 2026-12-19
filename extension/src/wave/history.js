  async function goToPreviousWaveTrack(opts = {}) {
    if (handlingWaveBack) return;
    handlingWaveBack = true;
    let awaitingSongChange = false;

    const savedHistoryIndex = waveHistoryIndex;
    const savedQueuedUris = [...queuedWaveUris];
    const savedReturnedViaBack = returnedViaBack;

    try {
      const forcePrevious = Boolean(opts && opts.forcePrevious);
      const rawProgress = Number(Spicetify?.Player?.getProgress?.() || 0);
      const recentlyRestarted = Date.now() - lastSeekZeroAt < 2500;
      logWave(
        `Wave back trigger: idx=${waveHistoryIndex}/${waveHistory.length} progress=${Math.round(rawProgress)}ms`
      );

      if ((!forcePrevious && !recentlyRestarted && rawProgress > 3000) || waveHistoryIndex <= 0) {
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
        (opts && opts.fromUri) ||
        getCurrentPlayerTrack()?.canonicalUri ||
        waveHistory[waveHistoryIndex] ||
        "";

      logWave(`Wave back: ${fromIdx} -> ${toIdx} (${prevUri})`);
      waveHistoryIndex = toIdx;
      navigatingWaveHistory = true;
      returnedViaBack = true;
      startingWaveTimestamp = Date.now();
      sessionUris.add(prevUri);

      pendingBackTargetUri = prevUri;
      pendingBackPlayUri = "";
      awaitingSongChange = true;
      if (pendingBackTimeout) clearTimeout(pendingBackTimeout);
      pendingBackTimeout = setTimeout(() => {
        pendingBackTimeout = 0;
        pendingBackTargetUri = "";
        pendingBackPlayUri = "";
        handlingWaveBack = false;
      }, 1800);

      const playPrevUri = await resolvePlayableWaveUri(prevUri);
      pendingBackPlayUri = playPrevUri;
      sessionUris.add(playPrevUri);

      const items = [{ uri: playPrevUri }];
      if (currentUri && currentUri.startsWith("spotify:track:") && currentUri !== prevUri) {
        const requeueUri = await resolvePlayableWaveUri(currentUri);
        sessionUris.add(requeueUri);
        items.push({ uri: requeueUri });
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

      if (!beforeTarget && typeof Spicetify?.addToQueue === "function") {
        try {
          await Spicetify.addToQueue(items);
          if (PlayerAPI && typeof PlayerAPI.skipToNext === "function") {
            await PlayerAPI.skipToNext();
          } else {
            Spicetify.Player.next();
          }
          return;
        } catch (_) {}
      }

      const gen = waveSessionGen;
      waveContextUri = prevUri;
      pendingBackPlayUri = prevUri;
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
      pendingBackPlayUri = "";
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
    if (now - lastWaveBackTriggerAt < 120) {
      return;
    }
    lastWaveBackTriggerAt = now;
    goToPreviousWaveTrack();
  }

  function installWaveBackInterceptor() {
    let hooked = false;
    const PlayerAPI = Spicetify?.Platform?.PlayerAPI;
    const wrapSkipPrev = (target) => {
      if (
        target &&
        typeof target.skipToPrevious === "function" &&
        !target.skipToPrevious.__scwWaveBackWrapped
      ) {
        const origSkipToPrevious = target.skipToPrevious;
        const wrappedSkipToPrevious = function () {
          if (waveSessionActive && waveHistory.length > 0) {
            triggerWaveBack();
            return Promise.resolve();
          }
          return origSkipToPrevious.apply(this, arguments);
        };
        wrappedSkipToPrevious.__scwWaveBackWrapped = true;
        target.skipToPrevious = wrappedSkipToPrevious;
        hooked = true;
      } else if (target?.skipToPrevious?.__scwWaveBackWrapped) {
        hooked = true;
      }
    };
    wrapSkipPrev(PlayerAPI);
    if (Spicetify?.Player?.origin && Spicetify.Player.origin !== PlayerAPI) {
      wrapSkipPrev(Spicetify.Player.origin);
    }
    if (
      Spicetify?.Player &&
      typeof Spicetify.Player.back === "function" &&
      !Spicetify.Player.back.__scwWaveBackWrapped
    ) {
      const origBack = Spicetify.Player.back;
      const wrappedBack = function () {
        if (waveSessionActive && waveHistory.length > 0) {
          triggerWaveBack();
          return;
        }
        return origBack.apply(this, arguments);
      };
      wrappedBack.__scwWaveBackWrapped = true;
      Spicetify.Player.back = wrappedBack;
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
          const btn = event.target?.closest?.('[data-testid="control-button-skip-back"]');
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
