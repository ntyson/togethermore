const DEFAULT_CLIP_END = 3;

function formatSecondsLabel(seconds) {
  const s = Math.floor(Math.max(0, Number(seconds) || 0));
  return `${s}s`;
}

function initHeroMedia() {
  const root = document.querySelector(".hero__media");
  const video = document.querySelector(".hero__media-visual");
  const overlay = document.querySelector("[data-hero-overlay]");
  const pausedOverlay = document.querySelector("[data-hero-paused-overlay]");
  const scrub = document.querySelector("[data-hero-scrub]");
  const elapsedEl = document.querySelector("[data-hero-elapsed]");
  const durationEl = document.querySelector("[data-hero-duration]");
  const dismissFull = document.querySelector("[data-hero-dismiss-full]");
  const mqMobile = window.matchMedia("(max-width: 720px)");

  if (!(video instanceof HTMLVideoElement) || !root) return;

  if ("disablePictureInPicture" in video) {
    video.disablePictureInPicture = true;
  }

  video.addEventListener("dblclick", (event) => {
    event.preventDefault();
  });

  const parsed = Number.parseFloat(video.dataset.clipEnd ?? "", 10);
  const clipEnd = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLIP_END;

  let clipLoopHandler = null;
  let previewLoopReady = false;
  let fullMode = false;
  let scrubbing = false;

  const setPausedOverlayActive = (active) => {
    pausedOverlay?.classList.toggle("is-active", active);
  };

  const syncScrubUi = () => {
    if (!(scrub instanceof HTMLInputElement) || !elapsedEl || !durationEl) return;
    const dur = video.duration;
    if (!Number.isFinite(dur) || dur <= 0) {
      durationEl.textContent = "0s";
      scrub.max = "0";
      return;
    }
    durationEl.textContent = formatSecondsLabel(dur);
    scrub.max = String(dur);
    if (!scrubbing) {
      scrub.value = String(video.currentTime);
    }
    elapsedEl.textContent = formatSecondsLabel(video.currentTime);
  };

  const stopPreviewLoop = () => {
    if (clipLoopHandler) {
      video.removeEventListener("timeupdate", clipLoopHandler);
      clipLoopHandler = null;
    }
    video.loop = false;
  };

  const startPreviewLoop = () => {
    if (previewLoopReady) return;
    previewLoopReady = true;

    const dur = video.duration;
    if (!Number.isFinite(dur) || dur <= clipEnd) {
      video.loop = true;
      return;
    }

    clipLoopHandler = () => {
      if (!fullMode && video.currentTime >= clipEnd) {
        video.currentTime = 0;
      }
    };
    video.addEventListener("timeupdate", clipLoopHandler);
  };

  if (video.readyState >= 1) {
    startPreviewLoop();
  } else {
    video.addEventListener("loadedmetadata", startPreviewLoop, { once: true });
  }

  video.addEventListener("loadedmetadata", () => {
    if (fullMode) {
      syncScrubUi();
    }
  });

  video.addEventListener("timeupdate", () => {
    if (fullMode) {
      syncScrubUi();
    }
  });

  const setMobileFullScrollLock = (locked) => {
    if (!mqMobile.matches) {
      document.body.classList.remove("video-full-open");
      return;
    }
    document.body.classList.toggle("video-full-open", locked);
  };

  const exitFullMode = () => {
    if (!fullMode) return;
    fullMode = false;

    video.pause();
    video.muted = true;
    video.controls = false;
    video.currentTime = 0;
    overlay?.classList.remove("hero__media-overlay--dismissed");
    root.classList.remove("hero__media--full");
    setPausedOverlayActive(false);

    if (scrub instanceof HTMLInputElement) {
      scrub.disabled = true;
    }

    setMobileFullScrollLock(false);

    previewLoopReady = false;
    startPreviewLoop();
    void video.play();
  };

  const enterFullMode = () => {
    if (fullMode) return;
    fullMode = true;

    stopPreviewLoop();
    video.controls = false;
    video.muted = false;
    video.currentTime = 0;
    overlay?.classList.add("hero__media-overlay--dismissed");
    root.classList.add("hero__media--full");
    setPausedOverlayActive(false);

    if (scrub instanceof HTMLInputElement) {
      scrub.disabled = false;
    }
    syncScrubUi();

    setMobileFullScrollLock(true);

    void video.play();
  };

  mqMobile.addEventListener("change", () => {
    if (!mqMobile.matches) {
      document.body.classList.remove("video-full-open");
    } else if (fullMode) {
      setMobileFullScrollLock(true);
    }
  });

  dismissFull?.addEventListener("click", (event) => {
    event.stopPropagation();
    exitFullMode();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !fullMode) return;
    event.preventDefault();
    exitFullMode();
  });

  const isMobileViewport = () => mqMobile.matches;

  const openDemoModalFromHero = () => {
    document.dispatchEvent(new CustomEvent("demo-modal:open"));
  };

  overlay?.addEventListener("click", (event) => {
    if (isMobileViewport()) {
      event.preventDefault();
      event.stopPropagation();
      openDemoModalFromHero();
      return;
    }
    event.preventDefault();
    enterFullMode();
  });

  pausedOverlay?.addEventListener("click", (event) => {
    event.preventDefault();
    if (!fullMode || !video.paused) return;
    setPausedOverlayActive(false);
    void video.play();
  });

  scrub?.addEventListener("pointerdown", () => {
    scrubbing = true;
  });

  scrub?.addEventListener("pointerup", () => {
    scrubbing = false;
    syncScrubUi();
  });

  scrub?.addEventListener("pointercancel", () => {
    scrubbing = false;
    syncScrubUi();
  });

  scrub?.addEventListener("input", () => {
    if (!fullMode || !(scrub instanceof HTMLInputElement)) return;
    const t = Number.parseFloat(scrub.value, 10);
    if (Number.isFinite(t)) {
      video.currentTime = t;
    }
  });

  video.addEventListener("play", () => {
    setPausedOverlayActive(false);
  });

  video.addEventListener("pause", () => {
    if (fullMode && video.paused) {
      setPausedOverlayActive(true);
    }
  });

  video.addEventListener("click", () => {
    if (!fullMode) return;

    if (video.paused) {
      setPausedOverlayActive(false);
      void video.play();
    } else {
      video.pause();
    }
  });
}

initHeroMedia();

function initFeaturesList() {
  const list = document.querySelector("[data-features-list]");
  if (!list) return;

  const viewport = document.querySelector("[data-features-viewport]");
  const blocks = [...list.querySelectorAll(".features__block")];
  const items = [...list.querySelectorAll("[data-feature-item]")];
  const panel = document.getElementById("feature-panel");
  const desktopImg = panel?.querySelector("[data-feature-panel-image]");
  const desktopVideos = panel?.querySelector("[data-feature-panel-videos]");
  const desktopOverlay = panel?.querySelector("[data-feature-overlay]");

  // Window of items visible at once on desktop. As active advances past the
  // first item, the track slides up by one item per advance until the last
  // item is in view; subsequent advances only re-highlight (no further slide).
  const WINDOW_SIZE = 3;
  const desktopMq = window.matchMedia("(min-width: 901px)");

  let activeIndex = items.findIndex((btn) => btn.classList.contains("features__item--active"));
  if (activeIndex < 0) activeIndex = 0;

  const syncDesktopPanel = (btn) => {
    if (!panel || !(btn instanceof HTMLElement)) return;
    const wantsVideos = btn.dataset.featurePanel === "videos";
    const wantsCover = btn.dataset.featureFit === "cover";

    if (desktopVideos instanceof HTMLElement) {
      desktopVideos.hidden = !wantsVideos;
      desktopVideos.setAttribute("aria-hidden", wantsVideos ? "false" : "true");
    }
    if (desktopImg instanceof HTMLElement) {
      desktopImg.hidden = wantsVideos;
      desktopImg.setAttribute("aria-hidden", wantsVideos ? "true" : "false");
    }

    // Toggle a modifier on the panel so the image swaps from contain → cover
    // for items flagged with data-feature-fit="cover" (e.g. item 04).
    panel.classList.toggle("features__media--cover", wantsCover && !wantsVideos);

    // Toggle the bottom overlay on items flagged with the matching
    // data-feature-overlay value (e.g. "mobile-app" on item 03).
    if (desktopOverlay instanceof HTMLElement) {
      const wantsOverlay =
        !wantsVideos &&
        !!btn.dataset.featureOverlay &&
        btn.dataset.featureOverlay === desktopOverlay.dataset.featureOverlay;
      desktopOverlay.hidden = !wantsOverlay;
      desktopOverlay.setAttribute("aria-hidden", wantsOverlay ? "false" : "true");
    }

    // For non-video panels, swap the static image to match the active item.
    if (!wantsVideos && desktopImg instanceof HTMLImageElement) {
      const src = btn.dataset.desktopSrc;
      const alt = btn.dataset.desktopAlt;
      if (src) desktopImg.src = src;
      if (alt !== undefined) desktopImg.alt = alt;
    }
  };

  const applyTrack = () => {
    if (!(list instanceof HTMLElement) || !(viewport instanceof HTMLElement)) return;

    if (!desktopMq.matches) {
      viewport.style.height = "";
      list.style.transform = "";
      return;
    }

    const total = blocks.length;
    if (total === 0) return;

    // Viewport height = sum of first WINDOW_SIZE block heights (initial 3-item window).
    const visibleCount = Math.min(WINDOW_SIZE, total);
    let viewportHeight = 0;
    for (let i = 0; i < visibleCount; i++) {
      viewportHeight += blocks[i].offsetHeight;
    }
    viewport.style.height = `${viewportHeight}px`;

    // Slide so the active block is the first in the visible window, clamped to
    // the last possible window start so the bottom item never goes empty.
    const maxStart = Math.max(0, total - WINDOW_SIZE);
    const startIdx = Math.min(activeIndex, maxStart);
    const offset = blocks[startIdx]?.offsetTop ?? 0;
    list.style.transform = `translate3d(0, ${-offset}px, 0)`;
  };

  const setActive = (active) => {
    const idx = items.indexOf(active);
    if (idx >= 0) activeIndex = idx;

    items.forEach((btn) => {
      const on = btn === active;
      btn.classList.toggle("features__item--active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (panel && active instanceof HTMLElement && active.id) {
      panel.setAttribute("aria-labelledby", active.id);
    }
    syncDesktopPanel(active);
    applyTrack();
  };

  items.forEach((btn) => {
    btn.addEventListener("click", () => setActive(btn));
  });

  const initial = items[activeIndex] ?? items[0];
  if (initial) {
    syncDesktopPanel(initial);
  }

  // Measure once layout is ready, then on resize / viewport changes.
  const schedule = () => requestAnimationFrame(applyTrack);
  schedule();
  window.addEventListener("load", schedule);
  window.addEventListener("resize", schedule);
  desktopMq.addEventListener("change", schedule);
}

function initDemoModal() {
  const modal = document.querySelector("[data-demo-modal]");
  if (!(modal instanceof HTMLElement)) return;

  const video = modal.querySelector("[data-demo-video]");
  if (!(video instanceof HTMLVideoElement)) return;

  const closers = modal.querySelectorAll("[data-demo-close]");
  const cta = modal.querySelector(".demo-modal__cta");

  const heroVideo = document.querySelector(".hero__media-visual");
  let heroWasPlaying = false;

  // Start the CTA nudge at this point in the video so it finishes its
  // ~5s loop right around when the clip ends.
  const CTA_JUMP_AT = 49; // seconds
  let jumpedThisPlayback = false;

  const stopCtaJump = () => {
    if (cta instanceof HTMLElement) cta.classList.remove("is-jumping");
  };

  const playCtaJump = () => {
    if (!(cta instanceof HTMLElement)) return;
    // Restart the animation if it's already running.
    cta.classList.remove("is-jumping");
    void cta.offsetWidth;
    cta.classList.add("is-jumping");
  };

  if (cta instanceof HTMLElement) {
    // Animation already loops 5×; clear the class only after the full loop.
    cta.addEventListener("animationend", stopCtaJump);
  }

  video.addEventListener("timeupdate", () => {
    if (jumpedThisPlayback) return;
    if (video.currentTime >= CTA_JUMP_AT) {
      jumpedThisPlayback = true;
      playCtaJump();
    }
  });

  // Fallback in case the video is shorter than CTA_JUMP_AT.
  video.addEventListener("ended", () => {
    if (jumpedThisPlayback) return;
    jumpedThisPlayback = true;
    playCtaJump();
  });

  // Reset the flag whenever playback restarts (e.g., user seeks back).
  video.addEventListener("seeked", () => {
    if (video.currentTime < CTA_JUMP_AT) {
      jumpedThisPlayback = false;
    }
  });

  const open = () => {
    if (heroVideo instanceof HTMLVideoElement) {
      heroWasPlaying = !heroVideo.paused && !heroVideo.ended;
      if (heroWasPlaying) heroVideo.pause();
    }

    stopCtaJump();
    jumpedThisPlayback = false;
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("demo-modal-open");
    try {
      video.currentTime = 0;
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === "function") {
        playPromise.catch(() => {});
      }
    } catch {}
  };

  const close = () => {
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("demo-modal-open");
    video.pause();
    stopCtaJump();

    if (heroVideo instanceof HTMLVideoElement && heroWasPlaying) {
      const resume = heroVideo.play();
      if (resume && typeof resume.catch === "function") {
        resume.catch(() => {});
      }
      heroWasPlaying = false;
    }
  };

  closers.forEach((btn) => {
    btn.addEventListener("click", close);
  });

  const demoTriggers = document.querySelectorAll('a[href="#demo"]');
  demoTriggers.forEach((trigger) => {
    trigger.addEventListener("click", (event) => {
      event.preventDefault();
      open();
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modal.classList.contains("is-open")) {
      close();
    }
  });

  document.addEventListener("demo-modal:open", open);
  document.addEventListener("demo-modal:close", close);
}

function initFloatingCta() {
  const target = document.querySelector(".hero-nav__cta--header");
  const floating = document.querySelector(".floating-cta");
  if (!(target instanceof HTMLElement) || !(floating instanceof HTMLElement)) return;

  floating.classList.remove("is-visible");

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        floating.classList.toggle("is-visible", !entry.isIntersecting);
      });
    },
    { threshold: 0 }
  );

  observer.observe(target);
}

initFeaturesList();
initFloatingCta();
initDemoModal();
