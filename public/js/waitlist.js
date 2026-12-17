/*
 * Waitlist form, in two steps:
 *   1. Who it's for (careName, careAge, and "How much help do they need day to day?").
 *   2. You (name, email), personalised with their name.
 * It sends one request at the end to this site's own POST /api/waitlist (waitlist.mjs saves it to the database):
 *   { name, email, careName, careAge, help (a-little|some|a-lot), website (honeypot), openedAt, source, attribution }
 * `source` is the button that opened the form; `attribution` holds the visit's utm_* tags, referrer and landing page.
 * Expects { success: true, id, member } on success, or { success: false, error?, fields?: { [name]: message } }.
 * Then, if the paid beta is open (/api/site; main.js puts the page in founding mode), it offers becoming a founding
 * member: paying the first month to lock in the price, right here. The card goes into Easy Pay Direct's secure card
 * field (card.js); we send its single-use token with their name and phone to POST /api/beta/checkout, which charges
 * the first month and answers with the welcome page's address. Saying no keeps them on the free waitlist. A button with data-intent="founding" opens the form as step 1 of 3, leading to that payment;
 * data-intent="waitlist" (the "join the waitlist free" links) keeps the plain waitlist wording, with the offer after.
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
  var stepTotal = modalEl.querySelector("[data-step-total]");
  var progress = modalEl.querySelector("[data-progress]");
  var careNameOut = modalEl.querySelector("[data-care-name]");
  var offer = modalEl.querySelector("[data-offer]");
  var payForm = modalEl.querySelector("[data-pay-form]");
  var offerPay = modalEl.querySelector("[data-offer-pay]");
  var cardEl = modalEl.querySelector("[data-card-field]");
  var cardField = null; // Promise of the mounted card field (card.js)
  var cardReady = null; // the card field once it has loaded
  var payments = null; // /api/site → payments: EPD's script and publishable key
  var paying = false;
  var offerError = modalEl.querySelector("[data-offer-error]");
  var shareBox = modalEl.querySelector("[data-success-share]");
  var offerSoon = modalEl.querySelector("[data-offer-soon]");
  var offerSkipP = modalEl.querySelector(".offer__skip");
  var lastSignup = null;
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
  var intent = "waitlist"; // "founding" when opened from a founding-member button while the offer is open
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
      var founding = window.tmFounding ? window.tmFounding() : false;
      intent = founding && (!trigger || !trigger.getAttribute || trigger.getAttribute("data-intent") !== "waitlist") ? "founding" : "waitlist";
      modalEl.classList.toggle("is-founding-intent", intent === "founding");
      if (stepTotal) stepTotal.textContent = intent === "founding" ? "3" : "2";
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
    var total = intent === "founding" ? 3 : 2;
    if (progress) progress.style.width = Math.round((n / total) * 100) + "%";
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
    if (offer) offer.hidden = true;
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
        lastSignup = { id: r.json.id || "", email: data.email, name: data.name };
        savePrior(data.email);
        successEmails.forEach(function (el) { el.textContent = data.email; });
        var you = firstName(data.name);
        if (r.json.member) modalEl.classList.remove("is-founding-intent"); // already a member: nothing to pay
        var title = intent === "founding" && !r.json.member ? "Almost there" : "You're on the list";
        if (successTitle) successTitle.textContent = you ? title + ", " + you + "." : title + ".";
        body.hidden = true;
        success.hidden = false;
        if (successTitle) successTitle.focus({ preventScroll: true });
        track("waitlist_submit", { source: source, intent: intent, help: data.help });
        if (!r.json.member) maybeOffer();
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

  /* ---------- Beta offer: pay the first month to lock in the price, or stay on the free waitlist ---------- */
  function maybeOffer() {
    if (!offer || !window.tmSite) return;
    window.tmSite.then(function (site) {
      if (!(window.tmFounding && window.tmFounding()) || success.hidden) return;
      // Until EPD is set up (betaOpen false) there's no card form: we email them a payment link instead.
      var canPay = Boolean(site && site.betaOpen && site.payments && window.tmCardField);
      payments = canPay ? site.payments : null;
      offer.hidden = false;
      if (payForm) payForm.hidden = !canPay;
      if (offerSkipP) offerSkipP.hidden = !canPay;
      if (offerSoon) offerSoon.hidden = canPay;
      if (shareBox) shareBox.hidden = canPay;
      if (offerError) offerError.textContent = "";
      if (stepNum && intent === "founding") { stepNum.textContent = "3"; if (progress) progress.style.width = "100%"; }
      track("beta_offer", { source: source, intent: intent, canPay: canPay });
      if (canPay) {
        var nameInput = payForm.elements.cardName;
        if (!nameInput.value && lastSignup) nameInput.value = lastSignup.name;
        mountCard();
      }
    });
  }

  function mountCard() {
    if (!cardField) {
      cardField = window.tmCardField(cardEl, payments);
      cardField.then(function (field) {
        cardReady = field;
        field.onChange(function () { payError("card", ""); });
      }, function (err) {
        cardField = null;
        cardReady = null;
        cardEl.innerHTML = "";
        payError("card", window.tmCardError(err));
      });
    }
    return cardField;
  }

  function payError(name, message) {
    var el = payForm.querySelector('[data-pay-error="' + name + '"]');
    if (el) el.textContent = message || "";
    var input = name === "card" ? cardEl : payForm.elements[name === "name" ? "cardName" : name];
    if (input) input.classList.toggle("is-invalid", Boolean(message));
    return Boolean(message);
  }
  function payErrors(fields) {
    var any = false;
    ["name", "phone", "card"].forEach(function (k) { if (payError(k, fields[k])) any = true; });
    return any;
  }
  function payBusy(on) {
    paying = on;
    offerPay.disabled = on;
    offerPay.classList.toggle("is-loading", on);
  }
  if (payForm) payForm.addEventListener("submit", function (e) {
    e.preventDefault();
    if (!lastSignup || paying || !payments) return;
    if (offerError) offerError.textContent = "";
    var name = payForm.elements.cardName.value.trim().replace(/\s+/g, " ");
    var phone = payForm.elements.phone.value.trim();
    var problems = {};
    if (name.split(" ").length < 2) problems.name = "Please enter your first and last name, as they appear on your card.";
    if (phone.replace(/\D/g, "").length < 10) problems.phone = "Please enter a mobile number we can reach you on, like (555) 123-4567.";
    if (cardReady && cardReady.isEmpty()) problems.card = "Please enter your card number, expiry date and security code.";
    if (payErrors(problems)) return;
    payBusy(true);
    track("beta_checkout", { source: source, intent: intent });
    var cardProblem = function (err) {
      payError("card", window.tmCardError(err));
      throw null; // shown already
    };
    mountCard()
      .then(function (field) { return field.token().catch(cardProblem); }, cardProblem)
      .then(function (token) {
        return fetch("/api/beta/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: lastSignup.email, name: name, phone: phone, cardToken: token, waitlistId: lastSignup.id, source: source }),
        });
      })
      .then(function (res) { return res.json().catch(function () { return {}; }).then(function (j) { return { ok: res.ok, json: j }; }); })
      .then(function (r) {
        if (r.ok && r.json.url) {
          track("beta_paid", { source: source, intent: intent });
          location.href = r.json.url;
          return;
        }
        if (r.json.declined) track("beta_declined", { source: source, intent: intent });
        if (!(r.json.fields && payErrors(r.json.fields)) && offerError) offerError.textContent = r.json.error || "Something went wrong. Please try again.";
        payBusy(false);
      })
      .catch(function (err) {
        if (err !== null && offerError) offerError.textContent = "Network error. Please check your connection and try again.";
        payBusy(false);
      });
  });
  var offerSkip = modalEl.querySelector("[data-offer-skip]");
  if (offerSkip) offerSkip.addEventListener("click", function () {
    offer.hidden = true;
    if (shareBox) shareBox.hidden = false;
    track("beta_skip", { source: source, intent: intent });
  });

  // Keep step 2's heading in sync if they go back and change the name.
  if (step2Title) form.querySelector("input[name='careName']").addEventListener("input", function (e) {
    if (careNameOut) careNameOut.textContent = possessive(e.target.value);
  });
})();
