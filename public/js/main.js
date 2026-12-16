(function () {
  "use strict";
  var cfg = window.TM_CONFIG || {};
  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- Toast ---------- */
  var toastEl = document.querySelector("[data-toast]");
  var toastTimer;
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove("is-visible"); }, 2600);
  }
  window.tmToast = toast;

  /* ---------- Nav background on scroll + sticky mobile CTA ---------- */
  var nav = document.querySelector("[data-nav]");
  var sticky = document.querySelector("[data-sticky-cta]");
  var hero = document.querySelector(".hero");
  var finalSection = document.querySelector(".final");
  function onScroll() {
    var y = window.scrollY;
    if (nav) nav.classList.toggle("is-scrolled", y > 20);
    if (sticky && hero) {
      var pastHero = y > hero.offsetHeight * 0.8;
      var atEnd = finalSection && finalSection.getBoundingClientRect().top < window.innerHeight * 0.9;
      sticky.classList.toggle("is-visible", pastHero && !atEnd);
    }
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  /* ---------- Reveal on scroll ---------- */
  var reveals = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && !reduceMotion) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { e.target.classList.add("is-visible"); io.unobserve(e.target); }
      });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.12 });
    reveals.forEach(function (el, i) {
      el.style.transitionDelay = (el.parentElement && el.parentElement.children.length > 1)
        ? Math.min(Array.prototype.indexOf.call(el.parentElement.children, el), 4) * 70 + "ms" : "0ms";
      io.observe(el);
    });
  } else {
    reveals.forEach(function (el) { el.classList.add("is-visible"); });
  }

  /* ---------- Lazy-play muted loop videos only when visible ---------- */
  var loops = document.querySelectorAll("video[autoplay][muted]");
  if ("IntersectionObserver" in window) {
    var vio = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        var v = e.target;
        if (e.isIntersecting && !reduceMotion) { var p = v.play(); if (p && p.catch) p.catch(function () {}); }
        else v.pause();
      });
    }, { threshold: 0.2 });
    loops.forEach(function (v) { if (reduceMotion) v.removeAttribute("autoplay"); vio.observe(v); });
  }

  /* ---------- Founding counter (only if a real number is configured) ---------- */
  var counter = document.querySelector("[data-counter]");
  if (counter && typeof cfg.spotsClaimed === "number" && cfg.spotsClaimed >= 0) {
    var total = cfg.foundingSpots || 1000;
    var claimed = Math.min(cfg.spotsClaimed, total);
    counter.hidden = false;
    counter.querySelector("[data-counter-claimed]").textContent = claimed.toLocaleString();
    counter.querySelector("[data-counter-left]").textContent = (total - claimed).toLocaleString() + " left";
    var bar = counter.querySelector("[data-counter-bar]");
    requestAnimationFrame(function () { setTimeout(function () { bar.style.width = (claimed / total) * 100 + "%"; }, 200); });
  }

  /* ---------- Generic modal helper ---------- */
  var openModals = [];
  function makeModal(modal, opts) {
    opts = opts || {};
    var lastFocus = null;
    function open(trigger) {
      if (modal.classList.contains("is-open")) return;
      openModals.forEach(function (m) { m.close(true); });
      lastFocus = trigger || document.activeElement;
      modal.classList.add("is-open");
      modal.setAttribute("aria-hidden", "false");
      document.body.classList.add("modal-open");
      openModals.push(api);
      if (opts.onOpen) opts.onOpen();
      requestAnimationFrame(function () {
        var f = modal.querySelector(opts.focus || "button, input");
        if (f) f.focus({ preventScroll: true });
      });
    }
    function close(silent) {
      if (!modal.classList.contains("is-open")) return;
      modal.classList.remove("is-open");
      modal.setAttribute("aria-hidden", "true");
      openModals = openModals.filter(function (m) { return m !== api; });
      if (!openModals.length) document.body.classList.remove("modal-open");
      if (opts.onClose) opts.onClose();
      if (!silent && lastFocus && lastFocus.focus) { try { lastFocus.focus({ preventScroll: true }); } catch (e) {} }
    }
    // Basic focus trap
    modal.addEventListener("keydown", function (e) {
      if (e.key !== "Tab") return;
      var f = Array.prototype.filter.call(
        modal.querySelectorAll("a[href], button:not([disabled]), input:not([tabindex='-1']), video[controls]"),
        function (el) { return el.offsetParent !== null; }
      );
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    var api = { open: open, close: close, el: modal };
    return api;
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && openModals.length) openModals[openModals.length - 1].close();
  });
  window.tmMakeModal = makeModal;

  /* ---------- Demo video modal ---------- */
  var demoEl = document.querySelector("[data-demo-modal]");
  if (demoEl) {
    var demoVideo = demoEl.querySelector("[data-demo-video]");
    var demo = makeModal(demoEl, {
      focus: ".modal__close",
      onOpen: function () {
        if (demoVideo) { demoVideo.currentTime = 0; var p = demoVideo.play(); if (p && p.catch) p.catch(function () {}); }
        track("demo_open");
      },
      onClose: function () { if (demoVideo) demoVideo.pause(); },
    });
    document.querySelectorAll("[data-demo-open]").forEach(function (b) {
      b.addEventListener("click", function (e) { e.preventDefault(); demo.open(b); });
    });
    demoEl.querySelectorAll("[data-demo-close]").forEach(function (b) {
      b.addEventListener("click", function () { demo.close(); });
    });
    if (location.hash === "#demo") demo.open();
  }

  /* ---------- Share / copy link ---------- */
  var shareUrl = cfg.shareUrl || location.origin + location.pathname;
  function copyLink() {
    var done = function () { toast("Link copied. Paste it anywhere."); };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(shareUrl).then(done, function () { window.prompt("Copy this link:", shareUrl); });
    } else {
      window.prompt("Copy this link:", shareUrl);
    }
    track("share_copy");
  }
  document.querySelectorAll("[data-share]").forEach(function (b) {
    b.addEventListener("click", function () {
      if (navigator.share) {
        navigator.share({ title: "TogetherMore", text: cfg.shareText || "", url: shareUrl })
          .then(function () { track("share_native"); }, function () {});
      } else {
        copyLink();
      }
    });
  });
  document.querySelectorAll("[data-copy-link]").forEach(function (b) { b.addEventListener("click", copyLink); });

  /* ---------- Analytics hook (no-op unless a tracker is present) ---------- */
  function track(name, props) {
    try {
      if (window.gtag) window.gtag("event", name, props || {});
      if (window.plausible) window.plausible(name, { props: props || {} });
      if (window.dataLayer) window.dataLayer.push(Object.assign({ event: name }, props || {}));
    } catch (e) {}
  }
  window.tmTrack = track;

  /* ---------- Footer year ---------- */
  var year = document.querySelector("[data-year]");
  if (year) year.textContent = new Date().getFullYear();
})();
