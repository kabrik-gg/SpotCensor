  function syncTrackedPlayTime() {
    if (!trackedWaveItem) return;
    const now = Date.now();
    const isPlaying = Boolean(Spicetify?.Player?.isPlaying?.());
    if (trackedWaveItem.playingSince) {
      trackedWaveItem.accumulatedPlayMs += Math.max(0, now - trackedWaveItem.playingSince);
      trackedWaveItem.playingSince = isPlaying ? now : 0;
    } else if (isPlaying) {
      trackedWaveItem.playingSince = now;
    }
  }

  function getTrackedElapsedMs(tracked, now) {
    if (!tracked) return 0;
    let total = tracked.accumulatedPlayMs || 0;
    if (tracked.playingSince) {
      total += Math.max(0, now - tracked.playingSince);
    }
    return total;
  }

  function onPlayPause() {
    syncTrackedPlayTime();
    renderHeroState();
    startCanvasLoop();
  }

  function onSongChange() {
    const prev = trackedWaveItem;
    const now = Date.now();
    const current = getCurrentPlayerTrack();
    const curContextUri = Spicetify?.Player?.data?.context?.uri || "";

    if (pendingStartUri && current && (current.canonicalUri === pendingStartUri || current.rawUri === pendingStartUri)) {
      waveContextUri = curContextUri || current.canonicalUri;
      pendingStartUri = "";
    }

    if (pendingBackTargetUri && current && current.canonicalUri === pendingBackTargetUri) {
      pendingBackTargetUri = "";
      handlingWaveBack = false;
      if (pendingBackTimeout) {
        clearTimeout(pendingBackTimeout);
        pendingBackTimeout = 0;
      }
    }

    const isSameTrackSwap = Boolean(
      prev?.track &&
      current &&
      current.rawUri !== prev.track.rawUri &&
      (current.canonicalUri === prev.track.canonicalUri ||
        replacementOrigByUri.get(current.rawUri) === prev.track.canonicalUri ||
        replacementOrigByUri.get(current.canonicalUri) === prev.track.canonicalUri ||
        (current.rawUri.startsWith("spotify:local:") &&
          normalizeText(current.title) === normalizeText(prev.track.title)))
    );

    if (isSameTrackSwap) {
      if (waveSessionActive) {
        sessionUris.add(current.rawUri);
        if (current.canonicalUri) sessionUris.add(current.canonicalUri);
      }
      trackedWaveItem = {
        ...prev,
        accumulatedPlayMs: getTrackedElapsedMs(prev, now),
        track: current,
        playingSince: Spicetify?.Player?.isPlaying?.() ? now : 0,
      };
      renderHeroState();
      return;
    }

    const isHistoryJump = navigatingWaveHistory;
    navigatingWaveHistory = false;
    let shouldPivot = false;

    if (waveSessionActive) {
      decaySessionMaps();
    }

    if (!isHistoryJump && prev?.track && !prev.explicit) {
      const elapsed = getTrackedElapsedMs(prev, now);
      const durationMs = prev.track.durationMs || 180000;
      const skipThreshold = Math.min(durationMs * 0.4, 25000);
      const completedThreshold = Math.min(durationMs * 0.85, 120000);
      const prevMeta = trackMetaByUri.get(prev.track.canonicalUri);
      const prevArtistKey =
        prevMeta?.artistKey || normalizeText(extractPrimaryArtist(prev.track.artist));
      const prevCluster = prevMeta?.seedCluster || "";

      if (prev.wasFromBack && elapsed >= 20000) {
        consecutiveSkips = 0;
        bumpSessionMap(sessionArtistBoost, prevArtistKey, 8, -35, 35);
        bumpSessionMap(sessionClusterBoost, prevCluster, 12, -35, 30);
        if (prev.track.canonicalUri.startsWith("spotify:track:")) {
          sessionRecentLikedSeed = prev.track.canonicalUri;
        }
        void sendFeedback("replay", prev.track);
      } else if (elapsed >= 1500 && elapsed < 5000) {
        consecutiveSkips += 1;
        bumpSessionMap(sessionArtistBoost, prevArtistKey, -10, -35, 35);
        bumpSessionMap(sessionClusterBoost, prevCluster, -14, -35, 30);
        void sendFeedback("hard_skip", prev.track);
        if (consecutiveSkips >= 2) shouldPivot = true;
      } else if (elapsed >= 5000 && elapsed < skipThreshold) {
        consecutiveSkips += 1;
        bumpSessionMap(sessionArtistBoost, prevArtistKey, -4, -35, 35);
        bumpSessionMap(sessionClusterBoost, prevCluster, -6, -35, 30);
        void sendFeedback("skip", prev.track);
        if (consecutiveSkips >= 2) shouldPivot = true;
      } else if (elapsed >= completedThreshold) {
        consecutiveSkips = 0;
        bumpSessionMap(sessionArtistBoost, prevArtistKey, 7, -35, 35);
        bumpSessionMap(sessionClusterBoost, prevCluster, 10, -35, 30);
        if (prev.track.canonicalUri.startsWith("spotify:track:")) {
          sessionRecentLikedSeed = prev.track.canonicalUri;
        }
        void sendFeedback("completed", prev.track);
      } else if (elapsed >= skipThreshold) {
        consecutiveSkips = 0;
        bumpSessionMap(sessionArtistBoost, prevArtistKey, 4, -35, 35);
        bumpSessionMap(sessionClusterBoost, prevCluster, 5, -35, 30);
        void sendFeedback("played", prev.track);
      }
    }

    if (!current) {
      trackedWaveItem = null;
      renderHeroState();
      return;
    }

    const item = Spicetify?.Player?.data?.item;
    const isQueuedItem =
      item?.provider === "queue" ||
      item?.metadata?.is_queued === "true" ||
      item?.metadata?.is_queued === true;
    const sameContext = Boolean(waveContextUri && curContextUri === waveContextUri);

    const isLocalSwapOfTracked =
      waveSessionActive &&
      current.rawUri.startsWith("spotify:local:") &&
      trackedWaveItem?.track &&
      normalizeText(current.title) === normalizeText(trackedWaveItem.track.title);

    const matchesSession =
      waveSessionActive &&
      (isHistoryJump ||
        isQueuedItem ||
        sameContext ||
        isLocalSwapOfTracked ||
        sessionUris.has(current.canonicalUri) ||
        sessionUris.has(current.rawUri) ||
        now - startingWaveTimestamp < 4000);

    if (matchesSession) {
      sessionUris.add(current.canonicalUri);
      if (!isHistoryJump) {
        const idx = queuedWaveUris.indexOf(current.canonicalUri);
        if (idx !== -1) {
          queuedWaveUris = queuedWaveUris.slice(idx + 1);
        }
        if (current.canonicalUri.startsWith("spotify:track:")) {
          if (waveHistory[waveHistoryIndex] === current.canonicalUri) {
            // Same canonical track (e.g., SpotCensor replaced explicit version with local clean audio).
          } else if (waveHistory[waveHistoryIndex + 1] === current.canonicalUri) {
            waveHistoryIndex += 1;
          } else {
            waveHistory = waveHistory.slice(0, waveHistoryIndex + 1);
            waveHistory.push(current.canonicalUri);
            if (waveHistory.length > 200) {
              waveHistory.shift();
            }
            waveHistoryIndex = waveHistory.length - 1;
          }
        }
      }
      const wasBack = returnedViaBack;
      returnedViaBack = false;
      trackedWaveItem = {
        track: current,
        startedAt: now,
        accumulatedPlayMs: 0,
        playingSince: Spicetify?.Player?.isPlaying?.() ? now : 0,
        wasFromBack: wasBack,
      };
      if (shouldPivot) {
        if (pendingPivotTimer) clearTimeout(pendingPivotTimer);
        const gen = waveSessionGen;
        pendingPivotTimer = setTimeout(() => {
          pendingPivotTimer = 0;
          if (gen === waveSessionGen && waveSessionActive) {
            void pivotWaveQueue();
          }
        }, 180);
      } else {
        refillWaveQueueIfNeeded();
      }
      if (!isHistoryJump && waveHistory.length > 1 && current.canonicalUri === waveContextUri) {
        if (pendingStallTimer) clearTimeout(pendingStallTimer);
        const gen = waveSessionGen;
        pendingStallTimer = setTimeout(() => {
          pendingStallTimer = 0;
          if (
            gen === waveSessionGen &&
            waveSessionActive &&
            !Spicetify?.Player?.isPlaying?.() &&
            Number(Spicetify?.Player?.getProgress?.() || 0) < 1000 &&
            getRealUpcomingQueueCount() === 0
          ) {
            logWave("Wave end-of-queue stall detected; auto-continuing");
            void continueWaveFromStall();
          }
        }, 280);
      }
    } else {
      returnedViaBack = false;
      trackedWaveItem = null;
      if (waveSessionActive && now - startingWaveTimestamp > 4000) {
        logWave(`Wave session ended (external context: ${curContextUri || current.rawUri})`);
        pendingWaveRestart = false;
        waveSessionGen += 1;
        clearWaveTimers();
        resetSessionBoosts();
        waveSessionActive = false;
        waveHistory = [];
        waveHistoryIndex = -1;
        waveContextUri = "";
        pendingStartUri = "";
        navigatingWaveHistory = false;
      }
    }

    renderHeroState();
  }
