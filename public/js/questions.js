/*
 * "Request more info" form: a visitor asks about the offer, pricing or the product, and it posts to POST /api/questions
 * (server/questions.mjs), which saves it to the `questions` table. Any button with data-question-open opens it; its
 * data-cta ("hero-question", "faq-question", ...) is stored as `source`.
 */
(function () {
  "use strict";
  var modalEl = document.querySelector("[data-question-modal]");
  if (!modalEl || !window.tmMakeModal) return;
  var form = modalEl.querySelector("[data-question-form]");
  var body = modalEl.querySelector("[data-question-body]");
  var success = modalEl.querySelector("[data-question-success]");
  var successTitle = modalEl.querySelector("[data-question-success-title]");
  var successEmail = modalEl.querySelector("[data-question-success-email]");
  var submitBtn = form.querySelector("button[type='submit']");
  var submitError = form.querySelector("[data-question-submit-error]");
  var endpoint = form.dataset.questionEndpoint || "/api/questions";
  var track = window.tmTrack || function () {};
  var ctaSource = window.tmCtaSource || function () { return "direct"; };
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var TOPICS = ["offer", "pricing", "product", "other"];
  var source = "direct";
  var inFlight = false;

  var modal = window.tmMakeModal(modalEl, {
    focus: "input[name='topic']",
    onOpen: function (trigger) {
      source = ctaSource(trigger);
      if (!success.hidden) { form.reset(); body.hidden = false; success.hidden = true; }
      clearErrors();
      track("question_open", { source: source });
    },
  });
  document.querySelectorAll("[data-question-open]").forEach(function (t) {
    t.addEventListener("click", function (e) { e.preventDefault(); modal.open(t); });
  });
  modalEl.querySelectorAll("[data-question-close]").forEach(function (b) {
    b.addEventListener("click", function () { modal.close(); });
  });
  if (location.hash === "#ask") modal.open();

  function attribution() {
    try { return JSON.parse(sessionStorage.getItem("togethermore_attribution") || "null") || {}; } catch (e) { return {}; }
  }

  function readData() {
    var checked = form.querySelector("input[name='topic']:checked");
    return {
      topic: checked ? checked.value : "",
      message: form.elements.message.value.trim(),
      name: form.elements.name.value.trim(),
      email: form.elements.email.value.trim(),
      website: form.elements.website.value,
    };
  }

  // Same rules and messages as server/questions.mjs.
  function validate(d) {
    var e = {};
    if (TOPICS.indexOf(d.topic) < 0) e.topic = "Please choose one.";
    if (d.message.length < 5) e.message = "Please type your question.";
    if (d.name.length < 2) e.name = "Please enter your name.";
    if (!d.email) e.email = "Please enter your email.";
    else if (!EMAIL_RE.test(d.email)) e.email = "Please enter a valid email address.";
    return e;
  }

  function clearErrors() {
    form.querySelectorAll("[data-error-for]").forEach(function (el) { el.textContent = ""; });
    form.querySelectorAll(".is-invalid").forEach(function (el) { el.classList.remove("is-invalid"); el.removeAttribute("aria-invalid"); });
    if (submitError) submitError.textContent = "";
  }

  function showErrors(errors) {
    var names = Object.keys(errors);
    if (!names.length) return false;
    names.forEach(function (n) {
      var msg = form.querySelector("[data-error-for='" + n + "']");
      if (msg) msg.textContent = String(errors[n]);
      if (n === "topic") form.querySelector(".choices--4").classList.add("is-invalid");
      else if (form.elements[n]) { form.elements[n].classList.add("is-invalid"); form.elements[n].setAttribute("aria-invalid", "true"); }
    });
    var first = ["topic", "message", "name", "email"].filter(function (n) { return errors[n]; })[0] || names[0];
    var el = first === "topic" ? form.querySelector("input[name='topic']") : form.elements[first];
    if (el && el.focus) el.focus();
    return true;
  }

  function setLoading(on) {
    inFlight = on;
    submitBtn.disabled = on;
    submitBtn.classList.toggle("is-loading", on);
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (inFlight) return;
    clearErrors();
    var d = readData();
    if (showErrors(validate(d))) return;

    setLoading(true);
    fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: d.topic, message: d.message, name: d.name, email: d.email, website: d.website,
        source: source, attribution: attribution(),
      }),
    })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (json) { return { res: res, json: json }; });
      })
      .then(function (r) {
        if (!r.res.ok || !r.json.success) {
          if (!(r.json.fields && typeof r.json.fields === "object" && showErrors(r.json.fields)) && submitError) {
            submitError.textContent = r.json.error || "Something went wrong. Please email us at hello@togethermore.ai.";
          }
          track("question_error", { source: source });
          return;
        }
        var first = d.name.split(/\s+/)[0];
        successTitle.textContent = "Thanks" + (first ? ", " + first : "") + ". We got your question.";
        successEmail.textContent = d.email;
        body.hidden = true;
        success.hidden = false;
        successTitle.focus({ preventScroll: true });
        track("question_submit", { source: source, topic: d.topic });
      })
      .catch(function () {
        if (submitError) submitError.textContent = "We couldn't send that. Please check your connection, or email us at hello@togethermore.ai.";
      })
      .then(function () { setLoading(false); });
  });
})();
