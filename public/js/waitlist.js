/*
 * Waitlist form. Sends the same JSON payload the current togethermore.ai site sends:
 *   { name, email, careName, careAge, dementia, website (honeypot), openedAt }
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
  var submitBtn = form.querySelector('[type="submit"]');
  var submitError = form.querySelector("[data-waitlist-submit-error]");
  var notice = modalEl.querySelector("[data-waitlist-notice]");
  var noticeSuffix = modalEl.querySelector("[data-waitlist-notice-email-suffix]");
  var noticeDismiss = modalEl.querySelector("[data-waitlist-notice-dismiss]");
  var endpoint = cfg.waitlistEndpoint || form.dataset.waitlistEndpoint;
  var STORAGE_KEY = "togethermore_waitlist_submitted"; // same key as the current site
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var openedAt = 0;
  var inFlight = false;
  var track = window.tmTrack || function () {};

  var heroVideo = document.querySelector(".phone__video");

  var modal = window.tmMakeModal(modalEl, {
    focus: "input[name='name']",
    onOpen: function () {
      resetForm();
      showPriorNotice();
      openedAt = Date.now();
      if (heroVideo) heroVideo.pause();
      track("waitlist_open");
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
    form.querySelector("input[name='name']").focus();
  });

  function fieldEl(name) {
    if (name === "dementia") return form.querySelector(".choices");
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
  function clearErrors() {
    ["name", "email", "careName", "careAge", "dementia"].forEach(function (n) { showError(n, ""); });
    if (submitError) submitError.textContent = "";
  }
  function focusField(name) {
    var el = name === "dementia" ? form.querySelector('[name="dementia"]') : fieldEl(name);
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
  }

  form.querySelectorAll("[data-waitlist-input]").forEach(function (input) {
    var clear = function () { showError(input.name, ""); };
    input.addEventListener("input", clear);
    input.addEventListener("change", clear);
  });

  function validate(d) {
    var errors = {};
    if (!d.name || d.name.length < 2) errors.name = "Please enter your name.";
    if (!d.email) errors.email = "Please enter your email.";
    else if (!EMAIL_RE.test(d.email)) errors.email = "Please enter a valid email address.";
    if (!d.careName || d.careName.length < 2) errors.careName = "Please enter your loved one's name.";
    if (d.careAge === "") errors.careAge = "Enter their age.";
    else {
      var age = Number(d.careAge);
      if (!Number.isInteger(age) || age < 0 || age > 120) errors.careAge = "Enter 0–120.";
    }
    if (["early", "middle", "severe"].indexOf(d.dementia) === -1) errors.dementia = "Please choose a stage.";
    return errors;
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (inFlight) return;
    clearErrors();

    var fd = new FormData(form);
    var data = {
      name: String(fd.get("name") || "").trim(),
      email: String(fd.get("email") || "").trim(),
      careName: String(fd.get("careName") || "").trim(),
      careAge: String(fd.get("careAge") || "").trim(),
      dementia: String(fd.get("dementia") || ""),
      website: String(fd.get("website") || ""),
      openedAt: openedAt,
    };

    var errors = validate(data);
    var names = Object.keys(errors);
    if (names.length) {
      names.forEach(function (n) { showError(n, errors[n]); });
      focusField(names[0]);
      return;
    }

    setLoading(true);
    var ok = false;
    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (json) { return { res: res, json: json }; });
      })
      .then(function (r) {
        if (!r.res.ok || !r.json.success) {
          if (r.json.fields && typeof r.json.fields === "object") {
            var f = Object.keys(r.json.fields);
            f.forEach(function (n) { showError(n, String(r.json.fields[n])); });
            if (f[0]) focusField(f[0]);
          } else if (submitError) {
            submitError.textContent = r.json.error || "Something went wrong. Please try again.";
          }
          track("waitlist_error");
          return;
        }
        ok = true;
        savePrior(data.email);
        if (successEmail) successEmail.textContent = data.email;
        body.hidden = true;
        success.hidden = false;
        var shareBtn = success.querySelector("[data-share]");
        if (shareBtn) shareBtn.focus();
        track("waitlist_submit", { dementia: data.dementia });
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
})();
