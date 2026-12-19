const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the actual bundle with an isolated player. Replace only the bootstrap call.
function run(body, wave = false, provisioned = false) {
  const name = wave ? 'spotcensor-wave.js' : 'spotcensor.js';
  let src = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  if (provisioned) src = src.replace('__SPOTCENSOR_INSTALL_KEY__', 'a'.repeat(64));
  const end = /\s+(?:void )?init\(\);\s*\}\)\(\);\s*$/;
  assert.match(src, end);
  const player = { data:{item:{uri:'spotify:track:A',name:'A',artists:[{name:'X'}]}}, isPlaying:()=>true };
  const ctx = {assert, URL, Response, console, performance: { now: () => Date.now() }, setTimeout, clearTimeout, queueMicrotask,
    window:{}, document:{}, Spicetify:{Player:player,Platform:{},Queue:{nextTracks:[]},showNotification(){}}};
  vm.runInNewContext(src.replace(end, '\n globalThis.done = (' + body.toString() + ')();\n})();'), ctx);
  return ctx.done;
}
test('do not serve current lyrics for other track or free search',()=>run(async()=>{
  daemonOnline=true;
  Spicetify.CosmosAsync={get:async()=> 'B'};
  window.fetch=async()=>Response.json([{trackName:'B'}]);
  apiPost=async()=>({found:true,spotifyColorLyrics:'A'});
  extLog=()=>{};
  installLyricsHooks();
  assert.equal(await Spicetify.CosmosAsync.get('color-lyrics/v2/track/B'),'B');
  assert.equal(await Spicetify.CosmosAsync.get('color-lyrics/v2/track/A'),'A');
  assert.equal((await (await window.fetch('https://lrclib.net/api/search?q=B')).json())[0].trackName,'B');
}));
test('separate recordings and retry missing lyrics',()=>run(async()=>{
  daemonOnline=true;
  let found=false;
  apiPost=async(_,m)=>({found,plainLyrics:m.album});
  const m={artists:['X'],title:'C',album:'studio',durationMs:120000};
  assert.equal((await fetchSpotCensorLyrics(m)).found,false);
  found=true;
  assert.equal((await fetchSpotCensorLyrics(m)).found,true);
  assert.equal((await fetchSpotCensorLyrics({...m,album:'live',durationMs:210000})).plainLyrics,'live');
}));
test('late like response cannot modify the next track',()=>run(async()=>{
  const widget={}, btn={dataset:{},parentElement:widget};
  document.getElementById=()=>btn;
  document.querySelector=()=>widget;
  let finish;
  resolveOriginalUri=u=>u.replace(':local:',':track:');
  Spicetify.Platform.LibraryAPI={contains:u=>u.endsWith('A')?new Promise(r=>{finish=r}):false};
  setLikeButtonVisual=(button,value)=>button.dataset.liked=value;
  const item=Spicetify.Player.data.item;
  item.uri='spotify:local:A';
  const a=syncLocalLikeButton();
  item.uri='spotify:local:B';
  await syncLocalLikeButton();
  finish(true); await a;
  assert.equal(btn.dataset.liked,false);
  assert.equal(btn.disabled,false);
}));
test('retry failed and partially accepted prefetch',()=>run(async()=>{
  daemonOnline=true;
  const a={title:'a',artists:['X']}, b={...a,title:'b'};
  let attempts=0;
  apiPost=async(_,payload)=>{
    if (++attempts===1) throw Error('offline');
    if (attempts===3) assert.equal(payload.tracks.length,1);
    return {acceptedIndices:[0]};
  };
  for(let i=0;i<4;i++) await sendPrefetchBatch([a,b]);
  assert.equal(attempts,3);
}));
test('exact local artist, album and closest duration',()=>run(async()=>{
  const make=(name,album,ms)=>({uri:'spotify:local:'+name+ms,name:'Song (*)',artists:[{name}],album:{name:album},duration:{milliseconds:ms}});
  const tracks=[make('Ann','X',120000),make('Anna','Y',120000),make('Anna','X',130000),make('Anna','X',121000)];
  Spicetify.Platform.LocalFilesAPI={getTracks:async()=>tracks};
  assert.equal(await findLocalTrack('Song (*)','Anna','X',120000),tracks[3]);
  assert.equal(await findLocalTrack('Song (*)','An','X',120000),null);
}));
test('switch during insertion cancels skip and fallback',()=>run(async()=>{
  Spicetify.Queue.nextTracks=[{uri:'spotify:track:B'}];
  let calls=0;
  Spicetify.Platform.PlayerAPI={insertIntoQueue:async()=>{Spicetify.Player.data.item.uri='spotify:track:C';},
    skipToNext:async()=>calls++,play:async()=>calls++};
  Spicetify.Player.playUri=async()=>calls++;
  assert.equal(await swapToLocalTrack('spotify:local:T',()=>true),false);
  assert.equal(calls,0);
}));
test('disabled and ignored tracks never enter recovery providers',()=>run(async()=>{
  const t={uri:'spotify:track:A',artist:'X',title:'A',durationMs:1000};
  let providers=0;
  tryRecoverViaSpotCensorDb=async()=>{providers++;return true};
  apiPost=async()=>({allowed:false});
  enabled=false;
  assert.equal(scheduleUnavailableRecovery(t),'show');
  enabled=true;
  await runUnavailableRecovery(t,unavailableRecoveryOpId,'');
  assert.equal(providers,0);
}));
test('playlist-only songs are not saved tracks',()=>run(async()=>{
  const empty=async()=>[];
  fetchStratifiedLibraryTracks=fetchUserTopTracks=fetchRelatedArtistTracks=fetchRecentTracks=empty;
  fetchMoodAndPersonalMixTracks=async()=>[{uri:'P',inLibrary:false}];
  pickDiverseSeeds=()=>[];
  logWave=()=>{};
  assert.equal((await buildCandidatePool(true))[0].inLibrary,false);
},true));
test('refill releases UI and runs pending restart once',()=>run(async()=>{
  waveSessionActive=true;
  let resume, disabled, restarts=0;
  renderHeroState=()=>{disabled=waveBusy};
  buildCandidatePool=()=>new Promise(r=>{resume=r});
  apiPost=async()=>({mood:'sad'});
  const refill=refillWaveQueueIfNeeded();
  await handleSettingChange('mood','sad');
  assert.equal(pendingWaveRestart,true);
  startWave=async()=>{restarts++};
  resume([]); await refill;
  assert.equal(pendingWaveRestart,false);
  assert.equal(disabled,false);
  assert.equal(restarts,1);
},true));
test('explicit dislike precludes completion and skip',()=>run(async()=>{
  const track={canonicalUri:'spotify:track:T',rawUri:'spotify:track:T',artist:'X',title:'T',durationMs:180000};
  const actions=[];
  sendFeedback=async a=>actions.push(a);
  notify=renderHeroState=()=>{};
  Spicetify.Player.next=()=>{};
  for(const ms of [3000,20000,130000]){
    getCurrentPlayerTrack=()=>track;
    trackedWaveItem={track,accumulatedPlayMs:ms};
    await handleDislike();
    getCurrentPlayerTrack=()=>null; onSongChange();
  }
  assert.equal(actions.join(','),'dislike,dislike,dislike');
},true));
test('queue replacement keeps manual entries even on failure',()=>run(async()=>{
  waveSessionActive=true;
  const q=Spicetify.Queue.nextTracks;
  q.push({uri:'A',uid:'manual'},{uri:'B',uid:'old'});
  waveQueueIds.add('old');
  const removed=[];
  Spicetify.Platform.PlayerAPI={removeFromQueue:async items=>removed.push(...items.map(t=>t.uid))};
  await assert.rejects(addTracksToSpotifyQueue([{uri:'C'}],true));
  assert.equal(removed.length,0);
  Spicetify.addToQueue=async()=>q.push({uri:'C',uid:'new'});
  await addTracksToSpotifyQueue([{uri:'C'}],true);
  assert.equal(removed.join(','),'old');
},true));

test('ready transition retries only the current pending recording once',()=>run(async()=>{
  let calls=0;
  onSongChange=async()=>{calls++};
  pendingMatch='spotify:track:A';
  apiGet=async()=>({enabled:true,ready:true,syncing:false,generation:1});
  await fetchStatus();
  await fetchStatus();
  assert.equal(calls,1);
  pendingMatch='spotify:track:B';
  apiGet=async()=>({enabled:true,ready:true,syncing:false,generation:2});
  await fetchStatus();
  assert.equal(calls,1);
}));
test('stale insertion removes only its own new queue item',()=>run(async()=>{
  const q=Spicetify.Queue.nextTracks;
  q.push({uri:'spotify:local:T',uid:'existing'});
  const removed=[];
  Spicetify.removeFromQueue=async items=>removed.push(...items.map(t=>t.uid));
  Spicetify.Platform.PlayerAPI={insertIntoQueue:async()=>{
    q.unshift({uri:'spotify:local:T',uid:'new'});
    Spicetify.Player.data.item.uri='spotify:track:C';
  }};
  await swapToLocalTrack('spotify:local:T',()=>true);
  assert.equal(removed.join(','),'new');
}));

for (const wave of [false, true]) {
  test("IPC session renews after daemon restart " + (wave ? "(Wave)" : "(core)"), () => run(async () => {
    let opens = 0;
    globalThis.fetch = async (url, options) => {
      assert.equal(options.redirect, "error");
      if (url.endsWith("/api/session")) {
        assert.equal(options.headers["X-SpotCensor-Key"], "a".repeat(64));
        opens++;
        return Response.json({session: (opens === 1 ? "b" : "c").repeat(64)});
      }
      assert.equal(options.headers["X-SpotCensor-Key"], undefined);
      if (options.headers["X-SpotCensor-Session"] === "b".repeat(64)) {
        return new Response(null, {status:401});
      }
      assert.equal(options.headers["X-SpotCensor-Session"], "c".repeat(64));
      return Response.json({enabled:true});
    };
    assert.equal((await apiGet("/api/status")).enabled, true);
    assert.equal(opens, 2);
    assert.equal((await apiGet("/api/status")).enabled, true);
    assert.equal(opens, 2);
  }, wave, true));
}

test('extractTracklistRowMeta extracts track URI from href', () => run(() => {
  const row = {
    querySelector(sel) {
      if (sel.includes('internal-track-link')) {
        return { textContent: 'Song', getAttribute: (n) => (n === 'href' ? '/track/4uLU6hMCjMI75M1A2tKUQC' : null) };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('/artist/')) return [{ textContent: 'Artist' }];
      return [];
    },
  };
  const meta = extractTracklistRowMeta(row);
  assert.equal(meta.uri, 'spotify:track:4uLU6hMCjMI75M1A2tKUQC');
}));

test('computeWaveGridProps places wave-sidebar after last main-view column', () => run(() => {
  const rows = [
    ['global-nav', 'global-nav', 'global-nav', 'global-nav'],
    ['left-sidebar', 'main-view', 'main-view', 'right-sidebar'],
  ];
  const props = computeWaveGridProps(rows, 'after-main');
  assert.ok(props.areas.includes('"left-sidebar main-view main-view wave-sidebar right-sidebar"'));
  assert.ok(props.areasNoRight.includes('"left-sidebar main-view main-view wave-sidebar"'));
}, true));

test('handleLike ignores null track and handleDislike deduplicates rapid clicks', () => run(async () => {
  let calls = 0;
  sendFeedback = async () => { calls++; };
  notify = renderHeroState = () => {};
  Spicetify.Player.next = () => {};
  getCurrentPlayerTrack = () => null;
  await handleLike();
  assert.equal(calls, 0);
  const track = { canonicalUri: 'spotify:track:X', title: 'X', artist: 'A' };
  getCurrentPlayerTrack = () => track;
  trackedWaveItem = { track, accumulatedPlayMs: 1000 };
  await handleDislike();
  await handleDislike();
  assert.equal(calls, 1);
}, true));

test('handleSettingChange restarts when waveBusy is true even before session active', () => run(async () => {
  let restarted = 0;
  apiPost = async () => ({ mood: 'calm' });
  renderHeroState = () => {};
  notify = () => {};
  waveSessionActive = false;
  waveBusy = true;
  startWave = async () => { restarted++; };
  await handleSettingChange('mood', 'calm');
  assert.equal(restarted, 1);
}, true));

test('relink artist matching requires token boundaries', () => run(async () => {
  Spicetify.CosmosAsync = {
    get: async () => ({
      tracks: {
        items: [
          { uri: 'spotify:track:wrong', name: 'Track', artists: [{ name: 'Anna' }], duration_ms: 180000, is_playable: true },
          { uri: 'spotify:track:right', name: 'Track', artists: [{ name: 'Big Baby Tape' }], duration_ms: 180000, is_playable: true },
        ],
      },
    }),
  };
  const miss = await findSpotifyRelinkTrack({ uri: 'spotify:track:orig', title: 'Track', artist: 'Ann', durationMs: 180000 });
  assert.equal(miss, null);
  const hit = await findSpotifyRelinkTrack({ uri: 'spotify:track:orig', title: 'Track', artist: 'Baby Tape', durationMs: 180000 });
  assert.equal(hit && hit.uri, 'spotify:track:right');
}));

test('wave back plays verified local replacement URI and falls back if missing', () => run(async () => {
  waveSessionActive = true;
  waveHistory = ['spotify:track:1111111111111111111111', 'spotify:track:2222222222222222222222'];
  waveHistoryIndex = 1;
  window.__spotcensorWaveRegisterReplacement(
    'spotify:track:1111111111111111111111',
    'spotify:local:Artist:Album:Song:180'
  );
  let inserted = null;
  Spicetify.Queue.nextTracks = [{ uri: 'spotify:track:3333333333333333333333', uid: 'q1' }];
  Spicetify.Platform.LocalFilesAPI = {
    getTracks: async () => [{ uri: 'spotify:local:Artist:Album:Song:180', duration: { milliseconds: 180000 } }],
  };
  Spicetify.Platform.PlayerAPI = {
    insertIntoQueue: async (items) => { inserted = items; },
    skipToNext: async () => {},
  };
  getCurrentPlayerTrack = () => ({ canonicalUri: 'spotify:track:2222222222222222222222', rawUri: 'spotify:track:2222222222222222222222' });
  Spicetify.Player.getProgress = () => 1000;

  await goToPreviousWaveTrack();
  assert.equal(inserted[0].uri, 'spotify:local:Artist:Album:Song:180');
  assert.equal(inserted[1].uri, 'spotify:track:2222222222222222222222');

  // Clear pending lock and simulate evicted local file.
  if (pendingBackTimeout) clearTimeout(pendingBackTimeout);
  pendingBackTimeout = 0;
  pendingBackTargetUri = '';
  pendingBackPlayUri = '';
  handlingWaveBack = false;
  waveHistoryIndex = 1;
  Spicetify.Platform.LocalFilesAPI = { getTracks: async () => [] };
  inserted = null;

  await goToPreviousWaveTrack();
  assert.equal(inserted[0].uri, 'spotify:track:1111111111111111111111');
}, true));

test('wave tracking redirects native back onto censored stub unless temp bypassed', () => run(() => {
  waveSessionActive = true;
  waveHistory = ['spotify:track:1111111111111111111111', 'spotify:track:2222222222222222222222'];
  waveHistoryIndex = 1;
  window.__spotcensorWaveRegisterReplacement(
    'spotify:track:2222222222222222222222',
    'spotify:local:Artist:Album:Song2:180'
  );
  trackedWaveItem = {
    track: {
      rawUri: 'spotify:local:Artist:Album:Song2:180',
      canonicalUri: 'spotify:track:2222222222222222222222',
      title: 'Song2',
      artist: 'Artist',
      durationMs: 180000,
    },
    accumulatedPlayMs: 10000,
    playingSince: 0,
  };
  let backOpts = null;
  goToPreviousWaveTrack = (opts) => { backOpts = opts; };
  renderHeroState = () => {};
  getCurrentPlayerTrack = () => ({
    rawUri: 'spotify:track:2222222222222222222222',
    canonicalUri: 'spotify:track:2222222222222222222222',
    title: 'Song2',
    artist: 'Artist',
    durationMs: 180000,
  });

  // Temp bypass revert must NOT trigger back navigation.
  window.__spotcensorIsTempBypassed = (u) => u === 'spotify:track:2222222222222222222222';
  onSongChange();
  assert.equal(backOpts, null);

  // Without temp bypass, native back onto censored stub redirects to previous Wave track.
  trackedWaveItem.track.rawUri = 'spotify:local:Artist:Album:Song2:180';
  window.__spotcensorIsTempBypassed = () => false;
  onSongChange();
  assert.equal(backOpts?.forcePrevious, true);
  assert.equal(backOpts?.fromUri, 'spotify:track:2222222222222222222222');
}, true));

test('wave tracking redirects native back to context root when historyIndex >= 2', () => run(() => {
  waveSessionActive = true;
  waveContextUri = 'spotify:track:0000000000000000000000';
  waveHistory = [
    'spotify:track:0000000000000000000000',
    'spotify:track:1111111111111111111111',
    'spotify:track:2222222222222222222222',
  ];
  waveHistoryIndex = 2;
  queuedWaveUris = ['spotify:track:3333333333333333333333'];
  trackedWaveItem = {
    track: {
      rawUri: 'spotify:track:2222222222222222222222',
      canonicalUri: 'spotify:track:2222222222222222222222',
      title: 'Song2',
      artist: 'Artist',
      durationMs: 180000,
    },
    accumulatedPlayMs: 10000,
    playingSince: 0,
  };
  let backOpts = null;
  goToPreviousWaveTrack = (opts) => { backOpts = opts; };
  renderHeroState = () => {};
  Spicetify.Player.data = {
    context: { uri: waveContextUri },
    item: { uri: waveContextUri },
  };
  getCurrentPlayerTrack = () => ({
    rawUri: waveContextUri,
    canonicalUri: waveContextUri,
    title: 'FirstSong',
    artist: 'Artist',
    durationMs: 180000,
  });
  sendFeedback = async () => {};

  onSongChange();
  assert.equal(backOpts?.forcePrevious, true);
  assert.equal(backOpts?.fromUri, 'spotify:track:2222222222222222222222');
  assert.equal(waveHistory.length, 3);
}, true));

test('non-wave onSongChange skips back past censored stub without DOM click', () => run(async () => {
  daemonOnline = true;
  enabled = true;
  scheduleCoverArtSync = () => {};
  syncLocalLikeButton = async () => {};
  lastSeenUri = 'spotify:local:Artist:Album:Song:180';
  lastSwappedOrigUri = 'spotify:track:orig111111111111111111';
  lastSwappedLocalUri = 'spotify:local:Artist:Album:Song:180';
  lastBackIntentAt = 0;
  currentQueueSnapshot = [{ uri: 'spotify:track:next111111111111111111' }];
  Spicetify.Player.data.item = {
    uri: 'spotify:track:orig111111111111111111',
    name: 'Song',
    artists: [{ name: 'Artist' }],
    duration: { milliseconds: 180000 },
  };
  let skippedBack = 0;
  Spicetify.Platform.PlayerAPI = { skipToPrevious: async () => { skippedBack++; } };
  await onSongChange();
  assert.equal(skippedBack, 1);

  // If the censored track was scheduled as next in queue, do NOT skip back.
  lastSeenUri = 'spotify:local:Artist:Album:Song:180';
  lastSwappedOrigUri = 'spotify:track:orig111111111111111111';
  lastSwappedLocalUri = 'spotify:local:Artist:Album:Song:180';
  currentQueueSnapshot = [{ uri: 'spotify:track:orig111111111111111111' }];
  apiPost = async () => ({ matched: false });
  skippedBack = 0;
  await onSongChange();
  assert.equal(skippedBack, 0);
}));

test('core onSongChange does not debounce returning to a track within 3s and registers swap with Wave', () => run(async () => {
  daemonOnline = true;
  enabled = true;
  dbReady = true;
  dbSyncing = false;
  scheduleCoverArtSync = () => {};
  syncLocalLikeButton = async () => {};
  lastSeenUri = 'spotify:track:other22222222222222222';
  lastHandledUri = 'spotify:track:orig111111111111111111';
  lastHandledAt = Date.now();
  Spicetify.Player.data.item = {
    uri: 'spotify:track:orig111111111111111111',
    name: 'Song',
    artists: [{ name: 'Artist' }],
    album: { name: 'Album' },
    duration: { milliseconds: 180000 },
  };
  let registered = null;
  window.__spotcensorWaveRegisterReplacement = (orig, rep) => { registered = [orig, rep]; };
  apiPost = async (url) => {
    if (url === '/api/match') {
      return {
        matched: true,
        alreadyCached: true,
        ymId: '1',
        localTitle: 'Song',
        localArtist: 'Artist',
        localAlbum: 'Album',
      };
    }
    return {};
  };
  waitForLocalTrack = async () => ({ uri: 'spotify:local:Artist:Album:Song:180' });
  swapToLocalTrack = async () => true;
  ensureLocalFilesReady = async () => {};
  extLog = () => {};
  notify = () => {};

  await onSongChange();
  assert.deepEqual(registered, ['spotify:track:orig111111111111111111', 'spotify:local:Artist:Album:Song:180']);
}));
