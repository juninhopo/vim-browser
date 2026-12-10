  // -------------------- VIDEO & MEDIA CONTROLS (PHASE 6) --------------------

  function findPrimaryVideo() {
    const videos = queryAllDeep("video");
    if (videos.length === 0) return null;

    // Prefer a currently playing video; otherwise pick the largest visible video.
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const playingBonus = !v.paused && !v.ended ? 1_000_000_000 : 0;
      const score = playingBonus + area;
      if (score > bestScore && (area > 0 || playingBonus > 0)) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function formatMediaTime(secs) {
    if (!Number.isFinite(secs) || secs < 0) return "0:00";
    const total = Math.floor(secs);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function videoTimeLabel(v) {
    const cur = formatMediaTime(v.currentTime);
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? formatMediaTime(v.duration) : "LIVE";
    return `${cur} / ${dur}`;
  }

  function videoTogglePlay() {
    const v = findPrimaryVideo();
    if (!v) return false;
    if (v.paused || v.ended) {
      v.play().catch(() => {});
      showToast(`▶ Playing · ${videoTimeLabel(v)}`, 1600);
    } else {
      v.pause();
      showToast(`⏸ Paused · ${videoTimeLabel(v)}`, 1600);
    }
    return true;
  }

  function videoSeek(deltaSecs) {
    const v = findPrimaryVideo();
    if (!v) return false;
    const next = Math.max(
      0,
      Number.isFinite(v.duration) ? Math.min(v.duration, v.currentTime + deltaSecs) : v.currentTime + deltaSecs
    );
    v.currentTime = next;
    const sign = deltaSecs >= 0 ? `+${deltaSecs}s` : `${deltaSecs}s`;
    showToast(`${sign} · ${videoTimeLabel(v)}`, 1400);
    return true;
  }

  function videoToggleMute() {
    const v = findPrimaryVideo();
    if (!v) {
      showToast("No video found on page");
      return;
    }
    v.muted = !v.muted;
    showToast(v.muted ? "Muted video" : `Unmuted (${Math.round(v.volume * 100)}%)`, 1600);
  }

  function videoAdjustSpeed(delta, exact = null) {
    const v = findPrimaryVideo();
    if (!v) {
      showToast("No video found on page");
      return;
    }
    const next =
      exact !== null
        ? Math.max(0.25, Math.min(4.0, exact))
        : Math.max(0.25, Math.min(4.0, Math.round((v.playbackRate + delta) * 100) / 100));
    v.playbackRate = next;
    showToast(`Speed: ${next.toFixed(2).replace(/\.00$/, "")}x`, 1600);
  }

  function videoTogglePip() {
    const v = findPrimaryVideo();
    if (!v) {
      showToast("No video found on page");
      return;
    }
    // macOS Safari/WKWebView native Picture-in-Picture API.
    if (typeof v.webkitSetPresentationMode === "function") {
      try {
        const nextMode =
          v.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture";
        v.webkitSetPresentationMode(nextMode);
        showToast(nextMode === "picture-in-picture" ? "Picture-in-Picture ON" : "Picture-in-Picture OFF");
        return;
      } catch (_) {}
    }
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => {});
      showToast("Picture-in-Picture OFF");
    } else if (typeof v.requestPictureInPicture === "function") {
      v.requestPictureInPicture()
        .then(() => showToast("Picture-in-Picture ON"))
        .catch((err) => showToast(`PiP failed: ${err.message}`, 2400, true));
    } else {
      showToast("Picture-in-Picture not supported on this video", 2200, true);
    }
  }

  function videoToggleFullscreen() {
    const v = findPrimaryVideo();
    if (!v) {
      showToast("No video found on page");
      return;
    }
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) {
      if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      return;
    }
    // Prefer YouTube/player container if present so captions & player controls work in fullscreen.
    const target =
      (v.closest && v.closest("#movie_player, .html5-video-player, .video-player, [data-a-target='video-player']")) ||
      v;
    if (typeof target.requestFullscreen === "function") {
      target.requestFullscreen().catch(() => {
        if (typeof v.webkitEnterFullscreen === "function") v.webkitEnterFullscreen();
      });
    } else if (typeof target.webkitRequestFullscreen === "function") {
      target.webkitRequestFullscreen();
    } else if (typeof v.webkitEnterFullscreen === "function") {
      v.webkitEnterFullscreen();
    }
  }

  function onFullscreenChange() {
    const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    if (hud && hud.host) {
      hud.host.style.display = isFs ? "none" : "";
    }
    if (isFs) {
      state.preFsMode = state.mode;
      setMode(MODES.PASSTHROUGH);
    } else if (state.mode === MODES.PASSTHROUGH) {
      setMode(MODES.NORMAL);
    }
  }

  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);

  // -------------------- TAB AUDIO DETECTION & MUTE --------------------

  let tabMutedOverride = null; // null | boolean
  let lastAudioPlaying = false;
  let lastAudioMuted = false;

  function applyTabMute() {
    if (tabMutedOverride === null) return;
    const media = queryAllDeep("video, audio");
    for (const m of media) {
      if (m.muted !== tabMutedOverride) {
        m.muted = tabMutedOverride;
      }
    }
  }

  function pollAudioState() {
    // Use fast direct tag query (O(1) in WebKit's tag cache) instead of full-DOM `*` shadow walk
    // so heavy real-time WebRTC apps (Google Meet, Zoom, Discord) never get main-thread jank.
    const media = document.querySelectorAll("video, audio");
    let playing = false;
    let allMuted = true;
    let hasMedia = false;

    for (const m of media) {
      if (tabMutedOverride !== null && m.muted !== tabMutedOverride) {
        m.muted = tabMutedOverride;
      }
      if (!m.paused && !m.ended && m.readyState >= 2) {
        playing = true;
        hasMedia = true;
        if (!m.muted && m.volume > 0) {
          allMuted = false;
        }
      }
    }

    const muted = tabMutedOverride !== null ? tabMutedOverride : hasMedia && allMuted;
    if (playing !== lastAudioPlaying || muted !== lastAudioMuted) {
      lastAudioPlaying = playing;
      lastAudioMuted = muted;
      ipcSend({ type: "update_audio", playing, muted });
    }
  }

  window.__VIM_SET_MUTED__ = (muted) => {
    tabMutedOverride = Boolean(muted);
    applyTabMute();
    pollAudioState();
  };

  let audioPollDebounce = null;
  const scheduleAudioPoll = () => {
    if (audioPollDebounce) return;
    audioPollDebounce = setTimeout(() => {
      audioPollDebounce = null;
      pollAudioState();
    }, 250);
  };
  for (const evName of ["play", "pause", "ended", "volumechange"]) {
    document.addEventListener(evName, scheduleAudioPoll, true);
  }
  setInterval(pollAudioState, 2500);
