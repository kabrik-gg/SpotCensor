(function SpotCensorWave() {
  const API_BASE = "http://127.0.0.1:41957";
  const HERO_ID = "spotcensor-wave-hero";
  const STYLE_ID = "spotcensor-wave-styles";
  const GRID_CLASS = "scw-has-wave-sidebar";
  const COLLAPSE_STORAGE_KEY = "spotcensor_wave_collapsed";
  const POSITION_STORAGE_KEY = "spotcensor_wave_position_v1";
  const DROP_INDICATOR_ID = "spotcensor-wave-drop-indicator";
  const DRAG_GHOST_ID = "spotcensor-wave-drag-ghost";
  const REFILL_THRESHOLD = 5;
  const BATCH_SIZE = 15;
  const SEED_PLAYLIST_ENDPOINT =
    "https://spclient.wg.spotify.com/inspiredby-mix/v2/seed_to_playlist/";

  const WAVE_POSITIONS = [
    { id: "far-left", label: "Слева", dropHint: "Слева от медиатеки" },
    { id: "after-left", label: "У медиатеки", dropHint: "Между медиатекой и главной" },
    { id: "after-main", label: "У главной", dropHint: "Между главной и правой панелью" },
    { id: "far-right", label: "Справа", dropHint: "Справа от всех блоков" },
  ];
  const VALID_WAVE_POSITIONS = new Set(WAVE_POSITIONS.map((p) => p.id));
  const DEFAULT_BASE_GRID_ROWS = [
    ["top-banner", "top-banner", "top-banner"],
    ["global-nav", "global-nav", "global-nav"],
    ["left-sidebar", "main-view", "right-sidebar"],
    ["now-playing-bar", "now-playing-bar", "now-playing-bar"],
  ];

  const MOOD_PALETTES = {
    balanced: ["#1db954", "#1ed760", "#137a3a", "#0d4a26"],
    energetic: ["#1ed760", "#00e676", "#1db954", "#00bfa5"],
    calm: ["#11644d", "#168f63", "#0e4d5e", "#1db954"],
    sad: ["#1f3a4d", "#265466", "#163832", "#2e6f5e"],
    cheerful: ["#1ed760", "#45e884", "#1db954", "#26c6a0"],
  };

  const CHARACTER_OPTIONS = [
    { id: "mix", label: "Любимое + новое" },
    { id: "familiar", label: "Любимое" },
    { id: "discovery", label: "Незнакомое" },
  ];

  const MOOD_OPTIONS = [
    { id: "balanced", label: "Любое" },
    { id: "energetic", label: "Бодрое" },
    { id: "calm", label: "Спокойное" },
    { id: "sad", label: "Грустное" },
    { id: "cheerful", label: "Весёлое" },
  ];

  const LANGUAGE_OPTIONS = [
    { id: "all", label: "Любой" },
    { id: "ru", label: "Русский" },
    { id: "intl", label: "Иностранный" },
  ];

  function makeWordRe(body) {
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${body})(?=$|[^\\p{L}\\p{N}])`, "iu");
  }

  const MOOD_KEYWORDS = {
    energetic: makeWordRe("remix|club|dance|phonk|hyper|bass|edm|hard|trap|drill|rock|metal|fast|mix|энерг\\p{L}*|драйв\\p{L}*|кач\\p{L}*|клуб\\p{L}*|рок"),
    calm: makeWordRe("acoustic|lofi|lo-fi|chill|ambient|piano|sleep|soft|unplugged|instrumental|night|чи[л]{1,2}\\p{L}*|спокой\\p{L}*|релакс\\p{L}*|ноч\\p{L}*|сон"),
    sad: makeWordRe("sad|slowed|reverb|alone|cry|tears|broken|pain|dark|blue|груст\\p{L}*|печал\\p{L}*|тоск\\p{L}*|боль\\p{L}*|один\\p{L}*|ноч\\p{L}*|дожд\\p{L}*"),
    cheerful: makeWordRe("happy|sun|summer|party|fun|good|smile|love|shine|лет[оауе]\\p{L}*|летн\\p{L}*|солнц\\p{L}*|танц\\p{L}*|весел\\p{L}*|радост\\p{L}*|позитив\\p{L}*"),
  };

  const MOOD_PLAYLIST_KEYWORDS = {
    energetic: makeWordRe("gym|workout|phonk|dance|club|party|hard|rock|drill|trap|энерг\\p{L}*|драйв\\p{L}*|кач\\p{L}*|тренир\\p{L}*|клуб\\p{L}*|рэп\\p{L}*|рок"),
    calm: makeWordRe("chill|lofi|lo-fi|ambient|calm|sleep|acoustic|study|piano|chillout|чи[л]{1,2}\\p{L}*|спокой\\p{L}*|ноч\\p{L}*|релакс\\p{L}*|сон"),
    sad: makeWordRe("sad|melancholy|cry|dark|broken|alone|heartbreak|груст\\p{L}*|печал\\p{L}*|тоск\\p{L}*|боль\\p{L}*|дожд\\p{L}*|ноч\\p{L}*"),
    cheerful: makeWordRe("happy|summer|sunny|good vibes|pop|feel good|party|весел\\p{L}*|лет[оауе]\\p{L}*|летн\\p{L}*|позитив\\p{L}*|радост\\p{L}*"),
  };

  const PERSONAL_MIX_RE = makeWordRe("микс дня|микс\\s+\\p{L}+|daily mix|discover weekly|daylist|release radar|открытия недели|радар новинок|повтор\\p{L}*");

  let waveState = {
    character: "mix",
    language: "all",
    mood: "balanced",
    disliked_uris: [],
    disliked_artists: {},
    liked_artists: {},
    recent_uris: [],
    channel_stats: {},
    last_decay_day: null,
  };

  let settingsOpen = false;
  let isCollapsed = (() => {
    try {
      return localStorage.getItem(COLLAPSE_STORAGE_KEY) === "1";
    } catch (_) {
      return false;
    }
  })();
  let wavePosition = (() => {
    try {
      const saved = localStorage.getItem(POSITION_STORAGE_KEY);
      return VALID_WAVE_POSITIONS.has(saved) ? saved : "after-left";
    } catch (_) {
      return "after-left";
    }
  })();
  let waveSessionActive = false;
  let waveBusy = false;
  let seedTrack = null;
  let lastActionTrack = null;
  let sessionUris = new Set();
  let queuedWaveUris = [];
  let candidatePool = [];
  let poolBuiltAt = 0;
  let poolSeedKey = "";
  let animFrameId = 0;
  let canvasResizeObserver = null;
  let lastCanvasFrameTs = 0;
  let lastRenderedSettingsKey = "";
  let mountObserverTarget = null;
  let canvasBlobs = [];
  let mountObserver = null;
  let mountDebounceTimer = 0;
  let trackedWaveItem = null;
  let startingWaveTimestamp = 0;
  let waveHistory = [];
  let waveHistoryIndex = -1;
  let navigatingWaveHistory = false;
  let handlingWaveBack = false;
  let lastWaveBackTriggerAt = 0;
  let waveContextUri = "";
  let lastSeekZeroAt = 0;
  let returnedViaBack = false;
  let consecutiveSkips = 0;
  let sessionRecentLikedSeed = null;
  let recentWindow = [];
  const sessionArtistBoost = new Map();
  const sessionClusterBoost = new Map();
  const sessionChannelDelta = new Map();
  const trackMetaByUri = new Map();
  const replacementOrigByUri = new Map();

  let waveSessionGen = 0;
  let pendingQueueTimer = 0;
  let pendingPivotTimer = 0;
  let pendingStallTimer = 0;
  let pendingWaveRestart = false;
  let pendingStartUri = "";
  let pendingBackTargetUri = "";
  let pendingBackTimeout = 0;

  window.__spotcensorWaveActive = () => waveSessionActive;
  window.__spotcensorWaveGetTrackMeta = (uri) => {
    if (!uri) return null;
    const m = trackMetaByUri.get(uri);
    return m ? { title: m.title || "", artist: m.artist || "" } : null;
  };
  window.__spotcensorWaveRegisterReplacement = (origUri, replacementUri) => {
    if (replacementUri) {
      if (origUri) {
        if (replacementOrigByUri.size >= 500) {
          replacementOrigByUri.delete(replacementOrigByUri.keys().next().value);
        }
        replacementOrigByUri.set(replacementUri, origUri);
      }
      if (waveSessionActive) {
        sessionUris.add(replacementUri);
        if (origUri && trackMetaByUri.has(origUri) && !trackMetaByUri.has(replacementUri)) {
          trackMetaByUri.set(replacementUri, { ...trackMetaByUri.get(origUri) });
        }
      }
    }
  };

  function withTimeout(promise, ms, fallback) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(fallback);
        }
      }, ms);
      Promise.resolve(promise)
        .then((val) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(val);
          }
        })
        .catch(() => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(fallback);
          }
        });
    });
  }

  function normalizeText(value) {
    if (!value) return "";
    return String(value)
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/['’`ʼ‘]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .replace(/\s+/g, " ");
  }

  function extractPrimaryArtist(artist) {
    return String(artist || "").split(",")[0].trim();
  }

  function findFirstRealQueueItem(items) {
    if (!Array.isArray(items)) return null;
    for (const raw of items) {
      const t = raw && (raw.contextTrack || raw);
      const uri = t && typeof t.uri === "string" ? t.uri : "";
      if (uri.startsWith("spotify:track:") || uri.startsWith("spotify:local:")) {
        return t;
      }
    }
    return null;
  }

  function clearWaveTimers() {
    if (pendingQueueTimer) {
      clearTimeout(pendingQueueTimer);
      pendingQueueTimer = 0;
    }
    if (pendingPivotTimer) {
      clearTimeout(pendingPivotTimer);
      pendingPivotTimer = 0;
    }
    if (pendingStallTimer) {
      clearTimeout(pendingStallTimer);
      pendingStallTimer = 0;
    }
  }

  function sleepTracked(ms) {
    return new Promise((resolve) => {
      if (pendingQueueTimer) {
        clearTimeout(pendingQueueTimer);
      }
      pendingQueueTimer = setTimeout(() => {
        pendingQueueTimer = 0;
        resolve();
      }, ms);
    });
  }

  function resetSessionBoosts() {
    consecutiveSkips = 0;
    sessionArtistBoost.clear();
    sessionClusterBoost.clear();
    recentWindow = [];
    sessionRecentLikedSeed = null;
  }

  function stripSpotcensorTag(title) {
    if (!title) return "";
    return String(title)
      .replace(/\s*(?:\(\*\)|\[SpotCensor\]|\(Clean\)|\(Explicit\))\s*$/i, "")
      .trim();
  }

  function hasCyrillic(text) {
    return /[а-яё]/i.test(text || "");
  }

  function notify(msg, isError) {
    if (typeof Spicetify !== "undefined" && typeof Spicetify.showNotification === "function") {
      Spicetify.showNotification(msg, Boolean(isError), 2400);
    }
  }

  function logWave(message, level) {
    fetch(`${API_BASE}/api/log`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SpotCensor-Client": "1",
      },
      body: JSON.stringify({ level: level || "info", message: String(message || "") }),
      cache: "no-store",
    }).catch(() => {});
  }

  async function apiGet(path) {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "GET",
      headers: { "X-SpotCensor-Client": "1" },
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-SpotCensor-Client": "1",
      },
      body: JSON.stringify(body || {}),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  function resolveCanonicalUri(rawUri, title, artist) {
    if (!rawUri) return "";
    if (rawUri.startsWith("spotify:track:")) {
      return rawUri;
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
          const track = normalizeCandidate(item, "library", "top", "user_top");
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
              const cand = normalizeCandidate(item, "library", "playlist", pl.uri);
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
        .map((item) => normalizeCandidate(item, "library", "library", "recent"))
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

    const libUris = new Set();
    for (const t of [...libraryTracks, ...topTracks, ...playlistTracks]) {
      libUris.add(t.uri);
    }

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

  async function addTracksToSpotifyQueue(tracks) {
    if (!tracks || tracks.length === 0) return;
    const queueItems = tracks.map((t) => ({ uri: t.uri }));
    try {
      if (typeof Spicetify.addToQueue === "function") {
        await Spicetify.addToQueue(queueItems);
        return;
      }
    } catch (_) {}

    if (typeof Spicetify.Platform?.PlayerAPI?.addToQueue === "function") {
      await Spicetify.Platform.PlayerAPI.addToQueue(queueItems);
    }
  }

  async function startWave(forceRefresh) {
    if (waveBusy) {
      pendingWaveRestart = true;
      return;
    }
    waveBusy = true;
    const gen = ++waveSessionGen;
    clearWaveTimers();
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
      try {
        await Spicetify?.Platform?.PlayerAPI?.clearQueue?.();
      } catch (_) {}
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
      notify("Ошибка запуска Моей волны", true);
    } finally {
      waveBusy = false;
      renderHeroState();
      if (pendingWaveRestart) {
        pendingWaveRestart = false;
        void startWave(true);
      }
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
    } catch (_) {
    } finally {
      waveBusy = false;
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
      waveBusy = false;
      renderHeroState();
    }
  }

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
      try {
        await Spicetify?.Platform?.PlayerAPI?.clearQueue?.();
      } catch (_) {}
      if (gen !== waveSessionGen || !waveSessionActive) return;
      const pool = await buildCandidatePool(false);
      if (gen !== waveSessionGen || !waveSessionActive) return;
      const batch = rankAndPickBatch(pool, BATCH_SIZE);
      if (batch.length > 0) {
        await addTracksToSpotifyQueue(batch);
        if (gen === waveSessionGen && waveSessionActive) {
          for (const t of batch) {
            sessionUris.add(t.uri);
          }
          queuedWaveUris = batch.map((t) => t.uri);
          consecutiveSkips = 0;
          logWave(`Wave v2 pivot: re-ranked queue (+${batch.length})`);
        }
      }
    } catch (_) {
    } finally {
      waveBusy = false;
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
      if (waveSessionActive) {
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

    if (!isHistoryJump && prev && prev.track) {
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
      try {
        await PlayerAPI?.clearQueue?.();
      } catch (_) {}
      await Spicetify.Player.playUri(prevUri);
      const requeue = items.slice(1).concat(
        queuedWaveUris
          .filter((u) => u !== prevUri && u !== currentUri)
          .slice(0, 9)
          .map((uri) => ({ uri }))
      );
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

  function initCanvasBlobs(width, height) {
    canvasBlobs = [
      { x: width * 0.25, y: height * 0.45, vx: 0.38, vy: 0.24, r: Math.max(width, height) * 0.42 },
      { x: width * 0.65, y: height * 0.35, vx: -0.32, vy: 0.29, r: Math.max(width, height) * 0.38 },
      { x: width * 0.5, y: height * 0.72, vx: 0.26, vy: -0.34, r: Math.max(width, height) * 0.36 },
      { x: width * 0.82, y: height * 0.65, vx: -0.25, vy: -0.22, r: Math.max(width, height) * 0.32 },
    ];
  }

  function stopCanvasLoop() {
    if (animFrameId) {
      cancelAnimationFrame(animFrameId);
      animFrameId = 0;
    }
    if (canvasResizeObserver) {
      canvasResizeObserver.disconnect();
      canvasResizeObserver = null;
    }
  }

  function shouldAnimateCanvas() {
    return (
      !document.hidden &&
      waveSessionActive &&
      !isCollapsed &&
      Boolean(Spicetify?.Player?.isPlaying?.())
    );
  }

  function startCanvasLoop() {
    stopCanvasLoop();
    const hero = document.getElementById(HERO_ID);
    const canvas = hero?.querySelector(".scw-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(96, Math.floor(rect.width * 0.5));
      const h = Math.max(240, Math.floor(rect.height * 0.5));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        initCanvasBlobs(w, h);
      }
    };

    resize();
    if (typeof ResizeObserver === "function") {
      canvasResizeObserver = new ResizeObserver(() => {
        resize();
        if (!animFrameId) {
          drawCanvasFrame(0);
        }
      });
      canvasResizeObserver.observe(canvas);
    }

    const drawCanvasFrame = (dtSec) => {
      const palette = MOOD_PALETTES[waveState.mood] || MOOD_PALETTES.balanced;
      const isPlaying = Boolean(waveSessionActive && Spicetify?.Player?.isPlaying?.());
      const speed = (isPlaying ? 1.85 : 0.75) * dtSec * 60;

      ctx.fillStyle = "#121212";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.globalCompositeOperation = "screen";
      canvasBlobs.forEach((blob, idx) => {
        if (speed > 0) {
          blob.x += blob.vx * speed;
          blob.y += blob.vy * speed;
          if (blob.x < 0 || blob.x > canvas.width) blob.vx *= -1;
          if (blob.y < 0 || blob.y > canvas.height) blob.vy *= -1;
        }

        const color = palette[idx % palette.length];
        const grad = ctx.createRadialGradient(
          blob.x,
          blob.y,
          blob.r * 0.06,
          blob.x,
          blob.y,
          blob.r
        );
        grad.addColorStop(0, `${color}cc`);
        grad.addColorStop(0.55, `${color}44`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(blob.x, blob.y, blob.r, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.globalCompositeOperation = "source-over";
    };

    drawCanvasFrame(0);
    if (!shouldAnimateCanvas()) {
      return;
    }

    lastCanvasFrameTs = performance.now();
    const frame = (ts) => {
      if (!document.body.contains(canvas) || !shouldAnimateCanvas()) {
        animFrameId = 0;
        return;
      }
      const elapsed = ts - lastCanvasFrameTs;
      if (elapsed >= 45) {
        lastCanvasFrameTs = ts;
        const dtSec = Math.min(0.1, elapsed / 1000);
        drawCanvasFrame(dtSec);
      }
      animFrameId = requestAnimationFrame(frame);
    };

    animFrameId = requestAnimationFrame(frame);
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      .${GRID_CLASS} {
        grid-template-areas: var(--scw-grid-areas,
          "top-banner top-banner top-banner top-banner"
          "global-nav global-nav global-nav global-nav"
          "left-sidebar wave-sidebar main-view right-sidebar"
          "now-playing-bar now-playing-bar now-playing-bar now-playing-bar") !important;
        grid-template-columns: var(--scw-grid-cols, auto auto minmax(0, 1fr) auto) !important;
      }
      [data-right-sidebar-hidden="true"] .${GRID_CLASS}.scw-pos-after-main,
      .${GRID_CLASS}.scw-pos-after-main[data-right-sidebar-hidden="true"] {
        grid-template-areas: var(--scw-grid-areas-no-right,
          "top-banner top-banner top-banner"
          "global-nav global-nav global-nav"
          "left-sidebar main-view wave-sidebar"
          "now-playing-bar now-playing-bar now-playing-bar") !important;
        grid-template-columns: var(--scw-grid-cols-no-right, auto minmax(0, 1fr) auto) !important;
      }
      [data-right-sidebar-hidden="true"] .${GRID_CLASS}.scw-pos-after-main .Root__main-view,
      .${GRID_CLASS}.scw-pos-after-main[data-right-sidebar-hidden="true"] .Root__main-view {
        grid-area: main-view !important;
      }
      #${HERO_ID} {
        grid-area: wave-sidebar;
        position: relative;
        width: clamp(216px, 21vw, 268px);
        min-height: 0;
        height: 100%;
        border-radius: 8px;
        overflow: hidden;
        box-sizing: border-box;
        background: var(--background-base, #121212);
        color: #ffffff;
        border: 1px solid rgba(255, 255, 255, 0.06);
        font-family: var(--font-family, CircularSp, "Segoe UI", sans-serif);
        transition: width 0.18s ease, opacity 0.14s ease;
        z-index: 2;
      }
      #${HERO_ID}.is-dragging {
        opacity: 0.42;
      }
      #${HERO_ID}.is-just-moved {
        animation: scwPopIn 0.22s ease;
      }
      @keyframes scwPopIn {
        0% {
          opacity: 0.68;
          transform: scale(0.985);
        }
        100% {
          opacity: 1;
          transform: scale(1);
        }
      }
      #${HERO_ID}.is-collapsed {
        width: 56px;
      }
      #${HERO_ID} .scw-canvas {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        display: block;
        pointer-events: none;
        opacity: 0.72;
        transform: scale(1.06);
      }
      #${HERO_ID} .scw-scrim {
        position: absolute;
        inset: 0;
        background: linear-gradient(180deg, rgba(18, 18, 18, 0.34) 0%, rgba(18, 18, 18, 0.86) 72%, var(--background-base, #121212) 100%);
        pointer-events: none;
      }
      #${HERO_ID} .scw-inner {
        position: relative;
        z-index: 2;
        height: 100%;
        overflow-y: auto;
        overflow-x: hidden;
        padding: 16px 14px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: 14px;
        scrollbar-width: thin;
        scrollbar-color: rgba(255, 255, 255, 0.24) transparent;
      }
      #${HERO_ID} .scw-inner::-webkit-scrollbar {
        width: 4px;
      }
      #${HERO_ID} .scw-inner::-webkit-scrollbar-thumb {
        background: rgba(255, 255, 255, 0.22);
        border-radius: 999px;
      }
      #${HERO_ID}.is-collapsed .scw-inner {
        display: none;
      }
      #${HERO_ID} .scw-collapsed-view {
        position: relative;
        z-index: 2;
        display: none;
        flex-direction: column;
        align-items: center;
        gap: 14px;
        padding: 14px 6px;
        height: 100%;
        box-sizing: border-box;
      }
      #${HERO_ID}.is-collapsed .scw-collapsed-view {
        display: flex;
      }
      #${HERO_ID} .scw-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      #${HERO_ID} .scw-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: rgba(255, 255, 255, 0.9);
        background: rgba(0, 0, 0, 0.34);
        backdrop-filter: blur(10px);
        padding: 4px 10px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        min-width: 0;
        overflow: hidden;
      }
      #${HERO_ID} .scw-badge-text {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #${HERO_ID} .scw-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #1ed760;
        flex-shrink: 0;
      }
      #${HERO_ID}.is-idle .scw-dot {
        background: #a7a7a7;
      }
      #${HERO_ID} .scw-collapse-btn {
        width: 28px;
        height: 28px;
        border-radius: 50%;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.08);
        color: #ffffff;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 14px;
        font-weight: 700;
        flex-shrink: 0;
        transition: background 0.14s ease, border-color 0.14s ease;
      }
      #${HERO_ID} .scw-collapse-btn:hover {
        background: rgba(255, 255, 255, 0.16);
        border-color: rgba(255, 255, 255, 0.28);
      }
      #${HERO_ID} .scw-center {
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: 10px;
        padding-top: 6px;
      }
      #${HERO_ID} .scw-play {
        width: 60px;
        height: 60px;
        border-radius: 50%;
        border: none;
        cursor: pointer;
        background: #1ed760;
        color: #000000;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 22px;
        font-weight: 700;
        box-shadow: 0 8px 22px rgba(0, 0, 0, 0.45);
        transition: transform 0.14s ease, background 0.14s ease, opacity 0.14s ease;
        flex-shrink: 0;
      }
      #${HERO_ID} .scw-play.is-compact {
        width: 40px;
        height: 40px;
        font-size: 15px;
      }
      #${HERO_ID} .scw-play:hover {
        background: #3be477;
        transform: scale(1.05);
      }
      #${HERO_ID} .scw-play:active {
        transform: scale(0.97);
      }
      #${HERO_ID} .scw-play[disabled] {
        opacity: 0.65;
        cursor: wait;
      }
      #${HERO_ID} .scw-vertical-label {
        writing-mode: vertical-rl;
        transform: rotate(180deg);
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.14em;
        color: rgba(255, 255, 255, 0.82);
        margin-top: auto;
        margin-bottom: auto;
        user-select: none;
      }
      #${HERO_ID} .scw-title-wrap {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 4px;
        width: 100%;
      }
      #${HERO_ID} .scw-title {
        margin: 0;
        font-size: 22px;
        font-weight: 800;
        line-height: 1.15;
        letter-spacing: -0.02em;
        color: #ffffff;
      }
      #${HERO_ID} .scw-sub {
        margin: 0;
        font-size: 12px;
        line-height: 1.35;
        color: rgba(255, 255, 255, 0.82);
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        width: 100%;
        word-break: break-word;
      }
      #${HERO_ID} .scw-actions {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        flex-wrap: wrap;
        width: 100%;
      }
      #${HERO_ID} .scw-btn {
        border: 1px solid rgba(255, 255, 255, 0.1);
        background: rgba(255, 255, 255, 0.08);
        backdrop-filter: blur(10px);
        color: #ffffff;
        border-radius: 999px;
        padding: 6px 11px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        transition: background 0.14s ease, border-color 0.14s ease, transform 0.12s ease;
      }
      #${HERO_ID} .scw-btn:hover {
        background: rgba(255, 255, 255, 0.16);
        border-color: rgba(255, 255, 255, 0.24);
      }
      #${HERO_ID} .scw-btn.is-active {
        background: #ffffff;
        color: #000000;
        border-color: #ffffff;
      }
      #${HERO_ID} .scw-btn.is-like-active {
        background: rgba(30, 215, 96, 0.24);
        border-color: #1ed760;
        color: #1ed760;
      }
      #${HERO_ID} .scw-settings {
        display: none;
        flex-direction: column;
        gap: 10px;
        padding-top: 12px;
        border-top: 1px solid rgba(255, 255, 255, 0.1);
      }
      #${HERO_ID}.is-settings-open .scw-settings {
        display: flex;
      }
      #${HERO_ID} .scw-group {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 6px;
      }
      #${HERO_ID} .scw-group-label {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: rgba(255, 255, 255, 0.7);
      }
      #${HERO_ID} .scw-pills {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        width: 100%;
      }
      #${HERO_ID} .scw-pill {
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.08);
        color: rgba(255, 255, 255, 0.92);
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.14s ease;
      }
      #${HERO_ID} .scw-pill:hover {
        background: rgba(255, 255, 255, 0.16);
      }
      #${HERO_ID} .scw-pill.is-selected {
        background: #ffffff;
        color: #000000;
        border-color: #ffffff;
      }
      #${HERO_ID} .scw-settings-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
        font-size: 11px;
        color: rgba(255, 255, 255, 0.68);
        padding-top: 4px;
      }
      #${HERO_ID} .scw-reset {
        background: transparent;
        border: 1px solid rgba(241, 94, 108, 0.45);
        color: #f15e6c;
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      #${HERO_ID} .scw-reset:hover {
        background: rgba(241, 94, 108, 0.18);
      }
      #${HERO_ID} .scw-top {
        cursor: grab;
      }
      #${HERO_ID} .scw-drag-handle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: rgba(255, 255, 255, 0.45);
        cursor: grab;
        flex-shrink: 0;
        padding: 3px 2px;
        border-radius: 6px;
        transition: color 0.14s ease, background 0.14s ease;
      }
      #${HERO_ID} .scw-drag-handle:hover {
        color: rgba(255, 255, 255, 0.9);
        background: rgba(255, 255, 255, 0.08);
      }
      #${HERO_ID} .scw-vertical-label {
        cursor: grab;
      }
      body.scw-is-dragging,
      body.scw-is-dragging * {
        cursor: grabbing !important;
        user-select: none !important;
      }
      #${DROP_INDICATOR_ID} {
        position: fixed;
        width: 4px;
        border-radius: 999px;
        background: #1ed760;
        box-shadow: 0 0 14px rgba(30, 215, 96, 0.85);
        pointer-events: none;
        z-index: 99999;
        transition: left 0.1s ease;
      }
      #${DROP_INDICATOR_ID} .scw-drop-label {
        position: absolute;
        top: 50%;
        transform: translateY(-50%);
        white-space: nowrap;
        padding: 6px 12px;
        border-radius: 999px;
        background: #181818;
        color: #ffffff;
        border: 1px solid #1ed760;
        font-family: var(--font-family, CircularSp, "Segoe UI", sans-serif);
        font-size: 12px;
        font-weight: 700;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.55);
      }
      #${DRAG_GHOST_ID} {
        position: fixed;
        pointer-events: none;
        z-index: 100000;
        padding: 6px 12px;
        border-radius: 999px;
        background: rgba(24, 24, 24, 0.94);
        color: #ffffff;
        border: 1px solid #1ed760;
        font-family: var(--font-family, CircularSp, "Segoe UI", sans-serif);
        font-size: 12px;
        font-weight: 700;
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55);
        white-space: nowrap;
      }
    `;
    document.head.appendChild(style);
  }

  function buildPills(groupKey, options, selectedValue) {
    return options
      .map((opt) => {
        const cls = opt.id === selectedValue ? "scw-pill is-selected" : "scw-pill";
        return `<button type="button" class="${cls}" data-wave-group="${groupKey}" data-wave-val="${opt.id}">${opt.label}</button>`;
      })
      .join("");
  }

  function findOptionLabel(options, id) {
    return options.find((o) => o.id === id)?.label || id;
  }

  function createHeroElement() {
    const dragGripSvg = `<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true"><circle cx="2.5" cy="2.5" r="1.3"/><circle cx="7.5" cy="2.5" r="1.3"/><circle cx="2.5" cy="7" r="1.3"/><circle cx="7.5" cy="7" r="1.3"/><circle cx="2.5" cy="11.5" r="1.3"/><circle cx="7.5" cy="11.5" r="1.3"/></svg>`;
    const el = document.createElement("aside");
    el.id = HERO_ID;
    el.innerHTML = `
      <canvas class="scw-canvas"></canvas>
      <div class="scw-scrim"></div>
      <div class="scw-collapsed-view">
        <span class="scw-drag-handle" data-wave-drag-handle="1" title="Перетащите панель между блоками">${dragGripSvg}</span>
        <button type="button" class="scw-collapse-btn" data-wave-action="toggle-collapse" title="Развернуть">⟩</button>
        <button type="button" class="scw-play is-compact" data-wave-action="play" aria-label="Моя волна">▶</button>
        <span class="scw-vertical-label" data-wave-drag-handle="1" title="Перетащите панель между блоками">МОЯ ВОЛНА</span>
      </div>
      <div class="scw-inner">
        <div class="scw-top">
          <span class="scw-drag-handle" data-wave-drag-handle="1" title="Перетащите панель между блоками">${dragGripSvg}</span>
          <span class="scw-badge"><span class="scw-dot"></span><span class="scw-badge-text">Моя волна</span></span>
          <button type="button" class="scw-collapse-btn" data-wave-action="toggle-collapse" title="Свернуть">⟨</button>
        </div>
        <div class="scw-center">
          <button type="button" class="scw-play" data-wave-action="play" aria-label="Моя волна">▶</button>
          <div class="scw-title-wrap">
            <h2 class="scw-title">Моя волна</h2>
            <p class="scw-sub"></p>
          </div>
          <div class="scw-actions scw-playback-actions">
            <button type="button" class="scw-btn" data-wave-action="like">Нравится</button>
            <button type="button" class="scw-btn" data-wave-action="dislike">Не нравится</button>
            <button type="button" class="scw-btn" data-wave-action="next">Дальше</button>
          </div>
          <div class="scw-actions scw-secondary-actions">
            <button type="button" class="scw-btn" data-wave-action="seed">По текущему треку</button>
            <button type="button" class="scw-btn" data-wave-action="toggle-settings">Настроить</button>
          </div>
        </div>
        <div class="scw-settings">
          <div class="scw-group">
            <span class="scw-group-label">Характер</span>
            <div class="scw-pills" data-wave-pills="character"></div>
          </div>
          <div class="scw-group">
            <span class="scw-group-label">Настроение</span>
            <div class="scw-pills" data-wave-pills="mood"></div>
          </div>
          <div class="scw-group">
            <span class="scw-group-label">Язык</span>
            <div class="scw-pills" data-wave-pills="language"></div>
          </div>
          <div class="scw-group">
            <span class="scw-group-label">Позиция</span>
            <div class="scw-pills" data-wave-pills="position"></div>
          </div>
          <div class="scw-settings-foot">
            <span class="scw-disliked-count"></span>
            <button type="button" class="scw-reset" data-wave-action="reset">Сбросить вкус</button>
          </div>
        </div>
      </div>
    `;

    el.addEventListener("click", (event) => {
      const btn = event.target.closest("button");
      if (!btn) return;
      const action = btn.getAttribute("data-wave-action");
      const group = btn.getAttribute("data-wave-group");
      const val = btn.getAttribute("data-wave-val");

      if (action === "play") {
        handleMainButtonClick();
      } else if (action === "toggle-collapse") {
        isCollapsed = !isCollapsed;
        try {
          localStorage.setItem(COLLAPSE_STORAGE_KEY, isCollapsed ? "1" : "0");
        } catch (_) {}
        renderHeroState();
        startCanvasLoop();
      } else if (action === "toggle-settings") {
        settingsOpen = !settingsOpen;
        renderHeroState();
      } else if (action === "seed") {
        handleSeedCurrentTrack();
      } else if (action === "like") {
        handleLike();
      } else if (action === "dislike") {
        handleDislike();
      } else if (action === "next") {
        handleNextTrack();
      } else if (action === "reset") {
        handleResetHistory();
      } else if (group === "position" && val) {
        setWavePosition(val);
      } else if (group && val) {
        handleSettingChange(group, val);
      }
    });

    attachWaveDragHandlers(el);
    return el;
  }

  function renderHeroState() {
    const hero = document.getElementById(HERO_ID);
    if (!hero) return;

    const current = getCurrentPlayerTrack();
    const isPlaying = Boolean(waveSessionActive && Spicetify?.Player?.isPlaying?.());

    hero.classList.toggle("is-idle", !waveSessionActive);
    hero.classList.toggle("is-settings-open", settingsOpen);
    hero.classList.toggle("is-collapsed", isCollapsed);

    const isRightSide = wavePosition === "after-main" || wavePosition === "far-right";
    const innerCollapseBtn = hero.querySelector('.scw-inner [data-wave-action="toggle-collapse"]');
    if (innerCollapseBtn) {
      innerCollapseBtn.textContent = isRightSide ? "⟩" : "⟨";
    }
    const collapsedExpandBtn = hero.querySelector('.scw-collapsed-view [data-wave-action="toggle-collapse"]');
    if (collapsedExpandBtn) {
      collapsedExpandBtn.textContent = isRightSide ? "⟨" : "⟩";
    }

    hero.querySelectorAll('[data-wave-action="play"]').forEach((playBtn) => {
      playBtn.disabled = waveBusy;
      playBtn.textContent = waveBusy ? "…" : isPlaying ? "❚❚" : "▶";
    });

    const badgeText = hero.querySelector(".scw-badge-text");
    if (badgeText) {
      const charLabel = findOptionLabel(CHARACTER_OPTIONS, waveState.character);
      const moodLabel = findOptionLabel(MOOD_OPTIONS, waveState.mood);
      const langLabel = findOptionLabel(LANGUAGE_OPTIONS, waveState.language);
      badgeText.textContent = seedTrack
        ? `По треку · ${seedTrack.title}`
        : `${charLabel} · ${moodLabel} · ${langLabel}`;
    }

    const sub = hero.querySelector(".scw-sub");
    if (sub) {
      if (waveSessionActive && current) {
        sub.textContent = `${current.artist} — ${current.title}`;
      } else if (seedTrack) {
        sub.textContent = `Ориентир: ${seedTrack.artist} — ${seedTrack.title}`;
      } else {
        sub.textContent = "Бесконечный поток под ваш вкус";
      }
    }

    const seedBtn = hero.querySelector('[data-wave-action="seed"]');
    if (seedBtn) {
      seedBtn.classList.toggle("is-active", Boolean(seedTrack));
      seedBtn.textContent = seedTrack
        ? `По треку: ${seedTrack.title.slice(0, 14)}`
        : "По текущему треку";
    }

    const settingsBtn = hero.querySelector('[data-wave-action="toggle-settings"]');
    if (settingsBtn) {
      settingsBtn.classList.toggle("is-active", settingsOpen);
    }

    const likeBtn = hero.querySelector('[data-wave-action="like"]');
    if (likeBtn) {
      const likedNow =
        Boolean(current && lastActionTrack?.uri === current.canonicalUri && lastActionTrack?.state === "like");
      likeBtn.classList.toggle("is-like-active", likedNow);
    }

    const playbackActions = hero.querySelector(".scw-playback-actions");
    if (playbackActions) {
      playbackActions.style.display = current ? "flex" : "none";
    }

    const charBox = hero.querySelector('[data-wave-pills="character"]');
    const moodBox = hero.querySelector('[data-wave-pills="mood"]');
    const langBox = hero.querySelector('[data-wave-pills="language"]');
    const posBox = hero.querySelector('[data-wave-pills="position"]');
    const settingsKey = `${waveState.character}|${waveState.mood}|${waveState.language}|${wavePosition}`;
    if (
      settingsKey !== lastRenderedSettingsKey ||
      (charBox && charBox.childElementCount === 0)
    ) {
      lastRenderedSettingsKey = settingsKey;
      if (charBox) charBox.innerHTML = buildPills("character", CHARACTER_OPTIONS, waveState.character);
      if (moodBox) moodBox.innerHTML = buildPills("mood", MOOD_OPTIONS, waveState.mood);
      if (langBox) langBox.innerHTML = buildPills("language", LANGUAGE_OPTIONS, waveState.language);
      if (posBox) posBox.innerHTML = buildPills("position", WAVE_POSITIONS, wavePosition);
    }

    const dislikedEl = hero.querySelector(".scw-disliked-count");
    if (dislikedEl) {
      const count = Array.isArray(waveState.disliked_uris) ? waveState.disliked_uris.length : 0;
      dislikedEl.textContent = `Исключено: ${count}`;
    }
  }

  function findSidebarGridAnchor() {
    const topContainer = document.querySelector(".Root__top-container");
    if (topContainer) {
      return { container: topContainer, before: topContainer.querySelector(".Root__main-view") };
    }
    const mainView = document.querySelector(".Root__main-view");
    if (mainView?.parentElement?.classList?.contains("Root__top-container")) {
      return { container: mainView.parentElement, before: mainView };
    }
    return null;
  }

  function measureBaseGridRows(container) {
    if (!container) return DEFAULT_BASE_GRID_ROWS;
    if (Array.isArray(container._scwBaseRows) && container._scwBaseRows.length > 0) {
      return container._scwBaseRows;
    }

    const hadClass = container.classList.contains(GRID_CLASS);
    if (hadClass) container.classList.remove(GRID_CLASS);
    let rows = [];
    try {
      const cs = getComputedStyle(container);
      const rawAreas = cs.gridTemplateAreas || "";
      let m;
      const rowRe = /"([^"]+)"/g;
      while ((m = rowRe.exec(rawAreas)) !== null) {
        const tokens = m[1].trim().split(/\s+/).filter(Boolean);
        if (tokens.length > 0) rows.push(tokens);
      }
    } catch (_) {
    } finally {
      if (hadClass) container.classList.add(GRID_CLASS);
    }

    const rawMainRow = rows.find((r) => r.includes("main-view"));
    if (!rawMainRow) {
      rows = DEFAULT_BASE_GRID_ROWS.map((r) => [...r]);
    } else {
      const waveIdx = rawMainRow.indexOf("wave-sidebar");
      if (waveIdx >= 0) {
        rows = rows.map((r) => r.filter((_, idx) => idx !== waveIdx));
      }
    }

    container._scwBaseRows = rows;
    return rows;
  }

  function computeWaveGridProps(baseRows, pos) {
    const rows = (Array.isArray(baseRows) && baseRows.length > 0 ? baseRows : DEFAULT_BASE_GRID_ROWS).map(
      (r) => [...r]
    );
    const mainRow = rows.find((r) => r.includes("main-view")) || DEFAULT_BASE_GRID_ROWS[2];
    const mainIdx = mainRow.indexOf("main-view");
    const leftIdx = mainRow.indexOf("left-sidebar");

    let insertIdx;
    if (pos === "far-left") {
      insertIdx = 0;
    } else if (pos === "after-main") {
      insertIdx = mainIdx + 1;
    } else if (pos === "far-right") {
      insertIdx = mainRow.length;
    } else {
      insertIdx = leftIdx >= 0 ? leftIdx + 1 : mainIdx;
    }

    let updatedMainRow = mainRow;
    const areaRows = rows.map((r) => {
      const copy = [...r];
      if (copy.includes("main-view")) {
        copy.splice(insertIdx, 0, "wave-sidebar");
        updatedMainRow = copy;
      } else if (insertIdx < copy.length) {
        copy.splice(insertIdx, 0, copy[insertIdx]);
      } else if (copy.length > 0) {
        copy.push(copy[copy.length - 1]);
      }
      return `"${copy.join(" ")}"`;
    });

    const cols = updatedMainRow
      .map((area) => (area === "main-view" ? "minmax(0, 1fr)" : "auto"))
      .join(" ");

    const noRightMain = mainRow.filter((area) => area !== "right-sidebar");
    const noRightMainIdx = Math.max(0, noRightMain.indexOf("main-view"));
    noRightMain.splice(noRightMainIdx + 1, 0, "wave-sidebar");
    const noRightAreaRows = rows.map((r) => {
      if (r.includes("main-view")) {
        return `"${noRightMain.join(" ")}"`;
      }
      const copy = [...r];
      while (copy.length < noRightMain.length && copy.length > 0) {
        copy.push(copy[copy.length - 1]);
      }
      if (copy.length > noRightMain.length) {
        copy.length = noRightMain.length;
      }
      return `"${copy.join(" ")}"`;
    });
    const colsNoRight = noRightMain
      .map((area) => (area === "main-view" ? "minmax(0, 1fr)" : "auto"))
      .join(" ");

    return {
      areas: areaRows.join(" "),
      cols,
      areasNoRight: noRightAreaRows.join(" "),
      colsNoRight,
    };
  }

  function applyWaveGridLayout(container) {
    if (!container) return;
    const baseRows = measureBaseGridRows(container);
    const props = computeWaveGridProps(baseRows, wavePosition);
    container.style.setProperty("--scw-grid-areas", props.areas);
    container.style.setProperty("--scw-grid-cols", props.cols);
    container.style.setProperty("--scw-grid-areas-no-right", props.areasNoRight);
    container.style.setProperty("--scw-grid-cols-no-right", props.colsNoRight);
    for (const p of WAVE_POSITIONS) {
      container.classList.toggle(`scw-pos-${p.id}`, p.id === wavePosition);
    }
  }

  function setWavePosition(nextPos) {
    if (!VALID_WAVE_POSITIONS.has(nextPos)) return;
    wavePosition = nextPos;
    try {
      localStorage.setItem(POSITION_STORAGE_KEY, nextPos);
    } catch (_) {}
    const anchor = findSidebarGridAnchor();
    if (anchor?.container) {
      applyWaveGridLayout(anchor.container);
    }
    const hero = document.getElementById(HERO_ID);
    if (hero) {
      hero.classList.remove("is-just-moved");
      void hero.offsetWidth;
      hero.classList.add("is-just-moved");
      setTimeout(() => hero.classList.remove("is-just-moved"), 240);
    }
    renderHeroState();
    if (!isCollapsed) {
      startCanvasLoop();
    }
  }

  function computeDropSlots(container, hero) {
    const containerRect = container.getBoundingClientRect();
    const leftEl = container.querySelector(".Root__nav-bar");
    const mainEl = container.querySelector(".Root__main-view");
    const rightEl = container.querySelector(".Root__right-sidebar");

    const leftRect = leftEl ? leftEl.getBoundingClientRect() : null;
    const mainRect = mainEl ? mainEl.getBoundingClientRect() : null;
    const rightRect = rightEl ? rightEl.getBoundingClientRect() : null;
    const refRect = mainRect || hero.getBoundingClientRect();

    const rightHidden = Boolean(container.closest('[data-right-sidebar-hidden="true"]'));
    const rightVisible = Boolean(rightEl && rightRect && rightRect.width > 16 && !rightHidden);

    const rowTop = refRect.top;
    const rowHeight = Math.max(120, refRect.height);

    const farLeftX = leftRect && leftRect.width > 0 ? leftRect.left : containerRect.left + 8;
    const afterLeftX =
      leftRect && leftRect.width > 0 && mainRect
        ? (leftRect.right + mainRect.left) / 2
        : leftRect && leftRect.width > 0
          ? leftRect.right
          : mainRect
            ? mainRect.left
            : containerRect.left + 8;

    const slots = [
      {
        id: "far-left",
        x: farLeftX,
        top: rowTop,
        height: rowHeight,
        hint: "Слева от медиатеки",
      },
      {
        id: "after-left",
        x: afterLeftX,
        top: rowTop,
        height: rowHeight,
        hint: "Между медиатекой и главной",
      },
    ];

    if (rightVisible) {
      slots.push({
        id: "after-main",
        x: mainRect ? (mainRect.right + rightRect.left) / 2 : rightRect.left,
        top: rowTop,
        height: rowHeight,
        hint: "Между главной и правой панелью",
      });
      slots.push({
        id: "far-right",
        x: rightRect.right,
        top: rowTop,
        height: rowHeight,
        hint: "Справа от всех блоков",
      });
    } else {
      slots.push({
        id: "after-main",
        x: mainRect ? mainRect.right : containerRect.right - 8,
        top: rowTop,
        height: rowHeight,
        hint: "Справа от главной",
      });
    }

    return slots;
  }

  function attachWaveDragHandlers(hero) {
    if (!hero || hero.dataset.scwDragBound === "1") return;
    hero.dataset.scwDragBound = "1";

    hero.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (event.target.closest("button")) return;
      if (!event.target.closest('[data-wave-drag-handle="1"], .scw-top, .scw-collapsed-view')) {
        return;
      }

      const startX = event.clientX;
      const startY = event.clientY;
      let dragging = false;
      let slots = [];
      let activeSlot = null;
      let indicatorEl = null;
      let labelEl = null;
      let ghostEl = null;

      const updateIndicator = (clientX, clientY) => {
        if (ghostEl) {
          const gw = ghostEl.offsetWidth || 120;
          const gh = ghostEl.offsetHeight || 32;
          const gx = Math.max(8, Math.min(window.innerWidth - gw - 8, clientX + 14));
          const gy = Math.max(8, Math.min(window.innerHeight - gh - 8, clientY - 16));
          ghostEl.style.left = `${Math.round(gx)}px`;
          ghostEl.style.top = `${Math.round(gy)}px`;
        }
        if (!slots.length || !indicatorEl || !labelEl) return;

        let best = slots[0];
        let bestDist = Math.abs(clientX - best.x);
        for (let i = 1; i < slots.length; i++) {
          const d = Math.abs(clientX - slots[i].x);
          if (d < bestDist) {
            best = slots[i];
            bestDist = d;
          }
        }
        activeSlot = best;

        const barX = Math.max(4, Math.min(window.innerWidth - 8, best.x - 2));
        indicatorEl.style.left = `${Math.round(barX)}px`;
        indicatorEl.style.top = `${Math.round(best.top)}px`;
        indicatorEl.style.height = `${Math.round(best.height)}px`;

        labelEl.textContent = best.hint;
        const lw = labelEl.offsetWidth || 180;
        let relLeft = 10;
        if (barX + 10 + lw > window.innerWidth - 8) {
          relLeft = Math.max(-barX + 8, -(lw + 10));
        }
        labelEl.style.left = `${Math.round(relLeft)}px`;
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        window.removeEventListener("blur", onCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        document.body.classList.remove("scw-is-dragging");
        hero.classList.remove("is-dragging");
        if (indicatorEl) {
          indicatorEl.remove();
          indicatorEl = null;
          labelEl = null;
        }
        if (ghostEl) {
          ghostEl.remove();
          ghostEl = null;
        }
      };

      const onMove = (e) => {
        if (!dragging) {
          if (Math.hypot(e.clientX - startX, e.clientY - startY) <= 6) {
            return;
          }
          const anchor = findSidebarGridAnchor();
          if (!anchor?.container) {
            cleanup();
            return;
          }
          slots = computeDropSlots(anchor.container, hero);
          if (!slots.length) {
            cleanup();
            return;
          }
          dragging = true;
          document.body.classList.add("scw-is-dragging");
          hero.classList.add("is-dragging");

          indicatorEl = document.createElement("div");
          indicatorEl.id = DROP_INDICATOR_ID;
          labelEl = document.createElement("div");
          labelEl.className = "scw-drop-label";
          indicatorEl.appendChild(labelEl);
          document.body.appendChild(indicatorEl);

          ghostEl = document.createElement("div");
          ghostEl.id = DRAG_GHOST_ID;
          ghostEl.textContent = "⋮⋮ Моя волна";
          document.body.appendChild(ghostEl);
        }
        updateIndicator(e.clientX, e.clientY);
      };

      const onUp = () => {
        const chosen = dragging ? activeSlot : null;
        cleanup();
        if (chosen && chosen.id !== wavePosition) {
          setWavePosition(chosen.id);
        }
      };

      const onCancel = () => {
        cleanup();
      };

      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          cleanup();
        }
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
      window.addEventListener("blur", onCancel);
      window.addEventListener("keydown", onKeyDown, true);
    });
  }

  function syncWaveSidebarMount() {
    const anchor = findSidebarGridAnchor();
    if (!anchor?.container) return;

    injectStyles();
    applyWaveGridLayout(anchor.container);
    anchor.container.classList.add(GRID_CLASS);

    if (mountObserver && mountObserverTarget !== anchor.container) {
      mountObserver.disconnect();
      mountObserverTarget = anchor.container;
      mountObserver.observe(anchor.container, { childList: true, subtree: false });
    }

    const existing = document.getElementById(HERO_ID);
    if (existing && existing.parentElement === anchor.container) {
      if (!animFrameId) startCanvasLoop();
      renderHeroState();
      return;
    }

    if (existing) {
      existing.remove();
    }

    const hero = createHeroElement();
    if (anchor.before && anchor.before.parentElement === anchor.container) {
      anchor.container.insertBefore(hero, anchor.before);
    } else {
      anchor.container.appendChild(hero);
    }

    renderHeroState();
    startCanvasLoop();
  }

  function scheduleMountCheck() {
    if (mountDebounceTimer) return;
    mountDebounceTimer = setTimeout(() => {
      mountDebounceTimer = 0;
      syncWaveSidebarMount();
    }, 150);
  }

  function startObserver() {
    if (mountObserver) return;
    mountObserver = new MutationObserver(() => {
      if (!document.getElementById(HERO_ID)) {
        scheduleMountCheck();
      }
    });
    const topContainer = document.querySelector(".Root__top-container");
    if (topContainer) {
      mountObserverTarget = topContainer;
      mountObserver.observe(topContainer, { childList: true, subtree: false });
    } else {
      mountObserverTarget = document.body;
      mountObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  async function init() {
    while (
      typeof Spicetify === "undefined" ||
      !Spicetify.Player ||
      !Spicetify.Platform?.History ||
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

  init();
})();
