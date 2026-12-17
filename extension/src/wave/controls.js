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
