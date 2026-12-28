  function scoreCandidate(track, channelBonuses) {
    let score = Math.random() * 6;

    if (waveState.character === "familiar") {
      score += track.inLibrary ? 30 : -14;
    } else if (waveState.character === "discovery") {
      score += !track.inLibrary ? 30 : -26;
    } else {
      score += !track.inLibrary ? 14 : 11;
    }

    if (waveState.language === "ru") {
      score += track.isRussian ? 28 : -34;
    } else if (waveState.language === "intl") {
      score += track.isRussian ? -34 : 28;
    }

    const likedWeight = Number((waveState.liked_artists || {})[track.artistKey] || 0);
    const dislikedWeight = Number((waveState.disliked_artists || {})[track.artistKey] || 0);
    score += Math.min(likedWeight * 4, 30);
    score -= Math.min(dislikedWeight * 6, 48);

    score += sessionArtistBoost.get(track.artistKey) || 0;
    if (track.seedCluster) {
      score += sessionClusterBoost.get(track.seedCluster) || 0;
    }

    const ch = track.channel || track.source || "mix";
    score += Number(channelBonuses[ch] || 0);

    const moodRe = MOOD_KEYWORDS[waveState.mood];
    if (track.moodBoosted || (moodRe && moodRe.test(`${track.title} ${track.album}`))) {
      score += 12;
    }

    return score;
  }

  function buildTrackFilterSets(excludeRecent) {
    const dislikedUris = new Set(waveState.disliked_uris || []);
    const recentUris = new Set(excludeRecent ? waveState.recent_uris || [] : []);
    return { dislikedUris, recentUris };
  }

  function computePairSimilarity(a, b) {
    if (a.artistKey && b.artistKey && a.artistKey === b.artistKey) return 1.0;
    if (a.albumKey && b.albumKey && a.albumKey === b.albumKey) return 0.8;
    if (a.seedCluster && b.seedCluster && a.seedCluster === b.seedCluster) return 0.4;
    if (a.source && b.source && a.source === b.source) return 0.1;
    return 0.0;
  }

  function rankAndPickBatch(pool, count) {
    const { dislikedUris, recentUris } = buildTrackFilterSets(true);
    let eligible = pool.filter(
      (t) =>
        !dislikedUris.has(t.uri) &&
        !recentUris.has(t.uri) &&
        !sessionUris.has(t.uri)
    );

    if (eligible.length < count) {
      eligible = pool.filter(
        (t) => !dislikedUris.has(t.uri) && !sessionUris.has(t.uri)
      );
    }

    if (eligible.length === 0) {
      eligible = pool.filter((t) => !dislikedUris.has(t.uri));
    }

    const channelBonuses = {};
    for (const ch of ["library", "top", "mix", "related", "playlist"]) {
      const arm = getChannelArm(ch);
      channelBonuses[ch] = (sampleBeta(arm.alpha, arm.beta) - 0.5) * 24;
    }

    const scoredPool = eligible.map((track) => ({
      track,
      baseScore: scoreCandidate(track, channelBonuses),
    }));

    const lambda =
      waveState.character === "familiar"
        ? 0.8
        : waveState.character === "discovery"
        ? 0.65
        : 0.72;

    const picked = [];
    const remaining = [...scoredPool];
    const window = [...recentWindow];

    while (picked.length < count && remaining.length > 0) {
      const cooldownArtists = new Set(window.slice(-6).map((w) => w.artistKey).filter(Boolean));
      const nonCooldownExists = remaining.some((item) => !cooldownArtists.has(item.track.artistKey));
      const pacingAnchorSlot = waveState.character === "mix" && picked.length % 3 === 2;

      let bestIdx = 0;
      let bestMmr = -Infinity;

      for (let i = 0; i < remaining.length; i++) {
        const { track, baseScore } = remaining[i];
        if (nonCooldownExists && cooldownArtists.has(track.artistKey)) {
          continue;
        }

        let maxSim = 0;
        for (let j = 0; j < window.length; j++) {
          const sim = computePairSimilarity(track, window[j]);
          if (sim > maxSim) maxSim = sim;
        }

        const pacingBonus = pacingAnchorSlot && track.inLibrary ? 10 : 0;
        const mmrScore = lambda * baseScore - (1 - lambda) * maxSim * 35 + pacingBonus;
        if (mmrScore > bestMmr) {
          bestMmr = mmrScore;
          bestIdx = i;
        }
      }

      const chosen = remaining.splice(bestIdx, 1)[0].track;
      picked.push(chosen);
      window.push({
        artistKey: chosen.artistKey,
        albumKey: chosen.albumKey,
        seedCluster: chosen.seedCluster,
        source: chosen.source,
      });
      if (window.length > 8) window.shift();
    }

    recentWindow = window.slice(-8);
    return picked;
  }

  function getRealUpcomingQueueCount() {
    const nextTracks = Spicetify?.Queue?.nextTracks;
    if (!Array.isArray(nextTracks)) {
      return queuedWaveUris.length;
    }
    let count = 0;
    for (const t of nextTracks) {
      const provider = t?.provider || t?.contextTrack?.provider;
      const isQ = t?.metadata?.is_queued ?? t?.contextTrack?.metadata?.is_queued;
      if (provider === "queue" || isQ === "true" || isQ === true) {
        count += 1;
      }
    }
    return count;
  }

  function countUnusedPoolCandidates() {
    const disliked = new Set(waveState.disliked_uris || []);
    let count = 0;
    for (const t of candidatePool) {
      if (!disliked.has(t.uri) && !sessionUris.has(t.uri)) {
        count += 1;
      }
    }
    return count;
  }

  async function buildCandidatePool(forceRefresh) {
    const currentSeedKey = `${seedTrack?.canonicalUri || ""}|${waveState.character}|${waveState.language}|${waveState.mood}`;
    if (
      !forceRefresh &&
      countUnusedPoolCandidates() >= BATCH_SIZE &&
      poolSeedKey === currentSeedKey &&
      Date.now() - poolBuiltAt < 600000
    ) {
      return candidatePool;
    }

    const [libraryTracks, topTracks, playlistTracks] = await Promise.all([
      fetchStratifiedLibraryTracks(),
      fetchUserTopTracks(),
      fetchMoodAndPersonalMixTracks(),
    ]);

    const libUris = new Set(libraryTracks.map(t => t.uri));

    const seeds = pickDiverseSeeds(libraryTracks, topTracks, playlistTracks);
    const artistSeeds = [];
    const seenArtist = new Set();
    for (const t of [...topTracks, ...libraryTracks]) {
      if (t.artistUri && !seenArtist.has(t.artistUri)) {
        seenArtist.add(t.artistUri);
        artistSeeds.push(t.artistUri);
        if (artistSeeds.length >= 2) break;
      }
    }

    const [mixResults, relatedTracks] = await Promise.all([
      Promise.all(seeds.map((uri) => fetchSeedMixTracks(uri, "mix", uri))),
      fetchRelatedArtistTracks(artistSeeds),
    ]);

    const merged = new Map();
    const ingest = (track) => {
      if (!track) return;
      const inLib = track.inLibrary || libUris.has(track.uri);
      const tagged = inLib && !track.inLibrary ? { ...track, inLibrary: true } : track;
      if (!merged.has(tagged.uri)) {
        merged.set(tagged.uri, tagged);
        rememberTrackMeta(tagged);
      }
    };

    for (const list of mixResults) {
      for (const track of list) ingest(track);
    }
    for (const track of relatedTracks) ingest(track);
    for (const track of playlistTracks) ingest(track);
    for (const track of topTracks) ingest(track);
    for (const track of libraryTracks) ingest(track);

    if (merged.size < 20) {
      const recent = await fetchRecentTracks();
      for (const track of recent) ingest(track);
      if (seeds.length === 0 && recent.length > 0) {
        const recentSeeds = recent.slice(0, 2).map((t) => t.uri).filter(Boolean);
        const recentMixes = await Promise.all(
          recentSeeds.map((uri) => fetchSeedMixTracks(uri, "mix", uri))
        );
        for (const list of recentMixes) {
          for (const track of list) ingest(track);
        }
      }
    }

    if (merged.size < 20) {
      const followedArtists = await fetchFollowedArtistUris();
      const newArtists = followedArtists.filter((u) => !seenArtist.has(u)).slice(0, 3);
      if (newArtists.length > 0) {
        const [followedMixes, followedTop] = await Promise.all([
          Promise.all(newArtists.map((u) => fetchSeedMixTracks(u, "mix", u))),
          fetchArtistTopTracks(newArtists),
        ]);
        for (const list of followedMixes) {
          for (const track of list) ingest(track);
        }
        for (const track of followedTop) ingest(track);
      }
    }

    if (merged.size < 20) {
      const tasteTracks = await fetchWaveTasteFallbackTracks();
      for (const track of tasteTracks) ingest(track);
    }

    if (merged.size < 20) {
      const coldTracks = await fetchColdStartTracks();
      for (const track of coldTracks) ingest(track);
    }

    candidatePool = Array.from(merged.values());
    poolBuiltAt = Date.now();
    poolSeedKey = currentSeedKey;

    const counts = { library: 0, top: 0, mix: 0, related: 0, playlist: 0 };
    for (const t of candidatePool) {
      counts[t.channel] = (counts[t.channel] || 0) + 1;
    }
    logWave(
      `Wave v2 pool: ${candidatePool.length} tracks (lib=${counts.library}, top=${counts.top}, mix=${counts.mix}, rel=${counts.related}, pl=${counts.playlist})`
    );
    return candidatePool;
  }
