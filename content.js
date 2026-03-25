(() => {
    if (window.__pipSubtitleExtensionRunning) {
        // 再按一次：如果已經有開，就關掉
        if (window.__pipSubtitleExtensionCleanup) {
            window.__pipSubtitleExtensionCleanup();
        }
        return;
    }

    window.__pipSubtitleExtensionRunning = true;

    const state = {
        pipWindow: null,
        subtitleEl: null,
        sourceVideo: null,
        mirrorVideo: null,
        timelineControlsEl: null,
        timelineDragHandleEl: null,
        timelinePosition: null,
        timelineDragging: false,
        timelineDragPointerId: null,
        timelineDragOffsetX: 0,
        timelineDragOffsetY: 0,
        seekSliderEl: null,
        seekCurrentTimeEl: null,
        seekDurationEl: null,
        seekDragging: false,
        textTrackListeners: [],
        videoListeners: [],
        mutationObserver: null,
        cleanupDone: false,
        lastSubtitleText: "",
        subtitlePollTimer: null
    };
    const TIMELINE_POSITION_STORAGE_KEY = "__pipTimelinePosition_v1";

    function cleanup() {
        if (state.cleanupDone) return;
        state.cleanupDone = true;

        for (const { target, type, handler } of state.videoListeners) {
            target.removeEventListener(type, handler);
        }
        state.videoListeners = [];

        for (const { track, handler } of state.textTrackListeners) {
            track.removeEventListener("cuechange", handler);
        }
        state.textTrackListeners = [];

        if (state.mutationObserver) {
            state.mutationObserver.disconnect();
            state.mutationObserver = null;
        }

        if (state.subtitlePollTimer) {
            clearInterval(state.subtitlePollTimer);
            state.subtitlePollTimer = null;
        }

        try {
            if (state.pipWindow && !state.pipWindow.closed) {
                state.pipWindow.close();
            }
        } catch (e) { }

        state.pipWindow = null;
        state.subtitleEl = null;
        state.sourceVideo = null;
        state.mirrorVideo = null;
        state.timelineControlsEl = null;
        state.timelineDragHandleEl = null;
        state.timelinePosition = null;
        state.timelineDragging = false;
        state.timelineDragPointerId = null;
        state.timelineDragOffsetX = 0;
        state.timelineDragOffsetY = 0;
        state.seekSliderEl = null;
        state.seekCurrentTimeEl = null;
        state.seekDurationEl = null;
        state.seekDragging = false;

        window.__pipSubtitleExtensionRunning = false;
        window.__pipSubtitleExtensionCleanup = null;
    }

    window.__pipSubtitleExtensionCleanup = cleanup;

    function findBestVideo() {
        const videos = [...document.querySelectorAll("video")];

        if (videos.length === 0) return null;

        const score = (v) => {
            const rect = v.getBoundingClientRect();
            const area = Math.max(0, rect.width) * Math.max(0, rect.height);
            const playingBonus = (!v.paused && !v.ended) ? 1000000000 : 0;
            const visibleBonus = rect.width > 0 && rect.height > 0 ? 500000000 : 0;
            return playingBonus + visibleBonus + area;
        };

        return videos
            .filter(v =>
                !v.disablePictureInPicture &&
                v.readyState >= 2 &&
                v.videoWidth > 0
            )
            .sort((a, b) => score(b) - score(a))[0] || null;
    }

    function getPreferredTrack(video) {
        const tracks = [...video.textTracks];

        if (tracks.length === 0) return null;

        // 先找目前 showing 的字幕 / captions
        let track =
            tracks.find(t => (t.kind === "subtitles" || t.kind === "captions") && t.mode === "showing") ||
            tracks.find(t => t.mode === "showing") ||
            tracks.find(t => t.kind === "subtitles" || t.kind === "captions") ||
            tracks[0];

        return track || null;
    }

    function getTextTrackSubtitle(video) {
        const tracks = [...video.textTracks].filter(
            track => track.kind === "subtitles" || track.kind === "captions"
        );
        if (tracks.length === 0) return "";

        const activeTexts = [];

        for (const track of tracks) {
            // 只優先讀 showing/hidden 的 track，避免把明明關掉的字幕硬顯示
            if (track.mode !== "showing" && track.mode !== "hidden") continue;
            if (!track.activeCues || track.activeCues.length === 0) continue;

            for (const cue of track.activeCues) {
                const text = (cue.text || "").trim();
                if (text) activeTexts.push(text);
            }
        }

        return activeTexts.join("\n").trim();
    }

    function isYouTubePage() {
        return /(^|\.)youtube\.com$/.test(location.hostname) || location.hostname === "youtu.be";
    }

    function sanitizeSubtitleText(text) {
        const noisePatterns = [
            /向上拉轉移到精確時間軸/,
            /pull up for precise seeking/i,
            /precise seeking/i
        ];

        const lines = (text || "")
            .split("\n")
            .map(line => line.trim())
            .filter(Boolean)
            .filter(line => !noisePatterns.some(pattern => pattern.test(line)));

        return [...new Set(lines)].join("\n").trim();
    }

    function getYouTubeDomSubtitle() {
        const segmentNodes = [...document.querySelectorAll(".ytp-caption-window-container .ytp-caption-segment")];

        const segmentTexts = segmentNodes
            .map(n => (n.innerText || "").trim())
            .filter(Boolean);

        if (segmentTexts.length > 0) {
            return sanitizeSubtitleText(segmentTexts.join("\n"));
        }

        const windowNodes = [...document.querySelectorAll(".ytp-caption-window-container")];
        const windowTexts = windowNodes
            .map(n => (n.innerText || "").trim())
            .filter(Boolean);

        if (windowTexts.length > 0) {
            return sanitizeSubtitleText(windowTexts.join("\n"));
        }

        return "";
    }

    function getDomSubtitleFallback() {
        if (isYouTubePage()) {
            return getYouTubeDomSubtitle();
        }

        const selectors = [
            ".caption-window",
            ".captions-text",
            ".jw-text-track-display",
            ".vjs-text-track-display",
            "[data-purpose='captions-text']"
        ];

        for (const selector of selectors) {
            const nodes = [...document.querySelectorAll(selector)];
            const texts = nodes
                .map(n => (n.innerText || "").trim())
                .filter(Boolean);

            if (texts.length > 0) {
                const joined = [...new Set(texts)].join("\n").trim();
                if (joined) return joined;
            }
        }

        return "";
    }

    function setSubtitleText(text) {
        if (!state.subtitleEl) return;

        const finalText = (text || "").trim();
        if (finalText === state.lastSubtitleText) return;

        state.lastSubtitleText = finalText;
        state.subtitleEl.textContent = finalText;
        state.subtitleEl.style.opacity = finalText ? "1" : "0";
    }

    function updateSubtitle() {
        if (!state.sourceVideo) return;

        const trackText = getTextTrackSubtitle(state.sourceVideo);
        if (trackText) {
            setSubtitleText(sanitizeSubtitleText(trackText));
            return;
        }

        if (isYouTubePage()) {
            // YouTube: textTrack 沒資料時退回官方字幕 DOM，但先過濾 UI 噪音提示文字
            setSubtitleText(getYouTubeDomSubtitle());
            return;
        }

        const domText = getDomSubtitleFallback();
        setSubtitleText(sanitizeSubtitleText(domText));
    }

    function formatTime(seconds) {
        if (!Number.isFinite(seconds) || seconds < 0) return "--:--";

        const total = Math.floor(seconds);
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const secs = total % 60;

        if (hours > 0) {
            return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
        }
        return `${minutes}:${String(secs).padStart(2, "0")}`;
    }

    function canSeekVideo(video) {
        return Number.isFinite(video.duration) && video.duration > 0;
    }

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    function loadTimelinePosition() {
        try {
            const raw = localStorage.getItem(TIMELINE_POSITION_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || !Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) {
                return null;
            }
            return { x: parsed.x, y: parsed.y };
        } catch (e) {
            return null;
        }
    }

    function saveTimelinePosition(position) {
        if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
            return;
        }

        try {
            localStorage.setItem(TIMELINE_POSITION_STORAGE_KEY, JSON.stringify(position));
        } catch (e) { }
    }

    function getDefaultTimelinePosition(pipWindow, controls) {
        const margin = 10;
        const width = controls.offsetWidth || 0;
        const height = controls.offsetHeight || 0;
        const maxX = Math.max(margin, pipWindow.innerWidth - width - margin);
        const maxY = Math.max(margin, pipWindow.innerHeight - height - margin);
        const centeredX = (pipWindow.innerWidth - width) / 2;

        return {
            x: clamp(centeredX, margin, maxX),
            y: maxY
        };
    }

    function applyTimelinePosition(position, options = {}) {
        const shouldPersist = options.persist !== false;

        if (!state.pipWindow || !state.timelineControlsEl || !position) {
            return;
        }

        const margin = 10;
        const controls = state.timelineControlsEl;
        const width = controls.offsetWidth || 0;
        const height = controls.offsetHeight || 0;
        const maxX = Math.max(margin, state.pipWindow.innerWidth - width - margin);
        const maxY = Math.max(margin, state.pipWindow.innerHeight - height - margin);
        const nextX = clamp(position.x, margin, maxX);
        const nextY = clamp(position.y, margin, maxY);

        state.timelinePosition = { x: nextX, y: nextY };
        controls.style.transform = `translate(${Math.round(nextX)}px, ${Math.round(nextY)}px)`;

        if (shouldPersist) {
            saveTimelinePosition(state.timelinePosition);
        }
    }

    function updateSeekUi() {
        if (!state.sourceVideo || !state.seekSliderEl || !state.seekCurrentTimeEl || !state.seekDurationEl) {
            return;
        }

        const video = state.sourceVideo;
        const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;

        if (!canSeekVideo(video)) {
            state.seekSliderEl.disabled = true;
            state.seekSliderEl.max = "1";
            state.seekSliderEl.value = "0";
            state.seekCurrentTimeEl.textContent = formatTime(current);
            state.seekDurationEl.textContent = "LIVE";
            return;
        }

        const duration = video.duration;
        const clampedCurrent = Math.min(duration, Math.max(0, current));
        state.seekSliderEl.disabled = false;
        state.seekSliderEl.max = String(duration);

        if (!state.seekDragging) {
            state.seekSliderEl.value = String(clampedCurrent);
            state.seekCurrentTimeEl.textContent = formatTime(clampedCurrent);
        }

        state.seekDurationEl.textContent = formatTime(duration);
    }

    function bindTextTrackListeners(video) {
        const tracks = [...video.textTracks].filter(
            track => track.kind === "subtitles" || track.kind === "captions"
        );
        for (const track of tracks) {
            const handler = () => updateSubtitle();
            track.addEventListener("cuechange", handler);
            state.textTrackListeners.push({ track, handler });
        }
    }

    function bindDomSubtitleObserver() {
        if (!document.body) return;

        let scheduled = false;

        state.mutationObserver = new MutationObserver(() => {
            if (scheduled) return;
            scheduled = true;

            requestAnimationFrame(() => {
                scheduled = false;
                updateSubtitle();
            });
        });

        state.mutationObserver.observe(document.body, {
            subtree: true,
            childList: true,
            characterData: true
        });
    }

    function bindVideoStateListeners(video, pipVideo) {
        const syncPlayState = async () => {
            try {
                if (video.paused) {
                    pipVideo.pause();
                } else {
                    await pipVideo.play();
                }
            } catch (e) { }
        };

        const syncMutedState = () => {
            // PiP 視窗中的鏡像畫面保持靜音，避免雙重聲音
            pipVideo.muted = true;
        };

        const syncRate = () => {
            pipVideo.playbackRate = video.playbackRate || 1;
        };

        const updateSeekAndSubtitle = () => {
            updateSeekUi();
            updateSubtitle();
        };

        const events = [
            ["play", syncPlayState],
            ["pause", syncPlayState],
            ["ratechange", syncRate],
            ["volumechange", syncMutedState],
            ["seeked", updateSeekAndSubtitle],
            ["timeupdate", updateSeekAndSubtitle],
            ["loadedmetadata", updateSeekAndSubtitle],
            ["durationchange", updateSeekUi],
            ["emptied", updateSeekUi]
        ];

        for (const [type, handler] of events) {
            video.addEventListener(type, handler);
            state.videoListeners.push({ target: video, type, handler });
        }
    }

    function bindSeekControls(video, seekSlider) {
        const updatePreviewTime = () => {
            const preview = Number(seekSlider.value);
            if (Number.isFinite(preview) && state.seekCurrentTimeEl) {
                state.seekCurrentTimeEl.textContent = formatTime(preview);
            }
        };

        const commitSeek = () => {
            if (!canSeekVideo(video)) {
                state.seekDragging = false;
                updateSeekUi();
                return;
            }

            const target = Number(seekSlider.value);
            if (Number.isFinite(target)) {
                try {
                    video.currentTime = Math.min(video.duration, Math.max(0, target));
                } catch (e) { }
            }

            state.seekDragging = false;
            updateSeekUi();
            updateSubtitle();
        };

        const onPointerDown = () => {
            state.seekDragging = true;
            updatePreviewTime();
        };

        const onInput = () => {
            state.seekDragging = true;
            updatePreviewTime();
        };

        const onPointerUp = () => {
            commitSeek();
        };

        const onChange = () => {
            commitSeek();
        };

        seekSlider.addEventListener("pointerdown", onPointerDown);
        seekSlider.addEventListener("input", onInput);
        seekSlider.addEventListener("pointerup", onPointerUp);
        seekSlider.addEventListener("change", onChange);

        state.videoListeners.push({ target: seekSlider, type: "pointerdown", handler: onPointerDown });
        state.videoListeners.push({ target: seekSlider, type: "input", handler: onInput });
        state.videoListeners.push({ target: seekSlider, type: "pointerup", handler: onPointerUp });
        state.videoListeners.push({ target: seekSlider, type: "change", handler: onChange });
    }

    function bindTimelineDragControls(pipWindow, controls, dragHandle) {
        const pipDoc = pipWindow.document;

        const endDrag = (persistPosition) => {
            if (!state.timelineDragging) return;

            const pointerId = state.timelineDragPointerId;
            state.timelineDragging = false;
            state.timelineDragPointerId = null;
            controls.classList.remove("dragging");

            if (Number.isFinite(pointerId) && dragHandle.hasPointerCapture?.(pointerId)) {
                dragHandle.releasePointerCapture(pointerId);
            }

            if (persistPosition && state.timelinePosition) {
                saveTimelinePosition(state.timelinePosition);
            }
        };

        const onPointerDown = (event) => {
            if (event.button !== 0) return;

            const rect = controls.getBoundingClientRect();
            state.timelineDragging = true;
            state.timelineDragPointerId = event.pointerId;
            state.timelineDragOffsetX = event.clientX - rect.left;
            state.timelineDragOffsetY = event.clientY - rect.top;
            controls.classList.add("dragging");
            dragHandle.setPointerCapture?.(event.pointerId);
            event.preventDefault();
        };

        const onPointerMove = (event) => {
            if (!state.timelineDragging || event.pointerId !== state.timelineDragPointerId) {
                return;
            }

            applyTimelinePosition({
                x: event.clientX - state.timelineDragOffsetX,
                y: event.clientY - state.timelineDragOffsetY
            }, { persist: false });

            event.preventDefault();
        };

        const onPointerUp = (event) => {
            if (!state.timelineDragging || event.pointerId !== state.timelineDragPointerId) {
                return;
            }
            endDrag(true);
        };

        const onPointerCancel = (event) => {
            if (!state.timelineDragging || event.pointerId !== state.timelineDragPointerId) {
                return;
            }
            endDrag(false);
            if (state.timelinePosition) {
                applyTimelinePosition(state.timelinePosition, { persist: false });
            }
        };

        const onResize = () => {
            if (!state.timelinePosition) return;
            applyTimelinePosition(state.timelinePosition, { persist: false });
        };

        dragHandle.addEventListener("pointerdown", onPointerDown);
        pipDoc.addEventListener("pointermove", onPointerMove);
        pipDoc.addEventListener("pointerup", onPointerUp);
        pipDoc.addEventListener("pointercancel", onPointerCancel);
        pipWindow.addEventListener("resize", onResize);

        state.videoListeners.push({ target: dragHandle, type: "pointerdown", handler: onPointerDown });
        state.videoListeners.push({ target: pipDoc, type: "pointermove", handler: onPointerMove });
        state.videoListeners.push({ target: pipDoc, type: "pointerup", handler: onPointerUp });
        state.videoListeners.push({ target: pipDoc, type: "pointercancel", handler: onPointerCancel });
        state.videoListeners.push({ target: pipWindow, type: "resize", handler: onResize });
    }

    async function openDocumentPiP(video) {
        if (!window.documentPictureInPicture?.requestWindow) {
            alert("目前瀏覽器不支援無網址列 PiP 視窗（Document PiP）。");
            cleanup();
            return;
        }

        if (!video.captureStream) {
            alert("此影片不支援無網址列 PiP（缺少 captureStream）。");
            cleanup();
            return;
        }

        const aspect = video.videoWidth && video.videoHeight
            ? video.videoWidth / video.videoHeight
            : 16 / 9;

        const width = 480;
        const height = Math.round(width / aspect);

        let pipWindow;
        try {
            pipWindow = await window.documentPictureInPicture.requestWindow({
                width,
                height,
                // 優先隱藏頂部「回到原頁/來源列」區塊，避免顯示網址 bar。
                disallowReturnToOpener: true
            });
        } catch (err) {
            console.error("[PiP] Document PiP 開啟失敗：", err);
            alert("無法開啟無網址列 PiP 視窗。");
            return;
        }

        state.pipWindow = pipWindow;
        state.sourceVideo = video;

        const pipDoc = pipWindow.document;
        pipDoc.head.innerHTML = `
      <meta charset="utf-8">
      <title>PiP Subtitle Window</title>
      <style>
        html, body {
          margin: 0;
          padding: 0;
          width: 100%;
          height: 100%;
          background: #000;
          overflow: hidden;
          font-family: Arial, "Microsoft JhengHei", sans-serif;
        }

        .pip-root {
          position: relative;
          width: 100%;
          height: 100%;
          background: #000;
        }

        .pip-video {
          width: 100%;
          height: 100%;
          object-fit: contain;
          background: #000;
          display: block;
        }

        .subtitle-layer {
          position: absolute;
          left: 0;
          right: 0;
          bottom: 56px;
          padding: 0 16px;
          box-sizing: border-box;
          text-align: center;
          color: white;
          font-size: 22px;
          line-height: 1.4;
          font-weight: 700;
          text-shadow:
            0 0 2px #000,
            0 0 4px #000,
            0 0 8px #000,
            2px 2px 0 #000,
            -2px 2px 0 #000,
            2px -2px 0 #000,
            -2px -2px 0 #000;
          white-space: pre-line;
          pointer-events: none;
          opacity: 0;
          transition: opacity 0.12s ease;
        }

        .top-badge {
          position: absolute;
          top: 10px;
          right: 10px;
          background: rgba(0, 0, 0, 0.55);
          color: white;
          font-size: 12px;
          padding: 4px 8px;
          border-radius: 999px;
          z-index: 2;
          user-select: none;
        }

        .timeline-controls {
          position: absolute;
          left: 0;
          top: 0;
          z-index: 3;
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 6px 10px;
          border-radius: 10px;
          background: rgba(0, 0, 0, 0.62);
          box-sizing: border-box;
          width: min(560px, calc(100% - 20px));
          max-width: calc(100% - 20px);
          transform: translate(10px, 10px);
        }

        .timeline-controls.dragging {
          cursor: grabbing;
          background: rgba(0, 0, 0, 0.75);
        }

        .timeline-drag-handle {
          border: 0;
          background: rgba(255, 255, 255, 0.16);
          color: #fff;
          border-radius: 6px;
          font-size: 11px;
          line-height: 1;
          padding: 6px 8px;
          cursor: grab;
          user-select: none;
          touch-action: none;
          flex: 0 0 auto;
        }

        .timeline-drag-handle:active {
          cursor: grabbing;
        }

        .timeline-drag-handle:focus-visible {
          outline: 2px solid rgba(255, 255, 255, 0.9);
          outline-offset: 1px;
        }

        .timeline-time {
          color: #fff;
          font-size: 12px;
          line-height: 1;
          min-width: 40px;
          text-align: center;
          user-select: none;
          font-variant-numeric: tabular-nums;
        }

        .timeline-slider {
          flex: 1;
          margin: 0;
          accent-color: #fff;
        }

        .timeline-slider:disabled {
          opacity: 0.5;
        }
      </style>
    `;

        const root = pipDoc.createElement("div");
        root.className = "pip-root";

        const pipVideo = pipDoc.createElement("video");
        pipVideo.className = "pip-video";
        pipVideo.autoplay = true;
        pipVideo.playsInline = true;
        pipVideo.muted = true;

        const subtitleEl = pipDoc.createElement("div");
        subtitleEl.className = "subtitle-layer";

        const badge = pipDoc.createElement("div");
        badge.className = "top-badge";
        badge.textContent = "PiP + 字幕";

        const controls = pipDoc.createElement("div");
        controls.className = "timeline-controls";

        const dragHandle = pipDoc.createElement("button");
        dragHandle.className = "timeline-drag-handle";
        dragHandle.type = "button";
        dragHandle.textContent = "Move";
        dragHandle.setAttribute("aria-label", "Move timeline controls");

        const currentTimeEl = pipDoc.createElement("span");
        currentTimeEl.className = "timeline-time";
        currentTimeEl.textContent = "0:00";

        const seekSlider = pipDoc.createElement("input");
        seekSlider.className = "timeline-slider";
        seekSlider.type = "range";
        seekSlider.min = "0";
        seekSlider.max = "1";
        seekSlider.step = "0.1";
        seekSlider.value = "0";
        seekSlider.setAttribute("aria-label", "Seek timeline");

        const durationEl = pipDoc.createElement("span");
        durationEl.className = "timeline-time";
        durationEl.textContent = "--:--";

        controls.appendChild(dragHandle);
        controls.appendChild(currentTimeEl);
        controls.appendChild(seekSlider);
        controls.appendChild(durationEl);

        root.appendChild(pipVideo);
        root.appendChild(subtitleEl);
        root.appendChild(badge);
        root.appendChild(controls);
        pipDoc.body.appendChild(root);

        state.subtitleEl = subtitleEl;
        state.mirrorVideo = pipVideo;
        state.timelineControlsEl = controls;
        state.timelineDragHandleEl = dragHandle;
        state.seekSliderEl = seekSlider;
        state.seekCurrentTimeEl = currentTimeEl;
        state.seekDurationEl = durationEl;

        try {
            const stream = video.captureStream();
            pipVideo.srcObject = stream;
            pipVideo.playbackRate = video.playbackRate || 1;
            await pipVideo.play().catch(() => { });
        } catch (err) {
            console.error("[PiP] captureStream 失敗：", err);
            pipWindow.close();
            alert("無法建立無網址列 PiP 畫面串流。");
            cleanup();
            return;
        }

        bindTextTrackListeners(video);
        bindDomSubtitleObserver();
        bindVideoStateListeners(video, pipVideo);
        bindSeekControls(video, seekSlider);
        bindTimelineDragControls(pipWindow, controls, dragHandle);

        const storedTimelinePosition = loadTimelinePosition();
        applyTimelinePosition(
            storedTimelinePosition || getDefaultTimelinePosition(pipWindow, controls),
            { persist: false }
        );

        // 定時補抓一次字幕，避免部分網站不觸發 cuechange
        state.subtitlePollTimer = setInterval(updateSubtitle, 250);

        const track = getPreferredTrack(video);
        if (track && track.mode === "showing") {
            // 保持 showing，不干預網站原本字幕設定
        }

        updateSubtitle();
        updateSeekUi();

        const onPiPWindowClosed = () => {
            cleanup();
        };

        pipWindow.addEventListener("pagehide", onPiPWindowClosed, { once: true });
    }

    (async () => {
        try {
            const video = findBestVideo();

            if (!video) {
                alert("這個頁面沒有找到可用的影片。");
                cleanup();
                return;
            }

            await openDocumentPiP(video);
        } catch (err) {
            console.error("[PiP+字幕] 啟動失敗：", err);
            alert("啟動 PiP+字幕 失敗，請打開開發者工具查看錯誤。");
            cleanup();
        }
    })();
})();
