  async function fetchLibrarySlice(offset, limit) {
    try {
      const res = await withTimeout(
        Spicetify.Platform.LibraryAPI.getTracks({
          offset: offset || 0,
          limit: limit || 60,
        }),
        5500,
        null
      );
      if (!res) return { items: [], total: 0 };
      const items = Array.isArray(res) ? res : res?.items || [];
      const total = Number(res?.totalLength ?? res?.unfilteredTotalLength ?? res?.total ?? items.length);
      return {
        items: items
          .map((item) => normalizeCandidate(item, "library", "library", "library"))
          .filter(Boolean),
        total,
      };
    } catch (_) {
      return { items: [], total: 0 };
    }
  }

  async function fetchStratifiedLibraryTracks() {
    const first = await fetchLibrarySlice(0, 60);
    const merged = new Map();
    for (const t of first.items) {
      merged.set(t.uri, t);
    }

    if (first.total > 120) {
      const midOffset = Math.min(
        Math.max(60, Math.floor(first.total * (0.25 + Math.random() * 0.35))),
        Math.max(60, first.total - 50)
      );
      const deepOffset = Math.min(
        Math.max(60, Math.floor(first.total * (0.65 + Math.random() * 0.25))),
        Math.max(60, first.total - 50)
      );
      const extraSlices = await Promise.all([
        fetchLibrarySlice(midOffset, 50),
        fetchLibrarySlice(deepOffset, 50),
      ]);
      for (const slice of extraSlices) {
        for (const t of slice.items) {
          if (!merged.has(t.uri)) merged.set(t.uri, t);
        }
      }
    }
    return Array.from(merged.values());
  }

  async function fetchUserTopTracks() {
    try {
      const [shortRes, medRes] = await Promise.all([
        withTimeout(
          Spicetify.CosmosAsync.get("https://api.spotify.com/v1/me/top/tracks?time_range=short_term&limit=35"),
          5500,
          null
        ),
        withTimeout(
          Spicetify.CosmosAsync.get("https://api.spotify.com/v1/me/top/tracks?time_range=medium_term&limit=35"),
          5500,
          null
        ),
      ]);
      const merged = new Map();
      for (const res of [shortRes, medRes]) {
        const items = res?.items || [];
        for (const item of items) {
          const track = normalizeCandidate(item, "top", "top", "user_top");
          if (track && !merged.has(track.uri)) merged.set(track.uri, track);
        }
      }
      return Array.from(merged.values());
    } catch (_) {
      return [];
    }
  }

  function flattenRootlistPlaylists(node, out) {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const child of node) flattenRootlistPlaylists(child, out);
      return;
    }
    if (node.type === "playlist" && typeof node.uri === "string" && node.uri.startsWith("spotify:playlist:")) {
      out.push({ uri: node.uri, name: node.name || "" });
    }
    if (Array.isArray(node.items)) {
      flattenRootlistPlaylists(node.items, out);
    }
  }

  async function fetchMoodAndPersonalMixTracks() {
    try {
      const rootApi = Spicetify.Platform?.RootlistAPI;
      if (!rootApi || typeof rootApi.getContents !== "function") return [];
      const root = await withTimeout(rootApi.getContents(), 5500, null);
      const playlists = [];
      flattenRootlistPlaylists(root, playlists);
      if (playlists.length === 0) return [];

      const moodRe = MOOD_PLAYLIST_KEYWORDS[waveState.mood];
      const ranked = [...playlists].sort((a, b) => {
        let sa = PERSONAL_MIX_RE.test(a.name) ? 2 : 0;
        let sb = PERSONAL_MIX_RE.test(b.name) ? 2 : 0;
        if (moodRe) {
          if (moodRe.test(a.name)) sa += 5;
          if (moodRe.test(b.name)) sb += 5;
        }
        return sb - sa + (Math.random() - 0.5);
      });

      const chosen = ranked.slice(0, 2);
      const results = await Promise.all(
        chosen.map(async (pl) => {
          const contents = await withTimeout(
            Spicetify.Platform.PlaylistAPI.getContents(pl.uri, { offset: 0, limit: 50 }),
            5500,
            null
          );
          const items = contents?.items || [];
          const moodMatch = Boolean(moodRe && moodRe.test(pl.name));
          return items
            .map((item) => {
              const cand = normalizeCandidate(item, "playlist", "playlist", pl.uri);
              if (cand && moodMatch) cand.moodBoosted = true;
              return cand;
            })
            .filter(Boolean);
        })
      );

      const merged = new Map();
      for (const list of results) {
        for (const t of list) {
          if (!merged.has(t.uri)) merged.set(t.uri, t);
        }
      }
      return Array.from(merged.values());
    } catch (_) {
      return [];
    }
  }

  async function fetchSeedMixTracks(seedUri, channel, seedCluster) {
    if (!seedUri || (!seedUri.startsWith("spotify:track:") && !seedUri.startsWith("spotify:artist:"))) {
      return [];
    }
    try {
      const url = `${SEED_PLAYLIST_ENDPOINT}${encodeURIComponent(seedUri)}?response-format=json`;
      const res = await withTimeout(Spicetify.CosmosAsync.get(url), 5500, null);
      const mixUri = res?.mediaItems?.[0]?.uri;
      if (!mixUri) return [];
      const contents = await withTimeout(
        Spicetify.Platform.PlaylistAPI.getContents(mixUri, {
          offset: 0,
          limit: 70,
        }),
        5500,
        null
      );
      const items = contents?.items || [];
      return items
        .map((item) => normalizeCandidate(item, "discovery", channel || "mix", seedCluster || seedUri))
        .filter(Boolean);
    } catch (_) {
      return [];
    }
  }

  async function fetchRelatedArtistTracks(artistUris) {
    if (!Array.isArray(artistUris) || artistUris.length === 0) return [];
    const reqFn = Spicetify?.GraphQL?.Request;
    const def = Spicetify?.GraphQL?.Definitions?.queryArtistOverview;
    if (typeof reqFn !== "function" || !def) return [];

    try {
      const relatedUris = [];
      const seen = new Set();
      await Promise.all(
        artistUris.slice(0, 2).map(async (artistUri) => {
          const res = await withTimeout(
            reqFn(def, {
              uri: artistUri,
              locale: "",
              preReleaseV2: false,
              includeMusicVideoPreviews: false,
            }),
            5500,
            null
          );
          const relItems = res?.data?.artistUnion?.relatedContent?.relatedArtists?.items || [];
          for (const rel of relItems) {
            const uri = rel?.uri;
            if (uri && uri.startsWith("spotify:artist:") && !seen.has(uri)) {
              seen.add(uri);
              relatedUris.push(uri);
              if (relatedUris.length >= 3) break;
            }
          }
        })
      );

      if (relatedUris.length === 0) return [];
      const mixLists = await Promise.all(
        relatedUris.slice(0, 3).map((relUri) => fetchSeedMixTracks(relUri, "related", relUri))
      );
      const merged = new Map();
      for (const list of mixLists) {
        for (const t of list) {
          if (!merged.has(t.uri)) merged.set(t.uri, t);
        }
      }
      return Array.from(merged.values());
    } catch (_) {
      return [];
    }
  }

  async function fetchRecentTracks() {
    try {
      const api = Spicetify.Platform.RecentlyPlayedAPI;
      if (!api || typeof api.getRecentlyPlayed !== "function") return [];
      const res = await withTimeout(api.getRecentlyPlayed({ limit: 30 }), 5500, null);
      const items = Array.isArray(res) ? res : res?.items || [];
      return items
        .map((item) => normalizeCandidate(item, "recent", "mix", "recent"))
        .filter(Boolean);
    } catch (_) {
      return [];
    }
  }

  function pickDiverseSeeds(libraryTracks, topTracks, playlistTracks) {
    const seeds = [];
    const seen = new Set();

    const pushSeed = (uri) => {
      if (uri && uri.startsWith("spotify:track:") && !seen.has(uri)) {
        seen.add(uri);
        seeds.push(uri);
      }
    };

    if (seedTrack?.canonicalUri) {
      pushSeed(seedTrack.canonicalUri);
    }
    if (sessionRecentLikedSeed) {
      pushSeed(sessionRecentLikedSeed);
    }

    const current = getCurrentPlayerTrack();
    if (current?.canonicalUri?.startsWith("spotify:track:") && !seedTrack) {
      pushSeed(current.canonicalUri);
    }

    const moodRe = MOOD_KEYWORDS[waveState.mood];
    const combined = [...playlistTracks, ...topTracks, ...libraryTracks];
    const likedArtists = waveState.liked_artists || {};

    const scoredSeeds = [...combined].sort((a, b) => {
      let sa = Number(likedArtists[a.artistKey] || 0) * 2 + (sessionArtistBoost.get(a.artistKey) || 0) * 2;
      let sb = Number(likedArtists[b.artistKey] || 0) * 2 + (sessionArtistBoost.get(b.artistKey) || 0) * 2;
      if (waveState.mood !== "balanced") {
        if (a.moodBoosted || (moodRe && moodRe.test(`${a.title} ${a.album}`))) sa += 20;
        if (b.moodBoosted || (moodRe && moodRe.test(`${b.title} ${b.album}`))) sb += 20;
      }
      return sb - sa + (Math.random() * 8 - 4);
    });

    for (const track of scoredSeeds) {
      if (seeds.length >= 5) break;
      if (waveState.language === "ru" && !track.isRussian && Math.random() < 0.75) {
        continue;
      }
      if (waveState.language === "intl" && track.isRussian && Math.random() < 0.75) {
        continue;
      }
      pushSeed(track.uri);
    }

    return seeds.slice(0, 5);
  }
