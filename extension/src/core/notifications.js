    function processSnackItemForUnavailableTrack(snack) {
        if (!snack || processedSnackObjects.has(snack) || typeof snack.message !== "string") {
            return { suppress: false, snack };
        }
        processedSnackObjects.add(snack);
        if (!isUnavailableTrackMessage(snack.message)) {
            return { suppress: false, snack };
        }

        const candidate = resolveUnavailableTrackCandidate();
        if (!candidate) {
            void showUnavailableWindowsToast(snack.message, null);
            return { suppress: true, snack };
        }

        const skipRecent =
            lastSkippedErrorReason && Date.now() - lastSkippedErrorReason.at <= UNAVAILABLE_SIGNAL_TTL_MS;
        if (!skipRecent) {
            const decision = scheduleUnavailableRecovery(candidate, snack.message);
            if (decision === "pending" || decision === "suppressed") {
                return { suppress: true, snack };
            }
        }

        if (candidate.artist || candidate.title) {
            void showUnavailableWindowsToast(snack.message, candidate);
        } else if (candidate.uri && candidate.uri.startsWith("spotify:track:")) {
            void fetchTrackLabelByUri(candidate.uri).then((resolved) => {
                void showUnavailableWindowsToast(snack.message, resolved || candidate);
            });
        } else {
            void showUnavailableWindowsToast(snack.message, candidate);
        }
        return { suppress: true, snack };
    }

    function patchSnackbarInstance(inst) {
        if (!inst || typeof inst.handleDisplaySnack !== "function") {
            return false;
        }
        if (inst.handleDisplaySnack.__scUnavailableWrapped) {
            realSnackbarInstance = inst;
            snackbarPatchInstalled = true;
            return true;
        }
        const origHandleDisplaySnack = inst.handleDisplaySnack;
        const wrappedHandleDisplaySnack = function (nextState) {
            const transformList = (list) => {
                const out = [];
                for (const snack of list) {
                    try {
                        const res = processSnackItemForUnavailableTrack(snack);
                        if (!res.suppress) out.push(res.snack);
                    } catch (_) {
                        out.push(snack);
                    }
                }
                return out;
            };
            try {
                if (nextState && Array.isArray(nextState.queue)) {
                    nextState.queue = transformList(nextState.queue);
                }
                if (nextState && Array.isArray(nextState.snacks)) {
                    nextState.snacks = transformList(nextState.snacks);
                }
            } catch (_) {}
            return origHandleDisplaySnack.apply(this, arguments);
        };
        wrappedHandleDisplaySnack.__scUnavailableWrapped = true;
        inst.handleDisplaySnack = wrappedHandleDisplaySnack;
        realSnackbarInstance = inst;
        snackbarPatchInstalled = true;
        if (snackbarProtoPatched) disconnectSnackbarDomObserver();
        extLog("info", "Patched live SnackbarProvider instance");
        return true;
    }

    function findAndPatchRealSnackbarViaFiber(ProviderClass) {
        if (!ProviderClass) return false;
        const roots = [
            document.getElementById("main"),
            document.querySelector(".Root__top-container"),
            document.body && document.body.firstElementChild,
        ].filter(Boolean);

        let rootFiber = null;
        for (const el of roots) {
            const keys = Object.keys(el);
            const containerKey = keys.find((k) => k.startsWith("__reactContainer$"));
            if (containerKey && el[containerKey]) {
                const val = el[containerKey];
                rootFiber = val.current || (val._internalRoot && val._internalRoot.current) || val;
                if (rootFiber) break;
            }
            const fiberKey = keys.find((k) => k.startsWith("__reactFiber$"));
            if (fiberKey && el[fiberKey]) {
                let f = el[fiberKey];
                while (f.return) f = f.return;
                rootFiber = f;
                break;
            }
        }
        if (!rootFiber) return false;

        let patched = false;
        const stack = [rootFiber];
        let visited = 0;
        while (stack.length > 0 && visited < 6000) {
            const fiber = stack.pop();
            if (!fiber) continue;
            visited += 1;
            if (fiber.type === ProviderClass && fiber.stateNode) {
                if (patchSnackbarInstance(fiber.stateNode)) {
                    patched = true;
                }
            }
            if (fiber.sibling) stack.push(fiber.sibling);
            if (fiber.child) stack.push(fiber.child);
        }
        return patched;
    }

    function installSnackbarPatch() {
        const Snackbar = Spicetify.Snackbar;
        const ProviderClass = Snackbar && Snackbar.SnackbarProvider;

        if (ProviderClass && ProviderClass.prototype && typeof ProviderClass.prototype.render === "function") {
            if (!ProviderClass.prototype.render.__scUnavailableWrapped) {
                const origRender = ProviderClass.prototype.render;
                const wrappedRender = function () {
                    patchSnackbarInstance(this);
                    const prevState = this.state;
                    const snacks = prevState && Array.isArray(prevState.snacks) ? prevState.snacks : null;
                    if (!snacks || snacks.length === 0) {
                        return origRender.apply(this, arguments);
                    }
                    const suppressedIds = [];
                    const keptSnacks = [];
                    for (const snack of snacks) {
                        try {
                            const res = processSnackItemForUnavailableTrack(snack);
                            if (res.suppress) {
                                if (snack && snack.id !== undefined && snack.id !== null) {
                                    suppressedIds.push(snack.id);
                                }
                            } else {
                                keptSnacks.push(res.snack);
                            }
                        } catch (_) {
                            keptSnacks.push(snack);
                        }
                    }
                    if (suppressedIds.length > 0) {
                        const inst = this;
                        const idSet = new Set(suppressedIds);
                        queueMicrotask(() => {
                            try {
                                if (typeof inst.setState === "function") {
                                    inst.setState((s) => {
                                        if (!s || !Array.isArray(s.snacks)) return null;
                                        const next = s.snacks.filter((x) => !x || !idSet.has(x.id));
                                        return next.length === s.snacks.length ? null : { snacks: next };
                                    });
                                }
                            } catch (_) {}
                        });
                        this.state = Object.assign({}, prevState, { snacks: keptSnacks });
                        try {
                            return origRender.apply(this, arguments);
                        } finally {
                            this.state = prevState;
                        }
                    }
                    return origRender.apply(this, arguments);
                };
                wrappedRender.__scUnavailableWrapped = true;
                ProviderClass.prototype.render = wrappedRender;
            }
            snackbarProtoPatched = true;
            findAndPatchRealSnackbarViaFiber(ProviderClass);
        }

        if (Snackbar && typeof Snackbar.handleDisplaySnack === "function") {
            patchSnackbarInstance(Snackbar);
        }

        if (!snackbarProtoPatched && snackbarPatchRetries < 30) {
            snackbarPatchRetries += 1;
            setTimeout(installSnackbarPatch, 400);
        }
    }

    function handleDomSnackbarElement(el) {
        if (!el || el.nodeType !== 1 || el.dataset.scEnriched === "1") return;
        const textNodes = findUnavailableSnackbarTextNodes(el);
        if (textNodes.length === 0) return;

        el.dataset.scEnriched = "1";
        const rawMsg = textNodes[0] && textNodes[0].nodeValue ? textNodes[0].nodeValue : "";
        const candidate = resolveUnavailableTrackCandidate();

        el.style.display = "none";
        markHandledUnavailableMessage(rawMsg);
        if (candidate && (candidate.artist || candidate.title)) {
            void showUnavailableWindowsToast(rawMsg, candidate);
        } else if (candidate && candidate.uri && candidate.uri.startsWith("spotify:track:")) {
            void fetchTrackLabelByUri(candidate.uri).then((resolved) => {
                void showUnavailableWindowsToast(rawMsg, resolved || candidate);
            });
        } else {
            void showUnavailableWindowsToast(rawMsg, candidate);
        }
    }

    let snackbarDomObserver = null;

    function disconnectSnackbarDomObserver() {
        if (snackbarDomObserver) {
            snackbarDomObserver.disconnect();
            snackbarDomObserver = null;
        }
    }

    function installSnackbarDomObserver() {
        if (snackbarPatchInstalled && snackbarProtoPatched) return;
        if (snackbarDomObserver) return;
        if (!document.body || typeof MutationObserver !== "function") return;
        const selector = '.notistack-Snackbar, [role="alert"], #notistack-snackbar';
        const looksLikeSnackbarRoot = (el) => {
            const cls = typeof el.className === "string" ? el.className : "";
            const id = el.id || "";
            const role = el.getAttribute ? el.getAttribute("role") : "";
            return (
                cls.includes("notistack") ||
                cls.includes("Snackbar") ||
                id.includes("snackbar") ||
                role === "alert" ||
                (typeof el.querySelector === "function" && Boolean(el.querySelector('[role="alert"]')))
            );
        };
        const observer = new MutationObserver((mutations) => {
            if (snackbarPatchInstalled && snackbarProtoPatched) {
                disconnectSnackbarDomObserver();
                return;
            }
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (!node || node.nodeType !== 1 || !looksLikeSnackbarRoot(node)) continue;
                    if (typeof node.matches === "function" && node.matches(selector)) {
                        handleDomSnackbarElement(node);
                    }
                    if (typeof node.querySelectorAll === "function") {
                        const found = node.querySelectorAll(selector);
                        for (const el of found) {
                            handleDomSnackbarElement(el);
                        }
                    }
                }
            }
        });
        snackbarDomObserver = observer;
        observer.observe(document.body, { childList: true, subtree: true });
    }

    function installUnavailableTrackToastHook() {
        if (unavailableHookInstalled) return;
        unavailableHookInstalled = true;

        const PlayerAPI = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
        const events = PlayerAPI && typeof PlayerAPI.getEvents === "function" ? PlayerAPI.getEvents() : null;

        if (events && typeof events.addListener === "function") {
            events.addListener("update", (ev) => {
                const state = ev && ev.data ? ev.data : ev;
                if (!state) return;
                const currentInfo = extractBasicTrackInfo(state.item);
                const nextList = ingestTrackInfoList(state.nextItems);
                const prevList = ingestTrackInfoList(state.previousItems);
                lastPlayerState = { item: currentInfo };
                if (prevList.length > 0) {
                    prevItemsSnapshot = prevList;
                }
                if (nextList.length > 0 || (Array.isArray(state.nextItems) && state.nextItems.length === 0)) {
                    updateQueueSnapshots(nextList);
                }
            });

            events.addListener("queue_update", (ev) => {
                const data = ev && ev.data ? ev.data : ev;
                if (!data) return;
                extractBasicTrackInfo(data.current);
                const queued = ingestTrackInfoList(data.queued);
                const nextUp = ingestTrackInfoList(data.nextUp);
                const merged = queued.concat(nextUp);
                if (merged.length > 0 || (Array.isArray(data.queued) && Array.isArray(data.nextUp))) {
                    updateQueueSnapshots(merged);
                }
            });

            events.addListener("error", (ev) => {
                const err = ev && ev.data ? ev.data : ev;
                if (!err || typeof err !== "object") return;
                const code = String(err.code || "").toLowerCase();
                if (
                    code !== "one_track_unplayable" &&
                    code !== "one_track_unplayable_auto_stopped" &&
                    code !== "all_tracks_unplayable_auto_stopped"
                ) {
                    return;
                }
                const reasons = Array.isArray(err.reasons)
                    ? err.reasons.map((r) => String(r).toLowerCase())
                    : [];
                const skipReasons = [
                    "banned_by_user_track",
                    "banned_by_user_artist",
                    "not_available_offline",
                    "not_available_in_non_premium",
                    "user_capping_reached",
                    "explicit_content_filtered",
                ];
                if (reasons.some((r) => skipReasons.includes(r))) {
                    lastSkippedErrorReason = { reason: reasons.join(","), at: Date.now() };
                    return;
                }
                const candidate = resolveUnavailableTrackCandidate();
                if (candidate) {
                    scheduleUnavailableRecovery(candidate);
                }
            });
        }

        const contextPlayer = PlayerAPI && PlayerAPI._contextPlayer;
        if (contextPlayer && typeof contextPlayer.getError === "function") {
            try {
                contextPlayer.getError({}, (rawErr) => {
                    if (!rawErr || typeof rawErr !== "object") return;
                    const errData = rawErr.data && typeof rawErr.data === "object" ? rawErr.data : {};
                    const dataKeys = Object.keys(errData);
                    const uriRegex = /spotify:(?:track|local):[^\s,"']+/;
                    let uri = "";
                    for (const key of dataKeys) {
                        const match = String(errData[key] || "").match(uriRegex);
                        if (match) {
                            uri = match[0];
                            break;
                        }
                    }
                    if (!uri && rawErr.message) {
                        const match = String(rawErr.message).match(uriRegex);
                        if (match) uri = match[0];
                    }
                    const artist = String(errData.artist_name || errData.artist || "").trim();
                    const title = stripSuffix(errData.track_name || errData.title || "");
                    if (uri && (artist || title)) {
                        rememberBasicTrackMeta(uri, artist, title);
                    }
                    if (uri && uri.startsWith("spotify:local:")) {
                        lastLocalFailureAt = Date.now();
                    }
                    lastRawError = {
                        uri,
                        artist,
                        title,
                        code: rawErr.code,
                        at: Date.now(),
                    };
                    if (uri || dataKeys.length > 0) {
                        extLog(
                            "info",
                            `Playback error signal code=${String(rawErr.code)} keys=[${dataKeys.join(",")}] uri=${uri || "none"}`
                        );
                    }
                });
            } catch (_) {}
        }

        if (PlayerAPI) {
            if (typeof PlayerAPI.play === "function" && !PlayerAPI.play.__scUnavailableWrapped) {
                const origPlay = PlayerAPI.play;
                const wrappedPlay = function (context, origin, options) {
                    try {
                        if (internalPlayerCallDepth === 0) {
                            lastUserActionAt = Date.now();
                            const targetUri =
                                (options && options.skipTo && options.skipTo.uri) ||
                                (context && typeof context.uri === "string" && /^spotify:(?:track|local):/.test(context.uri)
                                    ? context.uri
                                    : "");
                            if (targetUri) {
                                lastPlayIntent = { uri: targetUri, at: Date.now() };
                            }
                        }
                    } catch (_) {}
                    return origPlay.apply(this, arguments);
                };
                wrappedPlay.__scUnavailableWrapped = true;
                PlayerAPI.play = wrappedPlay;
            }

            if (typeof PlayerAPI.skipTo === "function" && !PlayerAPI.skipTo.__scUnavailableWrapped) {
                const origSkipTo = PlayerAPI.skipTo;
                const wrappedSkipTo = function (track) {
                    try {
                        if (internalPlayerCallDepth === 0) {
                            lastUserActionAt = Date.now();
                            const targetUri = track && typeof track.uri === "string" ? track.uri : "";
                            if (targetUri) {
                                lastPlayIntent = { uri: targetUri, at: Date.now() };
                            }
                        }
                    } catch (_) {}
                    return origSkipTo.apply(this, arguments);
                };
                wrappedSkipTo.__scUnavailableWrapped = true;
                PlayerAPI.skipTo = wrappedSkipTo;
            }

            if (typeof PlayerAPI.skipToNext === "function" && !PlayerAPI.skipToNext.__scUnavailableWrapped) {
                const origSkipNext = PlayerAPI.skipToNext;
                const wrappedSkipNext = function () {
                    try {
                        if (internalPlayerCallDepth === 0) {
                            lastUserActionAt = Date.now();
                            const candidate =
                                currentQueueSnapshot[0] ||
                                (Spicetify.Queue && Array.isArray(Spicetify.Queue.nextTracks)
                                    ? extractBasicTrackInfo(Spicetify.Queue.nextTracks[0])
                                    : null);
                            lastSkipDirection = { dir: "next", candidate, at: Date.now() };
                        }
                    } catch (_) {}
                    return origSkipNext.apply(this, arguments);
                };
                wrappedSkipNext.__scUnavailableWrapped = true;
                PlayerAPI.skipToNext = wrappedSkipNext;
            }

            if (typeof PlayerAPI.skipToPrevious === "function" && !PlayerAPI.skipToPrevious.__scUnavailableWrapped) {
                const origSkipPrev = PlayerAPI.skipToPrevious;
                const wrappedSkipPrev = function () {
                    try {
                        if (internalPlayerCallDepth === 0) {
                            lastUserActionAt = Date.now();
                            const candidate =
                                prevItemsSnapshot.length > 0
                                    ? prevItemsSnapshot[prevItemsSnapshot.length - 1]
                                    : null;
                            lastSkipDirection = { dir: "prev", candidate, at: Date.now() };
                        }
                    } catch (_) {}
                    return origSkipPrev.apply(this, arguments);
                };
                wrappedSkipPrev.__scUnavailableWrapped = true;
                PlayerAPI.skipToPrevious = wrappedSkipPrev;
            }
        }

        const recordClickedRow = (e) => {
            const row =
                e.target && typeof e.target.closest === "function"
                    ? e.target.closest('[data-testid="tracklist-row"]')
                    : null;
            if (!row) return;
            const info = extractTracklistRowLabel(row);
            if (info) {
                lastUserActionAt = Date.now();
                lastClickedRowTrack = {
                    uri: info.uri || "",
                    artist: info.artist || "",
                    title: info.title || "",
                    at: Date.now(),
                };
            }
        };
        document.addEventListener("mousedown", recordClickedRow, { capture: true, passive: true });
        document.addEventListener("click", recordClickedRow, { capture: true, passive: true });

        installSnackbarPatch();
        installSnackbarDomObserver();
    }
