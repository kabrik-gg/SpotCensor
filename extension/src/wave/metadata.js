  function resolveCanonicalUri(rawUri, title, artist) {
    if (!rawUri) return "";
    if (rawUri.startsWith("spotify:track:")) {
      return rawUri;
    }
    if (replacementOrigByUri.has(rawUri)) {
      return replacementOrigByUri.get(rawUri);
    }
    if (
      rawUri.startsWith("spotify:local:") &&
      typeof window.__spotcensorGetOriginalTrackId === "function"
    ) {
      try {
        const origId = window.__spotcensorGetOriginalTrackId(
          rawUri,
          stripSpotcensorTag(title),
          artist
        );
        if (origId && /^[A-Za-z0-9]{22}$/.test(origId)) {
          return `spotify:track:${origId}`;
        }
      } catch (_) {}
    }
    return rawUri;
  }

  function extractArtistNames(item) {
    if (!item) return "";
    if (Array.isArray(item.artists) && item.artists.length > 0) {
      return item.artists
        .map((a) => (typeof a === "string" ? a : a?.name || ""))
        .filter(Boolean)
        .join(", ");
    }
    if (item.metadata) {
      return item.metadata.artist_name || "";
    }
    return item.artist || "";
  }

  function getCurrentPlayerTrack() {
    const item = Spicetify?.Player?.data?.item;
    if (!item || !item.uri) return null;
    const rawUri = item.uri;
    const title = stripSpotcensorTag(item.name || item.metadata?.title || "");
    const artist = extractArtistNames(item);
    const canonicalUri = resolveCanonicalUri(rawUri, title, artist);
    const cover =
      item.album?.images?.[0]?.url ||
      item.metadata?.image_xlarge_url ||
      item.metadata?.image_url ||
      "";
    const durationMs = Number(
      item.duration?.milliseconds ?? item.metadata?.duration ?? 0
    );
    return {
      rawUri,
      canonicalUri,
      title,
      artist,
      cover,
      durationMs,
      isTrack: canonicalUri.startsWith("spotify:track:") || rawUri.startsWith("spotify:local:"),
    };
  }

  function normalizeCandidate(item, source, channel, seedCluster) {
    if (!item) return null;
    const track = item.track || item;
    const rawUri = track.uri || "";
    if (!rawUri.startsWith("spotify:track:")) return null;
    if (
      track.isPlayable === false ||
      track.is_playable === false ||
      track.playability?.playable === false ||
      track.isLocal === true ||
      track.is_local === true
    ) {
      return null;
    }
    const title = stripSpotcensorTag(track.name || "");
    const artist = extractArtistNames(track);
    if (!title || !artist) return null;

    const firstArtist = Array.isArray(track.artists) ? track.artists[0] : null;
    const artistUri =
      firstArtist && typeof firstArtist === "object" && typeof firstArtist.uri === "string"
        ? firstArtist.uri
        : "";
    const albumName = track.album?.name || "";
    const albumKey = track.album?.uri || normalizeText(albumName);
    const durationMs = Number(
      track.duration?.milliseconds ?? track.duration_ms ?? 0
    );
    const ch = channel || source || "library";
    const cl = seedCluster || "";

    return {
      uri: rawUri,
      title,
      artist,
      artistKey: normalizeText(extractPrimaryArtist(artist)),
      artistUri,
      album: albumName,
      albumKey,
      durationMs,
      isRussian: hasCyrillic(title) || hasCyrillic(artist),
      source,
      channel: ch,
      seedCluster: cl,
      inLibrary: source === "library",
      cover:
        track.album?.images?.[0]?.url ||
        track.images?.[0]?.url ||
        "",
    };
  }

  function rememberTrackMeta(track) {
    if (!track?.uri) return;
    if (trackMetaByUri.size >= 1500) {
      const oldest = trackMetaByUri.keys().next().value;
      trackMetaByUri.delete(oldest);
    }
    trackMetaByUri.set(track.uri, {
      title: track.title || "",
      artist: track.artist || "",
      channel: track.channel || track.source || "mix",
      seedCluster: track.seedCluster || "",
      artistKey: track.artistKey || normalizeText(extractPrimaryArtist(track.artist)),
      albumKey: track.albumKey || "",
      source: track.source || "discovery",
    });
  }

  function decaySessionMaps() {
    for (const [k, v] of sessionArtistBoost.entries()) {
      const next = v * 0.85;
      if (Math.abs(next) < 0.2) sessionArtistBoost.delete(k);
      else sessionArtistBoost.set(k, next);
    }
    for (const [k, v] of sessionClusterBoost.entries()) {
      const next = v * 0.85;
      if (Math.abs(next) < 0.2) sessionClusterBoost.delete(k);
      else sessionClusterBoost.set(k, next);
    }
  }

  function bumpSessionMap(map, key, delta, minVal, maxVal) {
    if (!key) return;
    const cur = map.get(key) || 0;
    const next = Math.max(minVal, Math.min(maxVal, cur + delta));
    map.set(key, next);
  }

  function sampleNormal() {
    const u1 = Math.max(1e-7, Math.random());
    const u2 = Math.random();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  function sampleGamma(shape) {
    if (shape < 1) {
      const u = Math.max(1e-7, Math.random());
      return sampleGamma(1 + shape) * Math.pow(u, 1 / shape);
    }
    const d = shape - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (let i = 0; i < 64; i++) {
      const x = sampleNormal();
      const v = 1 + c * x;
      if (v <= 0) continue;
      const v3 = v * v * v;
      const u = Math.random();
      if (u < 1 - 0.0331 * x * x * x * x) return d * v3;
      if (Math.log(Math.max(1e-7, u)) < 0.5 * x * x + d * (1 - v3 + Math.log(v3))) {
        return d * v3;
      }
    }
    return shape;
  }

  function sampleBeta(alpha, beta) {
    const a = Math.max(0.5, Number(alpha) || 2.0);
    const b = Math.max(0.5, Number(beta) || 2.0);
    const x = sampleGamma(a);
    const y = sampleGamma(b);
    return x + y > 0 ? x / (x + y) : 0.5;
  }

  function getChannelArm(channel) {
    const persisted = (waveState.channel_stats || {})[channel] || {};
    const delta = sessionChannelDelta.get(channel) || { alpha: 0, beta: 0 };
    return {
      alpha: Math.max(1, (Number(persisted.alpha) || 2.0) + delta.alpha),
      beta: Math.max(1, (Number(persisted.beta) || 2.0) + delta.beta),
    };
  }

  async function loadWaveState() {
    try {
      const data = await apiGet("/api/wave/state");
      if (data && typeof data === "object") {
        waveState = { ...waveState, ...data };
      }
    } catch (_) {}
  }
