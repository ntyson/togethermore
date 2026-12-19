(function () {
  "use strict";
  var cfg = window.TM_CONFIG || {};
  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- Analytics hook (no-op unless a tracker is present) ---------- */
  function track(name, props) {
    try {
      if (window.gtag) window.gtag("event", name, props || {});
      if (window.plausible) window.plausible(name, { props: props || {} });
      if (window.dataLayer) window.dataLayer.push(Object.assign({ event: name }, props || {}));
    } catch (e) {}
  }
  window.tmTrack = track;
  // Which button opened the form ("hero", "founding", "sticky", ...), so we can see which buttons convert.
  window.tmCtaSource = function (el) {
    return (el && el.getAttribute && el.getAttribute("data-cta")) || "direct";
  };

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

  /* ---------- Nav background on scroll + sticky mobile button ---------- */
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
    reveals.forEach(function (el) {
      el.style.transitionDelay = (el.parentElement && el.parentElement.children.length > 1)
        ? Math.min(Array.prototype.indexOf.call(el.parentElement.children, el), 4) * 70 + "ms" : "0ms";
      io.observe(el);
    });
  } else {
    reveals.forEach(function (el) { el.classList.add("is-visible"); });
  }

  /* ---------- Play muted loop videos only while visible ---------- */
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

  /* ---------- Live signup count (GET /api/waitlist/count) ---------- */
  // Social proof: the real number of waitlist signups, never made up. Both the "Join N families" line and the founding
  // counter stay hidden until the count reaches cfg.showCountFrom. Without a server the page simply leaves them hidden.
  var counter = document.querySelector("[data-counter]");
  var proof = document.querySelector("[data-proof]");
  function showCounter(n, total) {
    if (!counter) return;
    total = total || cfg.foundingSpots || 1000;
    var claimed = Math.min(n, total);
    counter.hidden = false;
    counter.querySelector("[data-counter-claimed]").textContent = claimed.toLocaleString();
    counter.querySelector("[data-counter-left]").textContent = (total - claimed).toLocaleString() + " left";
    var bar = counter.querySelector("[data-counter-bar]");
    requestAnimationFrame(function () { setTimeout(function () { bar.style.width = (claimed / total) * 100 + "%"; }, 200); });
  }
  var threshold = cfg.showCountFrom || 0;
  if (typeof cfg.spotsClaimed === "number" && cfg.spotsClaimed >= 0) showCounter(cfg.spotsClaimed);
  else if ((proof || cfg.spotsClaimed === "auto") && window.fetch) {
    fetch("/api/waitlist/count")
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || typeof d.count !== "number") return;
        var count = d.count + (cfg.countBaseline || 0);
        if (count < threshold) return;
        if (proof) {
          proof.querySelector("[data-proof-count]").textContent = count.toLocaleString();
          proof.hidden = false;
        }
        if (cfg.spotsClaimed === "auto") showCounter(count);
      })
      .catch(function () {});
  }

  /* ---------- Modal helper (used by the waitlist form) ---------- */
  var openModals = [];
  function makeModal(modal, opts) {
    opts = opts || {};
    var lastFocus = null;
    function open(trigger) {
      if (modal.classList.contains("is-open")) return;
      lastFocus = trigger || document.activeElement;
      modal.classList.add("is-open");
      modal.setAttribute("aria-hidden", "false");
      document.body.classList.add("modal-open");
      openModals.push(api);
      if (opts.onOpen) opts.onOpen(trigger);
      requestAnimationFrame(function () {
        var f = modal.querySelector(opts.focus || "button, input");
        if (f) f.focus({ preventScroll: true });
      });
    }
    function close() {
      if (!modal.classList.contains("is-open")) return;
      modal.classList.remove("is-open");
      modal.setAttribute("aria-hidden", "true");
      openModals = openModals.filter(function (m) { return m !== api; });
      if (!openModals.length) document.body.classList.remove("modal-open");
      if (opts.onClose) opts.onClose();
      if (lastFocus && lastFocus.focus) { try { lastFocus.focus({ preventScroll: true }); } catch (e) {} }
    }
    // Keep keyboard focus inside the open dialog
    modal.addEventListener("keydown", function (e) {
      if (e.key !== "Tab") return;
      var f = Array.prototype.filter.call(
        modal.querySelectorAll("a[href], button:not([disabled]), input:not([tabindex='-1']), textarea"),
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

  /* ---------- Share / copy link ---------- */
  var shareUrl = cfg.shareUrl || location.origin + location.pathname;
  var shareText = cfg.shareText || "";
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
        navigator.share({ title: "TogetherMore", text: shareText, url: shareUrl })
          .then(function () { track("share_native"); }, function () {});
      } else {
        copyLink();
      }
    });
  });
  document.querySelectorAll("[data-copy-link]").forEach(function (b) { b.addEventListener("click", copyLink); });

  // Direct share links: families plan together in group chats, texts and email threads.
  var msg = shareText ? shareText + " " + shareUrl : shareUrl;
  var shareHrefs = {
    whatsapp: "https://wa.me/?text=" + encodeURIComponent(msg),
    sms: "sms:?&body=" + encodeURIComponent(msg),
    email: "mailto:?subject=" + encodeURIComponent(cfg.shareEmailSubject || "Thought you'd like this") +
      "&body=" + encodeURIComponent(msg),
  };
  document.querySelectorAll("[data-share-link]").forEach(function (a) {
    var kind = a.getAttribute("data-share-link");
    if (shareHrefs[kind]) a.setAttribute("href", shareHrefs[kind]);
    a.addEventListener("click", function () { track("share_" + kind); });
  });

  /* ---------- Footer year ---------- */
  var year = document.querySelector("[data-year]");
  if (year) year.textContent = new Date().getFullYear();
})();
