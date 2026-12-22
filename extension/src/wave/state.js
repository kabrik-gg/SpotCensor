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
  const origToReplacementByUri = new Map();

  let waveSessionGen = 0;
  const waveQueueIds = new Set();
  let pendingPivotTimer = 0;
  let pendingStallTimer = 0;
  let pendingWaveRestart = false;
  let pendingStartUri = "";
  let pendingBackTargetUri = "";
  let pendingBackPlayUri = "";
  let pendingBackTimeout = 0;

  window.__spotcensorWaveActive = () => waveSessionActive;
  window.__spotcensorWaveNavigatingBack = (uri) => {
    if (!handlingWaveBack && !pendingBackTargetUri) return false;
    if (uri && (uri === pendingBackTargetUri || uri === pendingBackPlayUri)) return false;
    return true;
  };
  window.__spotcensorWaveHandleStubBack = (origUri) => {
    if (!waveSessionActive || handlingWaveBack || waveHistoryIndex <= 0) return false;
    if (!origUri || !origUri.startsWith("spotify:track:")) return false;
    void goToPreviousWaveTrack({ forcePrevious: true, fromUri: origUri });
    return true;
  };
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
        if (origUri.startsWith("spotify:track:")) {
          if (origToReplacementByUri.size >= 500) {
            origToReplacementByUri.delete(origToReplacementByUri.keys().next().value);
          }
          origToReplacementByUri.set(origUri, replacementUri);
        }
      }
      if (waveSessionActive) {
        sessionUris.add(replacementUri);
        if (origUri && trackMetaByUri.has(origUri) && !trackMetaByUri.has(replacementUri)) {
          trackMetaByUri.set(replacementUri, { ...trackMetaByUri.get(origUri) });
        }
      }
    }
  };

  window.__spotcensorWaveUnregisterReplacement = (origUri, localUri, autoSkippedUri) => {
    if (localUri && replacementOrigByUri.get(localUri) === origUri) {
      replacementOrigByUri.delete(localUri);
    }
    if (origUri && (!localUri || origToReplacementByUri.get(origUri) === localUri)) {
      origToReplacementByUri.delete(origUri);
    }
    if (
      waveSessionActive &&
      origUri &&
      autoSkippedUri &&
      waveHistoryIndex >= 1 &&
      waveHistory[waveHistoryIndex] === autoSkippedUri &&
      waveHistory[waveHistoryIndex - 1] === origUri
    ) {
      waveHistory.pop();
      waveHistoryIndex -= 1;
      if (queuedWaveUris[0] !== autoSkippedUri) {
        queuedWaveUris = [autoSkippedUri, ...queuedWaveUris.filter((u) => u !== autoSkippedUri)];
      }
    }
  };

  async function resolvePlayableWaveUri(canonicalUri) {
    if (!canonicalUri) return "";
    const rep = origToReplacementByUri.get(canonicalUri);
    if (!rep) return canonicalUri;
    if (rep.startsWith("spotify:track:")) return rep;
    if (rep.startsWith("spotify:local:")) {
      const LocalFilesAPI = Spicetify?.Platform?.LocalFilesAPI;
      if (LocalFilesAPI && typeof LocalFilesAPI.getTracks === "function") {
        const tracks = await withTimeout(LocalFilesAPI.getTracks(), 250, null);
        if (Array.isArray(tracks)) {
          const found = tracks.some(
            (t) =>
              t &&
              t.uri === rep &&
              !String(t.uri).endsWith(":-1") &&
              (t.duration?.milliseconds === undefined || Number(t.duration.milliseconds) > 0)
          );
          if (found) return rep;
          origToReplacementByUri.delete(canonicalUri);
          return canonicalUri;
        }
      }
      return canonicalUri;
    }
    return canonicalUri;
  }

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
    if (pendingPivotTimer) {
      clearTimeout(pendingPivotTimer);
      pendingPivotTimer = 0;
    }
    if (pendingStallTimer) {
      clearTimeout(pendingStallTimer);
      pendingStallTimer = 0;
    }
  }

  // Every waiter settles even when a session ends. Callers verify the generation.
  function sleepTracked(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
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

  function logWave() { /* Playback diagnostics stay out of persistent logs. */ }

  async function apiGet(path) {
    const res = await localFetch(path, {
      method: "GET",
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await localFetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body || {}),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
