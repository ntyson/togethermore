/*
 * Waitlist form, in two steps:
 *   1. Who it's for (careName, careAge, and "How much help do they need day to day?").
 *   2. You (name, email), personalised with their name.
 * It sends one request at the end, with the JSON payload the waitlist API expects:
 *   { name, email, careName, careAge, dementia, website (honeypot), openedAt }
 * The API still requires a `dementia` value of early|middle|severe. The site never shows that word: the "help"
 * answer is sent in that field (A little → early, Some → middle, A lot → severe). See HELP_TO_API below.
 * Expects { success: true } on success, or { success: false, error?, fields?: { [name]: message } }.
 */
(function () {
  "use strict";
  var cfg = window.TM_CONFIG || {};
  var modalEl = document.querySelector("[data-waitlist-modal]");
  if (!modalEl || !window.tmMakeModal) return;

  var form = modalEl.querySelector("[data-waitlist-form]");
  var body = modalEl.querySelector("[data-waitlist-body]");
  var success = modalEl.querySelector("[data-waitlist-success]");
  var successEmail = modalEl.querySelector("[data-waitlist-success-email]");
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
  var step2Title = modalEl.querySelector("[data-step2-title]");
  var endpoint = cfg.waitlistEndpoint || form.dataset.waitlistEndpoint;
  var STORAGE_KEY = "togethermore_waitlist_submitted"; // same key as the current site
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var STEP_FIELDS = { 1: ["careName", "careAge", "help"], 2: ["name", "email"] };
  // Form answer → the value the API's `dementia` field accepts.
  var HELP_TO_API = { "a-little": "early", "some": "middle", "a-lot": "severe" };
  var openedAt = 0;
  var inFlight = false;
  var source = "direct";
  var currentStep = 1;
  var track = window.tmTrack || function () {};
  var ctaSource = window.tmCtaSource || function () { return "direct"; };

  var heroVideo = document.querySelector(".phone__video");

  var modal = window.tmMakeModal(modalEl, {
    focus: "input[name='careName']",
    onOpen: function (trigger) {
      resetForm();
      showPriorNotice();
      openedAt = Date.now();
      source = ctaSource(trigger);
      if (heroVideo) heroVideo.pause();
      track("waitlist_open", { source: source });
    },
    onClose: function () {
      if (heroVideo && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        var p = heroVideo.play(); if (p && p.catch) p.catch(function () {});
      }
    },
  });

  document.querySelectorAll('[data-waitlist-open], a[href="#waitlist"]').forEach(function (t) {
    t.addEventListener("click", function (e) { e.preventDefault(); modal.open(t); });
  });
  modalEl.querySelectorAll("[data-waitlist-close]").forEach(function (b) {
    b.addEventListener("click", function () { modal.close(); });
  });
  if (location.hash === "#waitlist") modal.open();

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
    if (progress) progress.style.width = n === 1 ? "50%" : "100%";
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
  // Server errors for the API's `dementia` field belong to the "help" question.
  function formField(field) { return field === "dementia" ? "help" : field; }
  function stepOf(field) { return STEP_FIELDS[1].indexOf(formField(field)) !== -1 ? 1 : 2; }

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
    if (!HELP_TO_API[d.help]) errors.help = "Please choose one.";
    return errors;
  }

  // Show errors on whichever step holds the first problem field.
  function showErrors(errors) {
    var names = Object.keys(errors);
    if (!names.length) return false;
    var first = names.filter(function (n) { return stepOf(n) === 1; })[0] || names[0];
    var target = stepOf(first);
    if (target !== currentStep) showStep(target, { focus: false });
    names.forEach(function (n) { showError(formField(n), String(errors[n])); });
    focusField(formField(first));
    return true;
  }

  function toPayload(d) {
    return {
      name: d.name,
      email: d.email,
      careName: d.careName,
      careAge: d.careAge,
      dementia: HELP_TO_API[d.help],
      website: d.website,
      openedAt: d.openedAt,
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
        if (successEmail) successEmail.textContent = data.email;
        var you = firstName(data.name);
        if (successTitle) successTitle.textContent = you ? "You're on the list, " + you + "." : "You're on the list.";
        body.hidden = true;
        success.hidden = false;
        if (successTitle) successTitle.focus({ preventScroll: true });
        track("waitlist_submit", { source: source, help: data.help });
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
