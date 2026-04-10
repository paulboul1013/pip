(() => {
    const suppressNoVideoAlertOnce = window.__pipSubtitleSuppressNoVideoAlertOnce === true;
    window.__pipSubtitleSuppressNoVideoAlertOnce = false;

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
        subtitleRaised: false,
        subtitleResizeObserver: null,
        playPauseButtonEl: null,
        muteButtonEl: null,
        seekBackButtonEl: null,
        seekForwardButtonEl: null,
        returnToPageButtonEl: null,
        seekSliderEl: null,
        seekCurrentTimeEl: null,
        seekDurationEl: null,
        lastUnmutedVolume: 1,
        seekDragging: false,
        pipAspectRatio: null,
        pipLastInnerWidth: null,
        pipLastInnerHeight: null,
        pipAspectResizing: false,
        textTrackListeners: [],
        sourceVideoListeners: [],
        videoListeners: [],
        mutationObserver: null,
        cleanupDone: false,
        lastSubtitleText: "",
        subtitlePollTimer: null,
        sourceSwitchTimer: null,
        sourceSwitchInProgress: false
    };

    function clearTextTrackListeners() {
        for (const { track, handler } of state.textTrackListeners) {
            track.removeEventListener("cuechange", handler);
        }
        state.textTrackListeners = [];
    }

    function clearSourceVideoListeners() {
        for (const { target, type, handler } of state.sourceVideoListeners) {
            target.removeEventListener(type, handler);
        }
        state.sourceVideoListeners = [];
    }

    function cleanup() {
        if (state.cleanupDone) return;
        state.cleanupDone = true;

        for (const { target, type, handler } of state.videoListeners) {
            target.removeEventListener(type, handler);
        }
        state.videoListeners = [];

        clearTextTrackListeners();
        clearSourceVideoListeners();

        if (state.mutationObserver) {
            state.mutationObserver.disconnect();
            state.mutationObserver = null;
        }

        if (state.subtitlePollTimer) {
            clearInterval(state.subtitlePollTimer);
            state.subtitlePollTimer = null;
        }

        if (state.sourceSwitchTimer) {
            clearInterval(state.sourceSwitchTimer);
            state.sourceSwitchTimer = null;
        }

        if (state.subtitleResizeObserver) {
            state.subtitleResizeObserver.disconnect();
            state.subtitleResizeObserver = null;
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
        state.subtitleRaised = false;
        state.playPauseButtonEl = null;
        state.muteButtonEl = null;
        state.seekBackButtonEl = null;
        state.seekForwardButtonEl = null;
        state.returnToPageButtonEl = null;
        state.seekSliderEl = null;
        state.seekCurrentTimeEl = null;
        state.seekDurationEl = null;
        state.lastUnmutedVolume = 1;
        state.seekDragging = false;
        state.pipAspectRatio = null;
        state.pipLastInnerWidth = null;
        state.pipLastInnerHeight = null;
        state.pipAspectResizing = false;
        state.sourceSwitchInProgress = false;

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

    const SUBTITLE_BASE_BOTTOM = 12;
    const SUBTITLE_TIMELINE_GAP = 8;
    const TIMELINE_BOTTOM_FALLBACK = 10;

    function parsePx(value, fallback = 0) {
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    }

    function getRaisedSubtitleBottom() {
        if (!state.timelineControlsEl) return SUBTITLE_BASE_BOTTOM;

        const controlsRect = state.timelineControlsEl.getBoundingClientRect();
        const computedStyle = state.pipWindow?.getComputedStyle
            ? state.pipWindow.getComputedStyle(state.timelineControlsEl)
            : null;
        const controlsBottom = computedStyle
            ? parsePx(computedStyle.bottom, TIMELINE_BOTTOM_FALLBACK)
            : TIMELINE_BOTTOM_FALLBACK;
        const controlsHeight = Number.isFinite(controlsRect.height)
            ? controlsRect.height
            : state.timelineControlsEl.offsetHeight;

        if (!Number.isFinite(controlsHeight) || controlsHeight <= 0) {
            return SUBTITLE_BASE_BOTTOM;
        }

        return Math.max(
            SUBTITLE_BASE_BOTTOM,
            Math.round(controlsBottom + controlsHeight + SUBTITLE_TIMELINE_GAP)
        );
    }

    function updateSubtitleBottom() {
        if (!state.subtitleEl) return;

        const nextBottom = state.subtitleRaised
            ? getRaisedSubtitleBottom()
            : SUBTITLE_BASE_BOTTOM;

        state.subtitleEl.style.bottom = `${nextBottom}px`;
    }

    function setSubtitleRaised(raised) {
        state.subtitleRaised = Boolean(raised);
        updateSubtitleBottom();
    }

    function seekBy(video, deltaSeconds) {
        if (!canSeekVideo(video)) return;

        const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        const nextTime = clamp(current + deltaSeconds, 0, video.duration);

        try {
            video.currentTime = nextTime;
        } catch (e) { }

        state.seekDragging = false;
        updateSeekUi();
        updateSubtitle();
    }

    function updatePlayPauseUi() {
        if (!state.sourceVideo || !state.playPauseButtonEl) return;

        const isPaused = state.sourceVideo.paused;
        state.playPauseButtonEl.textContent = isPaused ? "▶" : "❚❚";
        state.playPauseButtonEl.setAttribute("aria-label", isPaused ? "Play video" : "Pause video");
        state.playPauseButtonEl.setAttribute("title", isPaused ? "Play" : "Pause");
    }

    function isVideoMuted(video) {
        return video.muted || video.volume <= 0.0001;
    }

    function updateMuteUi() {
        if (!state.sourceVideo || !state.muteButtonEl) return;

        const muted = isVideoMuted(state.sourceVideo);
        state.muteButtonEl.textContent = muted ? "🔇" : "🔊";
        state.muteButtonEl.setAttribute("aria-label", muted ? "Unmute video" : "Mute video");
        state.muteButtonEl.setAttribute("title", muted ? "Unmute" : "Mute");
    }

    function updateSeekUi() {
        if (
            !state.sourceVideo ||
            !state.seekSliderEl ||
            !state.seekCurrentTimeEl ||
            !state.seekDurationEl ||
            !state.seekBackButtonEl ||
            !state.seekForwardButtonEl
        ) {
            return;
        }

        const video = state.sourceVideo;
        const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;

        if (!canSeekVideo(video)) {
            state.seekSliderEl.disabled = true;
            state.seekBackButtonEl.disabled = true;
            state.seekForwardButtonEl.disabled = true;
            state.seekSliderEl.max = "1";
            state.seekSliderEl.value = "0";
            state.seekCurrentTimeEl.textContent = formatTime(current);
            state.seekDurationEl.textContent = "LIVE";
            return;
        }

        const duration = video.duration;
        const clampedCurrent = Math.min(duration, Math.max(0, current));
        state.seekSliderEl.disabled = false;
        state.seekBackButtonEl.disabled = false;
        state.seekForwardButtonEl.disabled = false;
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

    function getVideoAspectRatio(video) {
        if (!video) return null;
        if (video.videoWidth > 0 && video.videoHeight > 0) {
            return video.videoWidth / video.videoHeight;
        }
        return null;
    }

    async function attachMirrorStreamFromVideo(video) {
        if (!video || !state.mirrorVideo || typeof video.captureStream !== "function") {
            return false;
        }

        try {
            const stream = video.captureStream();
            state.mirrorVideo.srcObject = stream;
            state.mirrorVideo.playbackRate = video.playbackRate || 1;
            await state.mirrorVideo.play().catch(() => { });
            return true;
        } catch (err) {
            console.warn("[PiP] 切換來源影片 captureStream 失敗：", err);
            return false;
        }
    }

    async function switchSourceVideo(nextVideo) {
        if (!nextVideo || nextVideo === state.sourceVideo || state.sourceSwitchInProgress) return;
        if (nextVideo.disablePictureInPicture) return;

        state.sourceSwitchInProgress = true;
        try {
            const streamReady = await attachMirrorStreamFromVideo(nextVideo);
            if (!streamReady) return;

            clearSourceVideoListeners();
            clearTextTrackListeners();

            state.sourceVideo = nextVideo;
            state.seekDragging = false;

            const nextAspect = getVideoAspectRatio(nextVideo);
            if (Number.isFinite(nextAspect) && nextAspect > 0) {
                state.pipAspectRatio = nextAspect;
            }

            if (Number.isFinite(nextVideo.volume) && nextVideo.volume > 0.0001) {
                state.lastUnmutedVolume = nextVideo.volume;
            }

            bindTextTrackListeners(nextVideo);
            bindVideoStateListeners(nextVideo, state.mirrorVideo);

            if (state.pipWindow) {
                enforcePipAspectRatio(state.pipWindow);
            }

            updateSubtitle();
            updateSeekUi();
            updatePlayPauseUi();
            updateMuteUi();
        } finally {
            state.sourceSwitchInProgress = false;
        }
    }

    function bindSourceSwitchWatcher() {
        const onPlayCapture = (event) => {
            const target = event.target;
            if (!(target instanceof HTMLVideoElement)) return;
            if (!target.isConnected) return;
            if (target === state.sourceVideo) return;
            if (target.disablePictureInPicture) return;
            if (target.videoWidth <= 0 || target.readyState < 2) return;
            void switchSourceVideo(target);
        };

        document.addEventListener("play", onPlayCapture, true);
        state.videoListeners.push({ target: document, type: "play", handler: onPlayCapture });

        state.sourceSwitchTimer = setInterval(() => {
            if (!state.sourceVideo || state.sourceSwitchInProgress) return;

            const candidate = findBestVideo();
            if (!candidate || candidate === state.sourceVideo) return;
            if (candidate.paused || candidate.ended) return;

            void switchSourceVideo(candidate);
        }, 700);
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

            updatePlayPauseUi();
        };

        const syncMutedState = () => {
            // PiP 視窗中的鏡像畫面保持靜音，避免雙重聲音
            pipVideo.muted = true;

            if (!video.muted && Number.isFinite(video.volume) && video.volume > 0.0001) {
                state.lastUnmutedVolume = video.volume;
            }

            updateMuteUi();
        };

        const syncRate = () => {
            pipVideo.playbackRate = video.playbackRate || 1;
        };

        const onLoadedMetadata = async () => {
            // 同一支 <video> 可能換了新內容來源，重新掛一次串流，避免 PiP 卡在舊畫面。
            if (video === state.sourceVideo) {
                const nextAspect = getVideoAspectRatio(video);
                if (Number.isFinite(nextAspect) && nextAspect > 0) {
                    state.pipAspectRatio = nextAspect;
                    if (state.pipWindow) {
                        enforcePipAspectRatio(state.pipWindow);
                    }
                }

                await attachMirrorStreamFromVideo(video);
            }

            updateSeekUi();
            updateSubtitle();
            updatePlayPauseUi();
            updateMuteUi();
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
            ["loadedmetadata", onLoadedMetadata],
            ["durationchange", updateSeekUi],
            ["emptied", updateSeekUi]
        ];

        for (const [type, handler] of events) {
            video.addEventListener(type, handler);
            state.sourceVideoListeners.push({ target: video, type, handler });
        }
    }

    function bindMuteControl(button) {
        const onClick = () => {
            const video = state.sourceVideo;
            if (!video) return;

            const currentlyMuted = isVideoMuted(video);

            if (currentlyMuted) {
                const restoreVolume = (
                    Number.isFinite(state.lastUnmutedVolume) &&
                    state.lastUnmutedVolume > 0.0001
                ) ? state.lastUnmutedVolume : 1;

                try {
                    video.muted = false;
                    video.volume = restoreVolume;
                } catch (e) { }
            } else {
                if (Number.isFinite(video.volume) && video.volume > 0.0001) {
                    state.lastUnmutedVolume = video.volume;
                }

                try {
                    video.muted = true;
                } catch (e) { }
            }

            updateMuteUi();
        };

        button.addEventListener("click", onClick);
        state.videoListeners.push({ target: button, type: "click", handler: onClick });
    }

    function bindSeekControls(seekSlider) {
        const updatePreviewTime = () => {
            const preview = Number(seekSlider.value);
            if (Number.isFinite(preview) && state.seekCurrentTimeEl) {
                state.seekCurrentTimeEl.textContent = formatTime(preview);
            }
        };

        const commitSeek = () => {
            const video = state.sourceVideo;
            if (!video) {
                state.seekDragging = false;
                updateSeekUi();
                return;
            }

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

        const onSeekBack = () => {
            const video = state.sourceVideo;
            if (!video) return;
            seekBy(video, -10);
        };

        const onSeekForward = () => {
            const video = state.sourceVideo;
            if (!video) return;
            seekBy(video, 10);
        };

        seekSlider.addEventListener("pointerdown", onPointerDown);
        seekSlider.addEventListener("input", onInput);
        seekSlider.addEventListener("pointerup", onPointerUp);
        seekSlider.addEventListener("change", onChange);
        state.seekBackButtonEl.addEventListener("click", onSeekBack);
        state.seekForwardButtonEl.addEventListener("click", onSeekForward);

        state.videoListeners.push({ target: seekSlider, type: "pointerdown", handler: onPointerDown });
        state.videoListeners.push({ target: seekSlider, type: "input", handler: onInput });
        state.videoListeners.push({ target: seekSlider, type: "pointerup", handler: onPointerUp });
        state.videoListeners.push({ target: seekSlider, type: "change", handler: onChange });
        state.videoListeners.push({ target: state.seekBackButtonEl, type: "click", handler: onSeekBack });
        state.videoListeners.push({ target: state.seekForwardButtonEl, type: "click", handler: onSeekForward });
    }

    function bindPlayPauseControl(button) {
        const onClick = async () => {
            const video = state.sourceVideo;
            if (!video) return;

            try {
                if (video.paused) {
                    await video.play();
                } else {
                    video.pause();
                }
            } catch (e) { }

            updatePlayPauseUi();
        };

        button.addEventListener("click", onClick);
        state.videoListeners.push({ target: button, type: "click", handler: onClick });
    }

    function enforcePipAspectRatio(pipWindow) {
        if (!Number.isFinite(state.pipAspectRatio) || state.pipAspectRatio <= 0) return;
        if (state.pipAspectResizing) return;

        const currentInnerWidth = Math.round(pipWindow.innerWidth || 0);
        const currentInnerHeight = Math.round(pipWindow.innerHeight || 0);
        if (currentInnerWidth <= 0 || currentInnerHeight <= 0) return;

        if (!Number.isFinite(state.pipLastInnerWidth) || !Number.isFinite(state.pipLastInnerHeight)) {
            state.pipLastInnerWidth = currentInnerWidth;
            state.pipLastInnerHeight = currentInnerHeight;
            return;
        }

        const expectedHeightByWidth = Math.round(currentInnerWidth / state.pipAspectRatio);
        const expectedWidthByHeight = Math.round(currentInnerHeight * state.pipAspectRatio);

        const widthDelta = Math.abs(currentInnerWidth - state.pipLastInnerWidth);
        const heightDelta = Math.abs(currentInnerHeight - state.pipLastInnerHeight);

        let targetInnerWidth = currentInnerWidth;
        let targetInnerHeight = currentInnerHeight;

        // 強制等比：不論使用者拉哪個邊，最後都回到等比尺寸。
        if (widthDelta > heightDelta) {
            targetInnerHeight = expectedHeightByWidth;
        } else if (heightDelta > widthDelta) {
            targetInnerWidth = expectedWidthByHeight;
        } else {
            targetInnerHeight = expectedHeightByWidth;
        }

        targetInnerWidth = Math.max(180, Math.round(targetInnerWidth));
        targetInnerHeight = Math.max(120, Math.round(targetInnerHeight));

        if (targetInnerWidth === currentInnerWidth && targetInnerHeight === currentInnerHeight) {
            state.pipLastInnerWidth = currentInnerWidth;
            state.pipLastInnerHeight = currentInnerHeight;
            return;
        }

        if (typeof pipWindow.resizeTo !== "function") {
            state.pipLastInnerWidth = currentInnerWidth;
            state.pipLastInnerHeight = currentInnerHeight;
            return;
        }

        const frameWidth = Math.max(0, (pipWindow.outerWidth || 0) - currentInnerWidth);
        const frameHeight = Math.max(0, (pipWindow.outerHeight || 0) - currentInnerHeight);

        state.pipAspectResizing = true;
        state.pipLastInnerWidth = targetInnerWidth;
        state.pipLastInnerHeight = targetInnerHeight;
        try {
            pipWindow.resizeTo(targetInnerWidth + frameWidth, targetInnerHeight + frameHeight);
        } catch (e) {
            state.pipAspectResizing = false;
            return;
        }

        setTimeout(() => {
            state.pipAspectResizing = false;
            state.pipLastInnerWidth = Math.round(pipWindow.innerWidth || targetInnerWidth);
            state.pipLastInnerHeight = Math.round(pipWindow.innerHeight || targetInnerHeight);
        }, 40);
    }

    function bindReturnToPageControl(button) {
        const onClick = () => {
            const sourceVideo = state.sourceVideo;
            window.__pipSubtitleSuppressNoVideoAlertOnce = true;

            cleanup();

            if (!sourceVideo || !sourceVideo.isConnected) return;

            try {
                sourceVideo.scrollIntoView({
                    behavior: "smooth",
                    block: "center",
                    inline: "nearest"
                });
            } catch (e) { }

            try {
                sourceVideo.focus({ preventScroll: true });
            } catch (e) { }

            try {
                window.focus();
            } catch (e) { }
        };

        button.addEventListener("click", onClick);
        state.videoListeners.push({ target: button, type: "click", handler: onClick });
    }

    function bindSubtitlePositionBehavior(pipWindow, root) {
        const onPointerEnter = () => {
            setSubtitleRaised(true);
        };

        const onPointerLeave = () => {
            setSubtitleRaised(false);
        };

        const onFocusIn = () => {
            setSubtitleRaised(true);
        };

        const onFocusOut = () => {
            const activeEl = root.ownerDocument?.activeElement;
            if (!activeEl || !root.contains(activeEl)) {
                setSubtitleRaised(false);
            }
        };

        const onWindowResize = () => {
            enforcePipAspectRatio(pipWindow);
            updateSubtitleBottom();
        };

        root.addEventListener("pointerenter", onPointerEnter);
        root.addEventListener("pointerleave", onPointerLeave);
        root.addEventListener("focusin", onFocusIn);
        root.addEventListener("focusout", onFocusOut);
        pipWindow.addEventListener("resize", onWindowResize);

        state.videoListeners.push({ target: root, type: "pointerenter", handler: onPointerEnter });
        state.videoListeners.push({ target: root, type: "pointerleave", handler: onPointerLeave });
        state.videoListeners.push({ target: root, type: "focusin", handler: onFocusIn });
        state.videoListeners.push({ target: root, type: "focusout", handler: onFocusOut });
        state.videoListeners.push({ target: pipWindow, type: "resize", handler: onWindowResize });

        const ResizeObserverCtor = pipWindow.ResizeObserver || window.ResizeObserver;
        if (typeof ResizeObserverCtor === "function") {
            const resizeObserver = new ResizeObserverCtor(() => {
                updateSubtitleBottom();
            });

            resizeObserver.observe(root);
            if (state.timelineControlsEl) {
                resizeObserver.observe(state.timelineControlsEl);
            }

            state.subtitleResizeObserver = resizeObserver;
        }

        setSubtitleRaised(false);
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
        state.pipAspectRatio = aspect;
        state.pipLastInnerWidth = Math.round(pipWindow.innerWidth || width);
        state.pipLastInnerHeight = Math.round(pipWindow.innerHeight || height);
        state.pipAspectResizing = false;

        const pipDoc = pipWindow.document;
        const metaEl = pipDoc.createElement("meta");
        metaEl.setAttribute("charset", "utf-8");

        const titleEl = pipDoc.createElement("title");
        titleEl.textContent = "PiP Subtitle Window";

        const styleEl = pipDoc.createElement("style");
        styleEl.textContent = `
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
          object-fit: cover;
          background: #000;
          display: block;
        }

        .subtitle-layer {
          position: absolute;
          left: 0;
          right: 0;
          bottom: 12px;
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
          transition: opacity 0.12s ease, bottom 0.12s ease;
        }

        .pip-play-pause-button {
          position: absolute;
          left: 50%;
          top: 50%;
          transform: translate(-50%, -50%);
          z-index: 3;
          width: 56px;
          height: 56px;
          border: 0;
          border-radius: 999px;
          background: rgba(0, 0, 0, 0.55);
          color: #fff;
          font-size: 22px;
          line-height: 1;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          opacity: 0;
          pointer-events: none;
          transition: opacity 0.16s ease, background 0.16s ease;
        }

        .pip-play-pause-button:hover,
        .pip-play-pause-button:focus-visible {
          background: rgba(0, 0, 0, 0.72);
        }

        .timeline-controls {
          position: absolute;
          left: 50%;
          bottom: 10px;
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
          transform: translateX(-50%);
          opacity: 0;
          pointer-events: none;
          transition: opacity 0.16s ease;
        }

        .pip-root:hover .timeline-controls,
        .timeline-controls:focus-within,
        .pip-root:hover .pip-play-pause-button,
        .pip-play-pause-button:focus-visible {
          opacity: 1;
          pointer-events: auto;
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

        .timeline-jump-button {
          border: 0;
          min-width: 44px;
          padding: 6px 8px;
          border-radius: 6px;
          background: rgba(255, 255, 255, 0.16);
          color: #fff;
          font-size: 12px;
          line-height: 1;
          cursor: pointer;
        }

        .timeline-icon-button {
          border: 0;
          width: 32px;
          height: 28px;
          padding: 0;
          border-radius: 6px;
          background: rgba(255, 255, 255, 0.16);
          color: #fff;
          font-size: 14px;
          line-height: 1;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          flex-shrink: 0;
        }

        .timeline-icon-button:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }

        .timeline-jump-button:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }

        .timeline-slider {
          flex: 1;
          margin: 0;
          accent-color: #fff;
        }

        .timeline-slider:disabled {
          opacity: 0.5;
        }

        .pip-return-button {
          position: absolute;
          top: 10px;
          left: 10px;
          z-index: 4;
          width: 32px;
          height: 32px;
          padding: 0;
          border: 0;
          border-radius: 999px;
          background: rgba(0, 0, 0, 0.58);
          color: #fff;
          font-size: 17px;
          line-height: 1;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
        }

        .pip-return-button:hover,
        .pip-return-button:focus-visible {
          background: rgba(0, 0, 0, 0.75);
        }
      `;
        pipDoc.head.replaceChildren(metaEl, titleEl, styleEl);

        const root = pipDoc.createElement("div");
        root.className = "pip-root";

        const pipVideo = pipDoc.createElement("video");
        pipVideo.className = "pip-video";
        pipVideo.autoplay = true;
        pipVideo.playsInline = true;
        pipVideo.muted = true;

        const subtitleEl = pipDoc.createElement("div");
        subtitleEl.className = "subtitle-layer";

        const returnToPageButton = pipDoc.createElement("button");
        returnToPageButton.className = "pip-return-button";
        returnToPageButton.type = "button";
        returnToPageButton.textContent = "↖";
        returnToPageButton.setAttribute("aria-label", "Close PiP and return to video");
        returnToPageButton.setAttribute("title", "回到影片位置並關閉 PiP");

        const playPauseButton = pipDoc.createElement("button");
        playPauseButton.className = "pip-play-pause-button";
        playPauseButton.type = "button";
        playPauseButton.textContent = "❚❚";
        playPauseButton.setAttribute("aria-label", "Pause video");

        const controls = pipDoc.createElement("div");
        controls.className = "timeline-controls";

        const muteButton = pipDoc.createElement("button");
        muteButton.className = "timeline-icon-button";
        muteButton.type = "button";
        muteButton.textContent = "🔊";
        muteButton.setAttribute("aria-label", "Mute video");

        const seekBackButton = pipDoc.createElement("button");
        seekBackButton.className = "timeline-jump-button";
        seekBackButton.type = "button";
        seekBackButton.textContent = "-10s";
        seekBackButton.setAttribute("aria-label", "Seek backward 10 seconds");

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

        const seekForwardButton = pipDoc.createElement("button");
        seekForwardButton.className = "timeline-jump-button";
        seekForwardButton.type = "button";
        seekForwardButton.textContent = "+10s";
        seekForwardButton.setAttribute("aria-label", "Seek forward 10 seconds");

        controls.appendChild(muteButton);
        controls.appendChild(seekBackButton);
        controls.appendChild(currentTimeEl);
        controls.appendChild(seekSlider);
        controls.appendChild(durationEl);
        controls.appendChild(seekForwardButton);

        root.appendChild(pipVideo);
        root.appendChild(subtitleEl);
        root.appendChild(returnToPageButton);
        root.appendChild(playPauseButton);
        root.appendChild(controls);
        pipDoc.body.appendChild(root);

        state.subtitleEl = subtitleEl;
        state.mirrorVideo = pipVideo;
        state.timelineControlsEl = controls;
        state.playPauseButtonEl = playPauseButton;
        state.muteButtonEl = muteButton;
        state.seekBackButtonEl = seekBackButton;
        state.seekForwardButtonEl = seekForwardButton;
        state.returnToPageButtonEl = returnToPageButton;
        state.seekSliderEl = seekSlider;
        state.seekCurrentTimeEl = currentTimeEl;
        state.seekDurationEl = durationEl;

        if (Number.isFinite(video.volume) && video.volume > 0.0001) {
            state.lastUnmutedVolume = video.volume;
        }

        const streamReady = await attachMirrorStreamFromVideo(video);
        if (!streamReady) {
            pipWindow.close();
            alert("無法建立無網址列 PiP 畫面串流。");
            cleanup();
            return;
        }

        bindTextTrackListeners(video);
        bindDomSubtitleObserver();
        bindVideoStateListeners(video, pipVideo);
        bindPlayPauseControl(playPauseButton);
        bindReturnToPageControl(returnToPageButton);
        bindMuteControl(muteButton);
        bindSeekControls(seekSlider);
        bindSubtitlePositionBehavior(pipWindow, root);
        bindSourceSwitchWatcher();

        // 定時補抓一次字幕，避免部分網站不觸發 cuechange
        state.subtitlePollTimer = setInterval(updateSubtitle, 250);

        const track = getPreferredTrack(video);
        if (track && track.mode === "showing") {
            // 保持 showing，不干預網站原本字幕設定
        }

        updateSubtitle();
        updateSeekUi();
        updatePlayPauseUi();
        updateMuteUi();

        const onPiPWindowClosed = () => {
            cleanup();
        };

        pipWindow.addEventListener("pagehide", onPiPWindowClosed, { once: true });
    }

    (async () => {
        try {
            const video = findBestVideo();

            if (!video) {
                if (window.top === window && !suppressNoVideoAlertOnce) {
                    alert("這個頁面沒有找到可用的影片。");
                }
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
