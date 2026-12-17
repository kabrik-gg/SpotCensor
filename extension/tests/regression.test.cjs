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
  const ctx = {assert, URL, Response, console, setTimeout, clearTimeout, queueMicrotask,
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
