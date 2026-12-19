/*
 * Waitlist form, in two steps:
 *   1. Who it's for (careName, careAge, and "How much help do they need day to day?").
 *   2. You (name, email), personalised with their name.
 * It sends one request at the end to this site's own POST /api/waitlist (waitlist.mjs saves it to the database):
 *   { name, email, careName, careAge, help (a-little|some|a-lot), website (honeypot), openedAt, source, attribution }
 * `source` is the button that opened the form; `attribution` holds the visit's utm_* tags, referrer and landing page.
 * Expects { success: true, id } on success, or { success: false, error?, fields?: { [name]: message } }.
 * Buttons with data-intent="founding" (every main button) use the founding-member wording and end with the founding
 * price and "we'll email you a secure link to pay your first month" (there's no payment on this site); `source` tells
 * founding signups apart. No button uses data-intent="waitlist" now (every signup is the founding member beta); its wording is kept for old links.
 */
(function () {
  "use strict";
  var cfg = window.TM_CONFIG || {};
  var modalEl = document.querySelector("[data-waitlist-modal]");
  if (!modalEl || !window.tmMakeModal) return;

  var form = modalEl.querySelector("[data-waitlist-form]");
  var body = modalEl.querySelector("[data-waitlist-body]");
  var success = modalEl.querySelector("[data-waitlist-success]");
  var successEmails = modalEl.querySelectorAll("[data-waitlist-success-email]");
  var successTitle = modalEl.querySelector("[data-success-title]");
  var submitBtn = form.querySelector('[type="submit"]');
  var submitError = form.querySelector("[data-waitlist-submit-error]");
  var notice = modalEl.querySelector("[data-waitlist-notice]");
  var noticeSuffix = modalEl.querySelector("[data-waitlist-notice-email-suffix]");
  var noticeDismiss = modalEl.querySelector("[data-waitlist-notice-dismiss]");
  var steps = form.querySelectorAll("[data-step]");
  var stepNum = modalEl.querySelector("[data-step-num]");
  var stepper = modalEl.querySelector("[data-stepper]");
  var progress = modalEl.querySelector("[data-progress]");
  var careNameOut = modalEl.querySelector("[data-care-name]");
  var shareBox = modalEl.querySelector("[data-success-share]");
  var step2Title = modalEl.querySelector("[data-step2-title]");
  var endpoint = cfg.waitlistEndpoint || form.dataset.waitlistEndpoint;
  var STORAGE_KEY = "togethermore_waitlist_submitted"; // same key as the current site
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var STEP_FIELDS = { 1: ["careName", "careAge", "help"], 2: ["name", "email"] };
  var HELP_OPTIONS = ["a-little", "some", "a-lot"];
  var attribution = readAttribution();
  var openedAt = 0;
  var inFlight = false;
  var source = "direct";
  var intent = "founding"; // "waitlist" only from a button with data-intent="waitlist" (none on the page now)
  var currentStep = 1;
  var track = window.tmTrack || function () {};
  var ctaSource = window.tmCtaSource || function () { return "direct"; };

  var modal = window.tmMakeModal(modalEl, {
    focus: "input[name='careName']",
    onOpen: function (trigger) {
      resetForm();
      showPriorNotice();
      openedAt = Date.now();
      source = ctaSource(trigger);
      intent = trigger && trigger.getAttribute && trigger.getAttribute("data-intent") === "waitlist" ? "waitlist" : "founding";
      modalEl.classList.toggle("is-founding-intent", intent === "founding");
      showStep(1, { focus: false });
      track("waitlist_open", { source: source, intent: intent });
    },
  });

  document.querySelectorAll('[data-waitlist-open], a[href="#waitlist"]').forEach(function (t) {
    t.addEventListener("click", function (e) { e.preventDefault(); modal.open(t); });
  });
  modalEl.querySelectorAll("[data-waitlist-close]").forEach(function (b) {
    b.addEventListener("click", function () { modal.close(); });
  });
  if (location.hash === "#waitlist") modal.open();

  /* ---------- Where the visit came from (first page of this visit; kept for the tab's lifetime) ---------- */
  function readAttribution() {
    var KEY = "togethermore_attribution";
    try { var saved = JSON.parse(sessionStorage.getItem(KEY) || "null"); if (saved) return saved; } catch (e) {}
    var a = {};
    var params = new URLSearchParams(location.search);
    ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach(function (k) {
      var v = params.get(k);
      if (v) a[k] = v.slice(0, 200);
    });
    if (document.referrer && document.referrer.indexOf(location.origin) !== 0) a.referrer = document.referrer.slice(0, 500);
    a.landingPage = (location.pathname + location.search).slice(0, 500);
    try { sessionStorage.setItem(KEY, JSON.stringify(a)); } catch (e) {}
    return a;
  }

  /* ---------- Prior submission notice ---------- */
  function readPrior() {
    try { var raw = localStorage.getItem(STORAGE_KEY); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }
  function savePrior(email) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ email: email, at: Date.now() })); } catch (e) {}
  }
  function showPriorNotice() {
    var prior = readPrior();
    if (!notice) return;
    notice.hidden = !prior;
    if (prior && noticeSuffix) noticeSuffix.textContent = prior.email ? " as " + prior.email : "";
  }
  if (noticeDismiss) noticeDismiss.addEventListener("click", function () {
    notice.hidden = true;
    form.querySelector("input[name='careName']").focus();
  });

  /* ---------- Steps ---------- */
  function showStep(n, opts) {
    opts = opts || {};
    currentStep = n;
    steps.forEach(function (s) { s.hidden = String(s.dataset.step) !== String(n); });
    if (stepNum) stepNum.textContent = n;
    if (stepper) stepper.hidden = false;
    if (progress) progress.style.width = Math.round((n / 2) * 100) + "%";
    if (n === 2 && notice) notice.hidden = true;
    if (opts.focus === false) return;
    requestAnimationFrame(function () {
      var target = n === 1 ? form.querySelector("input[name='careName']") : form.querySelector("input[name='name']");
      if (target) target.focus({ preventScroll: true });
    });
  }

  form.querySelector("[data-next]").addEventListener("click", goNext);
  form.querySelector("[data-back]").addEventListener("click", function () {
    if (inFlight) return;
    showStep(1);
  });
  // Enter in a step-1 field moves on rather than submitting the hidden step.
  form.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && currentStep === 1 && e.target.tagName === "INPUT") {
      e.preventDefault();
      goNext();
    }
  });

  function goNext() {
    var data = readData();
    var errors = pick(validate(data), STEP_FIELDS[1]);
    clearErrors(STEP_FIELDS[1]);
    var names = Object.keys(errors);
    if (names.length) {
      names.forEach(function (n) { showError(n, errors[n]); });
      focusField(names[0]);
      return;
    }
    if (careNameOut) careNameOut.textContent = possessive(data.careName);
    track("waitlist_step2", { source: source, help: data.help });
    showStep(2);
  }

  function firstName(s) { return String(s || "").trim().split(/\s+/)[0] || ""; }
  function possessive(s) { var f = firstName(s); return f ? f + "'s" : "their"; }
  function pick(obj, keys) {
    var out = {};
    keys.forEach(function (k) { if (obj[k]) out[k] = obj[k]; });
    return out;
  }
  function stepOf(field) { return STEP_FIELDS[1].indexOf(field) !== -1 ? 1 : 2; }

  /* ---------- Errors ---------- */
  function fieldEl(name) {
    if (name === "help") return form.querySelector(".choices");
    return form.querySelector('[name="' + name + '"]');
  }
  function showError(name, msg) {
    var target = form.querySelector('[data-error-for="' + name + '"]');
    if (target) target.textContent = msg || "";
    var el = fieldEl(name);
    if (el) {
      el.classList.toggle("is-invalid", !!msg);
      if (msg) el.setAttribute("aria-invalid", "true"); else el.removeAttribute("aria-invalid");
    }
  }
  function clearErrors(names) {
    (names || STEP_FIELDS[1].concat(STEP_FIELDS[2])).forEach(function (n) { showError(n, ""); });
    if (submitError) submitError.textContent = "";
  }
  function focusField(name) {
    var el = name === "help" ? form.querySelector('[name="help"]') : fieldEl(name);
    if (el) el.focus();
  }
  function setLoading(on) {
    inFlight = on;
    submitBtn.disabled = on;
    submitBtn.classList.toggle("is-loading", on);
  }
  function resetForm() {
    form.reset();
    clearErrors();
    body.hidden = false;
    success.hidden = true;
    if (shareBox) shareBox.hidden = false;
    setLoading(false);
    if (careNameOut) careNameOut.textContent = "their";
    showStep(1, { focus: false });
  }

  form.querySelectorAll("[data-waitlist-input]").forEach(function (input) {
    var clear = function () { showError(input.name, ""); };
    input.addEventListener("input", clear);
    input.addEventListener("change", clear);
  });

  /* ---------- Validation ---------- */
  function readData() {
    var fd = new FormData(form);
    return {
      name: String(fd.get("name") || "").trim(),
      email: String(fd.get("email") || "").trim(),
      careName: String(fd.get("careName") || "").trim(),
      careAge: String(fd.get("careAge") || "").trim(),
      help: String(fd.get("help") || ""),
      website: String(fd.get("website") || ""),
      openedAt: openedAt,
    };
  }
  function validate(d) {
    var errors = {};
    if (!d.name || d.name.length < 2) errors.name = "Please enter your name.";
    if (!d.email) errors.email = "Please enter your email.";
    else if (!EMAIL_RE.test(d.email)) errors.email = "Please enter a valid email address.";
    if (!d.careName || d.careName.length < 2) errors.careName = "Please enter their name.";
    if (d.careAge === "") errors.careAge = "Enter their age.";
    else {
      var age = Number(d.careAge);
      if (!Number.isInteger(age) || age < 0 || age > 120) errors.careAge = "Enter 0–120.";
    }
    if (HELP_OPTIONS.indexOf(d.help) === -1) errors.help = "Please choose one.";
    return errors;
  }

  // Show errors on whichever step holds the first problem field.
  function showErrors(errors) {
    var names = Object.keys(errors);
    if (!names.length) return false;
    var first = names.filter(function (n) { return stepOf(n) === 1; })[0] || names[0];
    var target = stepOf(first);
    if (target !== currentStep) showStep(target, { focus: false });
    names.forEach(function (n) { showError(n, String(errors[n])); });
    focusField(first);
    return true;
  }

  function toPayload(d) {
    return {
      name: d.name,
      email: d.email,
      careName: d.careName,
      careAge: d.careAge,
      help: d.help,
      website: d.website,
      openedAt: d.openedAt,
      source: source,
      attribution: attribution,
    };
  }

  /* ---------- Submit ---------- */
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (inFlight) return;
    if (currentStep === 1) { goNext(); return; }
    clearErrors();

    var data = readData();
    if (showErrors(validate(data))) return;

    setLoading(true);
    var ok = false;
    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(toPayload(data)),
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (json) { return { res: res, json: json }; });
      })
      .then(function (r) {
        if (!r.res.ok || !r.json.success) {
          if (!(r.json.fields && typeof r.json.fields === "object" && showErrors(r.json.fields)) && submitError) {
            submitError.textContent = r.json.error || "Something went wrong. Please try again.";
          }
          track("waitlist_error", { source: source });
          return;
        }
        ok = true;
        savePrior(data.email);
        successEmails.forEach(function (el) { el.textContent = data.email; });
        var you = firstName(data.name);
        var title = intent === "founding" ? "Thank you" : "You're signed up for the beta";
        if (successTitle) successTitle.textContent = you ? title + ", " + you + "." : title + ".";
        body.hidden = true;
        success.hidden = false;
        if (progress) progress.style.width = "100%";
        if (successTitle) successTitle.focus({ preventScroll: true });
        track("waitlist_submit", { source: source, intent: intent, help: data.help });
      })
      .catch(function () {
        if (submitError) submitError.textContent = "Network error. Please check your connection and try again.";
      })
      .then(function () {
        if (ok) { inFlight = false; submitBtn.classList.remove("is-loading"); return; }
        submitBtn.classList.remove("is-loading");
        setTimeout(function () { setLoading(false); }, 1500);
      });
  });

  // Keep step 2's heading in sync if they go back and change the name.
  if (step2Title) form.querySelector("input[name='careName']").addEventListener("input", function (e) {
    if (careNameOut) careNameOut.textContent = possessive(e.target.value);
  });
})();
