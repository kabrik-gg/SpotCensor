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
