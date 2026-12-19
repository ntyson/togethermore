const { gsap, ScrollTrigger } = window;

if (!gsap || !ScrollTrigger) {
  console.warn("[animations] GSAP / ScrollTrigger not loaded — skipping animations.");
} else {
  gsap.registerPlugin(ScrollTrigger);
}

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const DESKTOP_MQ = "(min-width: 901px)";

function initHeroMotion() {
  const hero = document.querySelector(".hero");
  if (!hero) return;

  if (reduceMotion) {
    return;
  }

  const easeOut = "power2.out";

  const loadTl = gsap.timeline({
    defaults: { ease: easeOut },
  });

  loadTl.from(".hero__bg", { autoAlpha: 0, duration: 0.32, ease: "power1.out" }, 0);
  loadTl.from(".hero-nav__brand", { y: 16, autoAlpha: 0, duration: 0.55 }, 0);
  loadTl.from(
    ".hero-nav__link",
    { y: 12, autoAlpha: 0, stagger: 0.06, duration: 0.45 },
    0.12
  );
  loadTl.from(".hero-nav__cta--header", { y: 14, autoAlpha: 0, duration: 0.5 }, 0.2);
  loadTl.from(".hero__headline-line", { y: 32, autoAlpha: 0, stagger: 0.12, duration: 0.72 }, 0.18);
  loadTl.from(
    ".hero-stats__item",
    {
      x: -32,
      autoAlpha: 0,
      duration: 0.5,
      stagger: 0.09,
      ease: "power2.out",
      clearProps: "transform,opacity,visibility",
    },
    0.5
  );
  loadTl.from(
    ".hero__media-stage",
    { y: 40, autoAlpha: 0, scale: 0.94, duration: 0.88, ease: "power3.out" },
    0.26
  );

  const mm = gsap.matchMedia();

  mm.add(DESKTOP_MQ, () => {
    gsap.to(".hero__bg", {
      yPercent: 14,
      scale: 1.05,
      transformOrigin: "50% 0%",
      ease: "none",
      scrollTrigger: {
        trigger: ".hero",
        start: "top top",
        end: "bottom top",
        scrub: 0.65,
      },
    });

    gsap.to(".hero__headline", {
      y: -36,
      ease: "none",
      scrollTrigger: {
        trigger: ".hero",
        start: "top bottom",
        end: "bottom top",
        scrub: 0.5,
      },
    });

    gsap.to(".hero-stats", {
      y: -18,
      ease: "none",
      scrollTrigger: {
        trigger: ".hero",
        start: "top bottom",
        end: "bottom top",
        scrub: 0.45,
      },
    });

    const onRefresh = () => ScrollTrigger.refresh();
    window.addEventListener("load", onRefresh, { once: true });
    window.addEventListener("resize", onRefresh);
  });
}

function initFeaturesScroll() {
  const features = document.querySelector(".features");
  const blocks = [...document.querySelectorAll(".features__block")];
  if (!features || blocks.length < 2) return;

  const buttons = blocks.map((block) => block.querySelector("[data-feature-item]"));
  if (buttons.some((btn) => !(btn instanceof HTMLElement))) return;

  const mm = gsap.matchMedia();

  mm.add(DESKTOP_MQ, () => {
    const total = buttons.length;
    // ~200px of scroll per step, starting only once the user has landed on
    // the section (its top reached the viewport top).
    const STEP_PX = 200;
    const totalScroll = STEP_PX * total;
    let lastIdx = -1;

    const setIndex = (idx) => {
      const clamped = Math.min(total - 1, Math.max(0, idx));
      if (clamped !== lastIdx) {
        lastIdx = clamped;
        buttons[clamped].click();
      }
    };

    // Pin the section while the user scrolls through every item, so they stay
    // on the same view until the ladder has finished. Dummy tween + scrub
    // guarantees onUpdate fires continuously across the pinned range.
    gsap.to({}, {
      duration: 1,
      ease: "none",
      scrollTrigger: {
        trigger: features,
        start: "top top",
        end: `+=${totalScroll}`,
        pin: true,
        pinSpacing: true,
        anticipatePin: 1,
        scrub: true,
        invalidateOnRefresh: true,
        onUpdate: (self) => {
          setIndex(Math.floor(self.progress * total));
        },
        onLeaveBack: () => setIndex(0),
        onLeave: () => setIndex(total - 1),
      },
    });
  });
}

function initFeaturesReveal() {
  if (reduceMotion) return;

  const features = document.querySelector(".features");
  if (!features) return;

  const mm = gsap.matchMedia();

  mm.add(DESKTOP_MQ, () => {
    gsap.from(".features__title", {
      y: 22,
      autoAlpha: 0,
      duration: 0.7,
      ease: "power2.out",
      scrollTrigger: { trigger: features, start: "top 78%" },
      clearProps: "transform,opacity,visibility",
    });

    gsap.utils.toArray(".features__item").forEach((item) => {
      gsap.from(item, {
        y: 18,
        autoAlpha: 0,
        duration: 0.6,
        ease: "power2.out",
        scrollTrigger: { trigger: item, start: "top 90%" },
        clearProps: "opacity,visibility,transform",
      });
    });

    gsap.from(".features__media--desktop", {
      y: 24,
      autoAlpha: 0,
      scale: 0.98,
      duration: 0.85,
      ease: "power3.out",
      scrollTrigger: { trigger: ".features__row", start: "top 78%" },
      clearProps: "transform,opacity,visibility",
    });
  });
}

function initOnboardReveal() {
  if (reduceMotion) return;

  const onboard = document.querySelector(".onboard");
  if (!onboard) return;

  const mm = gsap.matchMedia();

  mm.add(DESKTOP_MQ, () => {
    const tl = gsap.timeline({
      scrollTrigger: { trigger: onboard, start: "top 78%" },
      defaults: { ease: "power2.out" },
    });

    tl.from(".onboard__eyebrow", { y: 10, autoAlpha: 0, duration: 0.45 });
    tl.from(".onboard__title", { y: 22, autoAlpha: 0, duration: 0.65 }, "-=0.25");
    tl.from(
      ".onboard__alex, .onboard__videos",
      { y: 18, autoAlpha: 0, scale: 0.96, duration: 0.7, ease: "power3.out" },
      "-=0.32"
    );
    tl.from(".onboard__lede", { y: 16, autoAlpha: 0, duration: 0.55 }, "-=0.4");
    tl.from(
      ".onboard__flow-node",
      { y: 12, autoAlpha: 0, duration: 0.5, stagger: 0.08 },
      "-=0.18"
    );
    tl.from(
      ".onboard__flow-line",
      { scaleX: 0, autoAlpha: 0, duration: 0.45, stagger: 0.08 },
      "-=0.32"
    );
    tl.from(
      ".onboard__flow-stem",
      { scaleY: 0, autoAlpha: 0, duration: 0.55, ease: "power2.inOut" },
      "-=0.1"
    );
    tl.from(".onboard__flow-result", { y: 14, autoAlpha: 0, duration: 0.6 }, "-=0.2");
    tl.from(".onboard__note", { y: 10, autoAlpha: 0, duration: 0.45 }, "-=0.25");
  });
}

function initAlexTypewriter() {
  const typed = document.querySelector(".onboard__alex-bubble-typed");
  const bubble = document.querySelector(".onboard__alex-bubble");
  const caret = document.querySelector(".onboard__alex-bubble-caret");
  if (!typed || !bubble) return;

  const fullText = (typed.dataset.text || typed.textContent || "").trim();
  if (!fullText) return;

  if (reduceMotion) {
    typed.textContent = fullText;
    return;
  }

  typed.textContent = "";

  let played = false;
  const startTyping = () => {
    if (played) return;
    played = true;

    const isDesktop = window.matchMedia(DESKTOP_MQ).matches;
    const initialDelay = isDesktop ? 450 : 250;

    let i = 0;
    const tick = () => {
      const ch = fullText[i];
      typed.textContent = fullText.slice(0, i + 1);
      i++;
      if (i < fullText.length) {
        let delay = 28 + Math.random() * 32;
        if (ch === "?" || ch === ".") delay += 220;
        else if (ch === ",") delay += 120;
        setTimeout(tick, delay);
      } else if (caret) {
        setTimeout(() => caret.classList.add("is-done"), 1400);
      }
    };
    setTimeout(tick, initialDelay);
  };

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          startTyping();
          observer.disconnect();
        }
      });
    },
    { threshold: 0.45, rootMargin: "0px 0px -8% 0px" }
  );

  observer.observe(bubble);
}

function initFooterReveal() {
  if (reduceMotion) return;

  const footer = document.querySelector(".footer");
  if (!footer) return;

  const mm = gsap.matchMedia();

  mm.add(DESKTOP_MQ, () => {
    const tl = gsap.timeline({
      scrollTrigger: { trigger: footer, start: "top 82%" },
      defaults: { ease: "power2.out" },
    });

    tl.from(".footer__title", { y: 22, autoAlpha: 0, duration: 0.65 });
    tl.from(".footer__subtitle", { y: 16, autoAlpha: 0, duration: 0.5 }, "-=0.35");
    tl.from(".footer__btn", { y: 14, autoAlpha: 0, duration: 0.5 }, "-=0.25");
    tl.from(".footer__copy", { y: 10, autoAlpha: 0, duration: 0.45 }, "-=0.2");
  });
}

function init() {
  initHeroMotion();
  initFeaturesReveal();
  initFeaturesScroll();
  initOnboardReveal();
  initAlexTypewriter();
  initFooterReveal();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
