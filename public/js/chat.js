/*
 * "Request more info" live chat (server/chat.mjs). Step 1 asks for the topic, the question, a name and an email;
 * step 2 is the chat. The AI assistant answers first; a person from the team can join from /admin.
 * The chat's id and token are kept in localStorage, so a visitor can close it, keep browsing and come back
 * (the "Your chat" button). New messages are fetched every few seconds.
 */
(function () {
  "use strict";
  var modalEl = document.querySelector("[data-chat-modal]");
  if (!modalEl || !window.tmMakeModal || !window.fetch) return;
  var startEl = modalEl.querySelector("[data-chat-start]");
  var form = modalEl.querySelector("[data-chat-form]");
  var submitBtn = form.querySelector("button[type='submit']");
  var submitError = modalEl.querySelector("[data-chat-submit-error]");
  var room = modalEl.querySelector("[data-chat-room]");
  var log = modalEl.querySelector("[data-chat-log]");
  var who = modalEl.querySelector("[data-chat-who]");
  var sendForm = modalEl.querySelector("[data-chat-send]");
  var input = sendForm.querySelector("textarea");
  var chatError = modalEl.querySelector("[data-chat-error]");
  var bubble = document.querySelector("[data-chat-bubble]");
  var dot = document.querySelector("[data-chat-dot]");
  var track = window.tmTrack || function () {};
  var ctaSource = window.tmCtaSource || function () { return "direct"; };
  var KEY = "togethermore_chat";
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var TOPICS = ["offer", "pricing", "product", "other"];
  var NAMES = { ai: "TogetherMore assistant (AI)", agent: "TogetherMore team" };
  var source = "direct";
  var chat = load(); // { id, token }
  var lastId = 0;
  var seen = {};
  var timer = null;
  var busy = false;

  var modal = window.tmMakeModal(modalEl, {
    focus: "[data-no-autofocus]", // showStart and showRoom focus the right field
    onOpen: function (trigger) {
      source = ctaSource(trigger);
      track("chat_open", { source: source, existing: !!chat });
      if (chat) showRoom(); else showStart();
    },
    onClose: function () { schedule(); updateBubble(); },
  });
  document.querySelectorAll("[data-chat-open], [data-chat-bubble]").forEach(function (t) {
    t.addEventListener("click", function (e) { e.preventDefault(); modal.open(t); });
  });
  modalEl.querySelectorAll("[data-chat-close]").forEach(function (b) { b.addEventListener("click", function () { modal.close(); }); });
  modalEl.querySelector("[data-chat-new]").addEventListener("click", function () {
    forget();
    showStart();
    track("chat_new");
  });
  if (location.hash === "#ask" || location.hash === "#chat") modal.open();

  /* ---------- Storage ---------- */
  function load() {
    try { var c = JSON.parse(localStorage.getItem(KEY) || "null"); return c && c.id && c.token ? c : null; } catch (e) { return null; }
  }
  function save(c) { try { localStorage.setItem(KEY, JSON.stringify(c)); } catch (e) {} }
  function forget() {
    chat = null; lastId = 0; seen = {}; log.textContent = "";
    clearTimeout(timer);
    try { localStorage.removeItem(KEY); } catch (e) {}
    updateBubble();
  }
  function attribution() {
    try { return JSON.parse(sessionStorage.getItem("togethermore_attribution") || "null") || {}; } catch (e) { return {}; }
  }

  /* ---------- Views ---------- */
  function showStart() {
    room.hidden = true;
    startEl.hidden = false;
    requestAnimationFrame(function () { var f = form.querySelector("input[name='topic']"); if (f) f.focus({ preventScroll: true }); });
  }
  function showRoom() {
    startEl.hidden = true;
    room.hidden = false;
    if (dot) dot.hidden = true;
    poll();
    requestAnimationFrame(function () { input.focus({ preventScroll: true }); log.scrollTop = log.scrollHeight; });
  }
  function updateBubble() {
    if (bubble) bubble.hidden = !chat || modalEl.classList.contains("is-open");
  }
  updateBubble();
  if (chat) schedule();

  /* ---------- Step 1: start ---------- */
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
  function validate(d) {
    var e = {};
    if (TOPICS.indexOf(d.topic) < 0) e.topic = "Please choose one.";
    if (d.message.length < 2) e.message = "Please type your question.";
    if (d.name.length < 2) e.name = "Please enter your name.";
    if (!d.email) e.email = "Please enter your email.";
    else if (!EMAIL_RE.test(d.email)) e.email = "Please enter a valid email address.";
    return e;
  }
  function clearErrors() {
    form.querySelectorAll("[data-error-for]").forEach(function (el) { el.textContent = ""; });
    form.querySelectorAll(".is-invalid").forEach(function (el) { el.classList.remove("is-invalid"); el.removeAttribute("aria-invalid"); });
    submitError.textContent = "";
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

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (busy) return;
    clearErrors();
    var d = readData();
    if (showErrors(validate(d))) return;
    busy = true;
    submitBtn.disabled = true;
    submitBtn.classList.add("is-loading");
    request("POST", "/api/chat", {
      topic: d.topic, message: d.message, name: d.name, email: d.email, website: d.website,
      source: source, attribution: attribution(),
    }).then(function (r) {
      if (!r.ok) {
        if (!(r.json.fields && showErrors(r.json.fields))) submitError.textContent = r.json.error || "Something went wrong. Please email us at hello@togethermore.ai.";
        track("chat_error", { source: source });
        return;
      }
      if (!r.json.token) return; // spam check
      chat = { id: r.json.chatId, token: r.json.token };
      save(chat);
      form.reset();
      lastId = 0; seen = {}; log.textContent = "";
      track("chat_start", { source: source, topic: d.topic });
      showRoom();
    }).catch(function () {
      submitError.textContent = "We couldn't start the chat. Please check your connection, or email us at hello@togethermore.ai.";
    }).then(function () {
      busy = false;
      submitBtn.disabled = false;
      submitBtn.classList.remove("is-loading");
    });
  });

  /* ---------- Step 2: the chat ---------- */
  sendForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text || !chat) return;
    chatError.textContent = "";
    input.value = "";
    autosize();
    var pending = addMessage({ role: "visitor", body: text }, true);
    request("POST", "/api/chat/" + chat.id + "/messages", { body: text }).then(function (r) {
      if (r.status === 404) { lost(); return; }
      if (!r.ok) { pending.remove(); input.value = text; chatError.textContent = r.json.error || "That didn't send. Please try again."; return; }
      seen[r.json.message.id] = true;
      lastId = Math.max(lastId, Number(r.json.message.id));
      pending.removeAttribute("data-pending");
      track("chat_message");
      poll();
    }).catch(function () {
      pending.remove(); input.value = text;
      chatError.textContent = "That didn't send. Please check your connection and try again.";
    });
  });
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendForm.requestSubmit ? sendForm.requestSubmit() : sendForm.dispatchEvent(new Event("submit")); }
  });
  input.addEventListener("input", autosize);
  function autosize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; }

  function addMessage(m, pending) {
    var b = document.createElement("div");
    b.className = "chat-msg chat-msg--" + m.role;
    if (NAMES[m.role]) {
      var name = document.createElement("span");
      name.className = "chat-msg__who";
      name.textContent = NAMES[m.role];
      b.appendChild(name);
    }
    b.appendChild(document.createTextNode(m.body));
    if (pending) b.setAttribute("data-pending", "");
    var typing = log.querySelector(".chat-typing");
    log.insertBefore(b, typing);
    return b;
  }

  function poll() {
    if (!chat) return Promise.resolve();
    clearTimeout(timer);
    var c = chat;
    return request("GET", "/api/chat/" + c.id + "?after=" + lastId).then(function (r) {
      if (chat !== c) return;
      if (r.status === 404) { lost(); return; }
      if (!r.ok) return;
      var open = modalEl.classList.contains("is-open") && !room.hidden;
      var nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      var fresh = false;
      r.json.messages.forEach(function (m) {
        lastId = Math.max(lastId, Number(m.id));
        if (seen[m.id]) return;
        seen[m.id] = true;
        if (m.role === "visitor") {
          var mine = log.querySelector(".chat-msg--visitor[data-pending]");
          if (mine) { mine.removeAttribute("data-pending"); return; }
        } else fresh = true;
        addMessage(m);
      });
      var typing = log.querySelector(".chat-typing");
      if (r.json.typing && !typing) {
        typing = document.createElement("div");
        typing.className = "chat-typing";
        typing.setAttribute("aria-label", "Writing a reply");
        typing.innerHTML = "<span></span><span></span><span></span>";
        log.appendChild(typing);
      } else if (!r.json.typing && typing) typing.remove();
      who.textContent = r.json.mode === "human" ? "You're chatting with a person from our team."
        : r.json.ai === false ? "Our team will reply here as soon as they can."
        : "Our AI assistant is answering. A person from our team can join any time.";
      if (open && (nearBottom || fresh)) log.scrollTop = log.scrollHeight;
      if (!open && fresh && dot) dot.hidden = false;
      updateBubble();
      return r.json.typing;
    }).catch(function () {}).then(function (typing) { if (chat === c) schedule(typing); });
  }

  // Every 2s while a reply is being written, 4s with the chat open, 20s with it closed.
  function schedule(typing) {
    clearTimeout(timer);
    if (!chat) return;
    var open = modalEl.classList.contains("is-open") && !room.hidden;
    timer = setTimeout(poll, typing ? 2000 : open ? 4000 : 20000);
  }

  function lost() {
    forget();
    if (modalEl.classList.contains("is-open")) {
      showStart();
      submitError.textContent = "That chat has ended. Start a new one any time.";
    }
  }

  function request(method, url, body) {
    var headers = { "Content-Type": "application/json" };
    if (chat && url.indexOf("/api/chat/") === 0) headers["X-Chat-Token"] = chat.token;
    return fetch(url, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (json) { return { ok: res.ok && json.success !== false, status: res.status, json: json }; });
      });
  }
})();
