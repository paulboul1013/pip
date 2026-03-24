(async () => {
    const videos = [...document.querySelectorAll("video")];

    if (videos.length === 0) {
        console.log("[PiP] 這個 frame 沒有找到 <video>");
        return;
    }

    const score = (v) => {
        const rect = v.getBoundingClientRect();
        const area = Math.max(0, rect.width) * Math.max(0, rect.height);
        const playingBonus = (!v.paused && !v.ended) ? 1000000000 : 0;
        return playingBonus + area;
    };

    const candidate = videos
        .filter(v =>
            !v.disablePictureInPicture &&
            v.readyState >= 2 &&
            v.videoWidth > 0
        )
        .sort((a, b) => score(b) - score(a))[0];

    if (!candidate) {
        console.log("[PiP] 找到 video，但沒有可進入 PiP 的影片");
        return;
    }

    if (!document.pictureInPictureEnabled) {
        console.log("[PiP] 目前頁面或瀏覽器不允許 PiP");
        return;
    }

    try {
        if (document.pictureInPictureElement === candidate) {
            await document.exitPictureInPicture();
            return;
        }

        if (document.pictureInPictureElement) {
            await document.exitPictureInPicture();
        }

        await candidate.requestPictureInPicture();
        console.log("[PiP] 已切成子母畫面");
    } catch (err) {
        console.error("[PiP] 進入子母畫面失敗：", err);
    }
})();