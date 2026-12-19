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

  function getGridLayoutKey(container) {
    const rightHidden = Boolean(container && container.closest('[data-right-sidebar-hidden="true"]'));
    const width = typeof window !== "undefined" ? window.innerWidth || 0 : 0;
    return `${rightHidden}|${width}`;
  }

  function measureBaseGridRows(container) {
    if (!container) return DEFAULT_BASE_GRID_ROWS;
    const layoutKey = getGridLayoutKey(container);
    if (
      Array.isArray(container._scwBaseRows) &&
      container._scwBaseRows.length > 0 &&
      container._scwLayoutKey === layoutKey
    ) {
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
    container._scwLayoutKey = layoutKey;
    return rows;
  }

  function computeWaveGridProps(baseRows, pos) {
    const rows = (Array.isArray(baseRows) && baseRows.length > 0 ? baseRows : DEFAULT_BASE_GRID_ROWS).map(
      (r) => [...r]
    );
    const mainRow = rows.find((r) => r.includes("main-view")) || DEFAULT_BASE_GRID_ROWS[2];
    const mainIdx = mainRow.indexOf("main-view");
    const mainLastIdx = mainRow.lastIndexOf("main-view");
    const leftIdx = mainRow.indexOf("left-sidebar");

    let insertIdx;
    if (pos === "far-left") {
      insertIdx = 0;
    } else if (pos === "after-main") {
      insertIdx = mainLastIdx + 1;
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
    const noRightMainIdx = Math.max(0, noRightMain.lastIndexOf("main-view"));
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

  let layoutAttrObserver = null;
  let layoutAttrTarget = null;
  let layoutResizeBound = false;

  function ensureLayoutWatchers(container) {
    const attrHost =
      (container && container.closest("[data-right-sidebar-hidden]")) || container;
    if (attrHost && layoutAttrTarget !== attrHost && typeof MutationObserver === "function") {
      if (layoutAttrObserver) layoutAttrObserver.disconnect();
      layoutAttrTarget = attrHost;
      layoutAttrObserver = new MutationObserver(() => {
        const anchor = findSidebarGridAnchor();
        if (anchor?.container) {
          anchor.container._scwLayoutKey = "";
          applyWaveGridLayout(anchor.container);
        }
      });
      layoutAttrObserver.observe(attrHost, {
        attributes: true,
        attributeFilter: ["data-right-sidebar-hidden"],
        subtree: false,
      });
    }
    if (!layoutResizeBound && typeof window !== "undefined") {
      layoutResizeBound = true;
      let resizeTimer = 0;
      window.addEventListener("resize", () => {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          resizeTimer = 0;
          const anchor = findSidebarGridAnchor();
          if (anchor?.container) {
            applyWaveGridLayout(anchor.container);
          }
        }, 120);
      });
    }
  }

  function syncWaveSidebarMount() {
    const anchor = findSidebarGridAnchor();
    if (!anchor?.container) return;

    injectStyles();
    applyWaveGridLayout(anchor.container);
    ensureLayoutWatchers(anchor.container);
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
