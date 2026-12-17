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

  /* ---------- Live site settings: signup count and beta pricing (from /api/site, edited in /admin) ---------- */
  // window.tmSite resolves to the settings, or null when the server can't say (the static page still works).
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
  if (typeof cfg.spotsClaimed === "number" && cfg.spotsClaimed >= 0) showCounter(cfg.spotsClaimed);

  window.tmSite = !window.fetch ? Promise.resolve(null) : fetch("/api/site")
    .then(function (r) { return r.json().catch(function () { return null; }).then(function (d) { return r.ok ? d : null; }); })
    .catch(function () { return null; });

  // Founding mode (html.is-founding, the page's default): every button leads with the founding-member offer (the
  // regular price struck through, the founding price, "or join the waitlist"). It's turned off when /admin closes the
  // beta or every founding spot is taken; then the page offers the waitlist only. ?preview=founding keeps it on.
  var previewFounding = /[?&]preview=founding\b/.test(location.search);
  window.tmFounding = function () { return document.documentElement.classList.contains("is-founding"); };

  window.tmSite.then(function (site) {
    var founding = previewFounding || !site || Boolean(site.foundingOpen);
    var spots = (site && site.foundingSpots) || cfg.foundingSpots || 1000;
    document.querySelectorAll("[data-spots]").forEach(function (el) { el.textContent = spots.toLocaleString(); });
    if (site) {
      var threshold = site.showCountFrom || 0;
      // Social proof: the real number of waitlist signups, hidden until it reaches the admin's threshold. Never made up.
      if (proof && typeof site.count === "number" && site.count >= threshold) {
        proof.querySelector("[data-proof-count]").textContent = site.count.toLocaleString();
        proof.hidden = false;
      }
      // The founding counter counts paid founding members while the offer is open or once every spot is taken,
      // and waitlist signups otherwise (then the founding 1,000 are simply the first 1,000 families on the list).
      if (cfg.spotsClaimed === "auto") {
        var members = (founding || site.spotsFull) && typeof site.foundingMembers === "number";
        var claimed = members ? site.foundingMembers : site.count;
        var kind = counter && counter.querySelector("[data-counter-kind]");
        if (kind) kind.textContent = members ? "founding " : "";
        if (typeof claimed === "number" && claimed >= threshold) showCounter(claimed, spots);
      }
    }
    var faq = document.querySelector("[data-faq-cost]");
    var faqStart = document.querySelector("[data-faq-start]");
    if (!founding) {
      document.documentElement.classList.remove("is-founding");
      if (faq) faq.textContent = "Join the waitlist and we'll email you as soon as your spot opens, with our best price for founding families.";
      if (faqStart) faqStart.textContent = "We're opening to families in stages. Join the waitlist and we'll email you as soon as your spot opens.";
      return;
    }
    if (!site || !site.terms) return; // no server: the page's own default prices stay
    var t = site.terms;
    var cap = function (x) { return x ? x.charAt(0).toUpperCase() + x.slice(1) : x; };
    var values = { locked: t.locked, regular: t.regular, first: t.first, lock: t.lock, "lock-cap": t.lockCap || cap(t.lock), headline: t.headline, terms: t.terms, free: t.free, "free-cap": cap(t.free) };
    // Free months for founding members ("3 months free"): everything that mentions them hides when there are none.
    document.querySelectorAll("[data-free-show]").forEach(function (el) { el.hidden = !t.freeMonths; });
    document.querySelectorAll("[data-price]").forEach(function (el) {
      var key = el.getAttribute("data-price");
      if (key === "save") el.textContent = t.save || ""; // empty when there's no saving to show
      else if (values[key]) el.textContent = values[key];
    });
    if (faq) faq.textContent = t.terms + " Not ready yet? Join the waitlist and decide later."; // the terms already start with "Founding member price:"
    if (faqStart) faqStart.textContent = "The beta opens soon, and founding members get in first: we're letting families in over the next 30 days. Your membership starts the day you join" + (t.freeMonths ? ", and with " + t.free + " after your first month, your next payment is " + t.nextIn : "") + ". We'll email you as soon as you're in.";
  });

  if (/[?&]checkout=cancelled/.test(location.search)) {
    setTimeout(function () { toast("No problem. You're still on the waitlist."); }, 600);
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
        modal.querySelectorAll("a[href], button:not([disabled]), input:not([tabindex='-1'])"),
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
