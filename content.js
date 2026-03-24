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
        textTrackListeners: [],
        videoListeners: [],
        mutationObserver: null,
        cleanupDone: false,
        lastSubtitleText: "",
        subtitlePollTimer: null
    };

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

        const events = [
            ["play", syncPlayState],
            ["pause", syncPlayState],
            ["ratechange", syncRate],
            ["volumechange", syncMutedState],
            ["seeked", updateSubtitle],
            ["timeupdate", updateSubtitle],
            ["loadedmetadata", updateSubtitle]
        ];

        for (const [type, handler] of events) {
            video.addEventListener(type, handler);
            state.videoListeners.push({ target: video, type, handler });
        }
    }

    async function openNativePiP(video) {
        if (!document.pictureInPictureEnabled) {
            alert("這個頁面或瀏覽器目前不支援 PiP。");
            cleanup();
            return;
        }

        try {
            if (document.pictureInPictureElement === video) {
                await document.exitPictureInPicture();
            } else {
                if (document.pictureInPictureElement) {
                    await document.exitPictureInPicture();
                }
                await video.requestPictureInPicture();
            }
        } catch (err) {
            console.error("[PiP] 原生 PiP 失敗：", err);
            alert("原生 PiP 啟動失敗。");
        } finally {
            cleanup();
        }
    }

    async function openDocumentPiP(video) {
        if (!window.documentPictureInPicture?.requestWindow) {
            // 沒有 Document PiP，就退回原生影片 PiP（但這樣通常沒有自訂字幕層）
            await openNativePiP(video);
            return;
        }

        if (!video.captureStream) {
            // 沒有 captureStream，就退回原生 PiP
            await openNativePiP(video);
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
                height
            });
        } catch (err) {
            console.error("[PiP] Document PiP 開啟失敗：", err);
            await openNativePiP(video);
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
          bottom: 18px;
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

        root.appendChild(pipVideo);
        root.appendChild(subtitleEl);
        root.appendChild(badge);
        pipDoc.body.appendChild(root);

        state.subtitleEl = subtitleEl;
        state.mirrorVideo = pipVideo;

        try {
            const stream = video.captureStream();
            pipVideo.srcObject = stream;
            pipVideo.playbackRate = video.playbackRate || 1;
            await pipVideo.play().catch(() => { });
        } catch (err) {
            console.error("[PiP] captureStream 失敗：", err);
            pipWindow.close();
            await openNativePiP(video);
            return;
        }

        bindTextTrackListeners(video);
        bindDomSubtitleObserver();
        bindVideoStateListeners(video, pipVideo);

        // 定時補抓一次字幕，避免部分網站不觸發 cuechange
        state.subtitlePollTimer = setInterval(updateSubtitle, 250);

        const track = getPreferredTrack(video);
        if (track && track.mode === "showing") {
            // 保持 showing，不干預網站原本字幕設定
        }

        updateSubtitle();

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
