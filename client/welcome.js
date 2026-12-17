// /welcome: after paying the first month (?checkout=…, from the payment step on the home page), or to manage a
// membership later.
//   1. Confirm the payment (GET /api/beta/session). Their membership starts when the first month is paid; monthly
//      billing starts after the free months.
//   2. Create an account (or sign in) with Clerk: the same account the demo app uses.
//   3. Link the payment to that account (POST /api/beta/link). Until an admin gives them beta access, the page says
//      founding members get in first and we'll email them; then it sends them to set up their companion.
//   4. Signed in: see the card on file, update it (Easy Pay Direct's card field, /js/card.js → POST /api/beta/card,
//      which also retries a failed payment) or cancel (POST /api/beta/cancel).
import { loadClerk, api, escapeHtml } from "./account.js";

const $ = (id) => document.getElementById(id);
const checkoutId = new URLSearchParams(location.search).get("checkout");
let clerk = null;
let appUrl = null;
let payments = null; // /api/site → payments (EPD's card field), or null if payments aren't set up
let linked = false;
let current = null; // the member shown
let cardField = null;

function show(id) {
  for (const el of document.querySelectorAll("[data-state]")) el.hidden = el.dataset.state !== id;
}

const day = (d) => new Date(d).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
const brand = (b) => ({ visa: "Visa", mastercard: "Mastercard", amex: "American Express", american_express: "American Express", discover: "Discover" })[String(b).toLowerCase()] || "Card";

function renderMember(m) {
  current = m;
  const first = m.name ? String(m.name).trim().split(/\s+/)[0] : "";
  $("title").textContent = !m.live ? "Your founding membership" : first ? `You're a founding member, ${first}.` : "You're a founding member.";
  $("price").innerHTML = `${escapeHtml(m.terms.locked)}<small>/mo</small>`;
  $("lock").textContent = m.terms.lockCap; // "For your first 12 months"
  $("terms").textContent = m.terms.terms;

  let status = "";
  if (!m.live) status = m.status === "refunded" ? "Your payment was refunded, and this membership has ended." : "This membership has ended.";
  else if (m.cancelAtPeriodEnd) status = `You've canceled your membership. You won't be charged again, and you can keep using TogetherMore${m.endsAt ? ` until ${day(m.endsAt)}` : ""}.`;
  else if (m.started) {
    const firstBill = m.nextPaymentAt && m.firstBillAt && new Date(m.nextPaymentAt).getTime() === new Date(m.firstBillAt).getTime();
    const lead = firstBill && m.terms.freeMonths ? `With ${m.terms.free} after your first month, your` : "Your";
    status = `Your membership started on ${day(m.startedAt)}.`;
    if (m.nextPaymentAt) status += ` ${lead} next payment is on ${day(m.nextPaymentAt)}.`;
    if (m.lockEndsAt) status += ` Your founding price is locked until ${day(m.lockEndsAt)}.`;
  }
  $("status").textContent = status;
  $("access").textContent = !m.live ? ""
    : m.access ? "Your beta access is ready."
    : "Founding members get in first: we're letting families into the beta over the next 30 days, and we'll email you as soon as you're in.";
  $("ready-waiting").hidden = Boolean(m.access && m.live);
  $("ready-active").hidden = !(m.access && m.live);
  renderManage(m);
}

// Card on file, update card, cancel: only for a signed-in account the membership is linked to.
function renderManage(m) {
  const box = $("manage");
  if (!box) return;
  box.hidden = !(linked && m.live);
  if (box.hidden) return;
  $("problem").textContent = m.paymentProblem ? `Your last payment didn't go through (${m.paymentProblem.replace(/\.$/, "")}). Please update your card.` : "";
  $("card-line").textContent = m.card ? `Card on file: ${brand(m.card.brand)} ending in ${m.card.last4}.` : "";
  $("card-open").hidden = !payments;
  $("cancel").hidden = Boolean(m.cancelAtPeriodEnd);
  $("manage-actions").hidden = $("card-open").hidden && $("cancel").hidden;
  if (m.paymentProblem && payments) openCardForm();
}

async function confirmPayment() {
  for (let i = 0; i < 12; i++) {
    const { ok, status, data } = await api(`/api/beta/session?checkout=${encodeURIComponent(checkoutId)}`);
    if (!ok) {
      $("error-text").textContent = data.error || (status === 404 ? "We couldn't find that payment." : "Something went wrong.");
      show("error");
      return null;
    }
    appUrl = data.appUrl || appUrl;
    if (data.member?.live) return data.member;
    if (data.member && data.member.status !== "pending") {
      renderMember(data.member);
      return data.member;
    }
    show("processing");
    await new Promise((r) => setTimeout(r, 2500));
  }
  $("error-text").textContent = "Your payment is still processing. We'll email you as soon as it's done.";
  show("error");
  return null;
}

async function link() {
  if (linked) return;
  linked = true;
  const { ok, data } = await api("/api/beta/link", { method: "POST", body: { checkout: checkoutId || "" } });
  if (!ok) {
    linked = false;
    $("account-note").textContent = data.error || "We couldn't link your account. Please refresh the page.";
    return;
  }
  const member = data.members?.find((m) => m.live) || data.members?.[0];
  $("account").hidden = true;
  $("ready").hidden = false;
  if (appUrl) $("go").href = `${appUrl.replace(/\/$/, "")}/create`;
  if (member) renderMember(member);
}

async function signedInWithoutCheckout() {
  const { ok, data } = await api("/api/beta/me");
  const member = ok && (data.members?.find((m) => m.live) || data.members?.[0]);
  if (!member) {
    $("error-text").textContent = "There's no founding membership on this account yet.";
    show("error");
    return;
  }
  renderMember(member);
  show("paid");
  await link();
}

async function start() {
  try {
    clerk = await loadClerk();
  } catch (err) {
    console.error("Sign-in failed to load", err);
  }
  const site = await fetch("/api/site").then((r) => r.json()).catch(() => ({}));
  appUrl = site.appUrl || null;
  payments = site.payments && window.tmCardField ? site.payments : null;

  if (!checkoutId) {
    if (clerk?.user) return signedInWithoutCheckout();
    if (clerk) {
      show("signin");
      clerk.mountSignIn($("signin-slot"), { forceRedirectUrl: location.href, signUpUrl: `/sign-up?redirect=${encodeURIComponent(location.pathname)}` });
      return;
    }
    $("error-text").textContent = "Sign-in isn't set up on this site yet.";
    show("error");
    return;
  }

  const member = await confirmPayment();
  if (!member) return;
  renderMember(member);
  show("paid");

  if (!clerk) {
    $("account-note").textContent = "Account sign-up isn't available yet. We'll email you how to get started.";
    return;
  }
  if (clerk.user) return link();
  clerk.mountSignUp($("account-slot"), {
    initialValues: { emailAddress: member.email || "" },
    forceRedirectUrl: location.href,
    signInUrl: `/sign-in?redirect=${encodeURIComponent(location.pathname + location.search)}`,
  });
  clerk.addListener(({ user }) => {
    if (user) link();
  });
}

// ---------- update card ----------

function openCardForm() {
  const form = $("card-form");
  if (!form || !payments) return;
  form.hidden = false;
  $("card-open").hidden = true;
  if (!cardField) {
    cardField = window.tmCardField($("card-field"), payments);
    cardField.then((field) => field.onChange(() => cardError("")), (err) => {
      cardField = null;
      $("card-field").innerHTML = "";
      cardError(window.tmCardError(err));
    });
  }
}

function cardError(message) {
  $("card-error").textContent = message || "";
  $("card-field").classList.toggle("is-invalid", Boolean(message));
}

function busy(btn, on) {
  btn.disabled = on;
  btn.classList.toggle("is-loading", on);
}

$("card-open")?.addEventListener("click", openCardForm);

$("card-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("card-save");
  if (btn.disabled || !cardField) return;
  cardError("");
  $("manage-note").textContent = "";
  busy(btn, true);
  let token;
  try {
    token = await (await cardField).token();
  } catch (err) {
    cardError(window.tmCardError(err));
    busy(btn, false);
    return;
  }
  const { ok, data } = await api("/api/beta/card", { method: "POST", body: { cardToken: token } });
  busy(btn, false);
  if (!ok) {
    if (data.fields?.card) cardError(data.fields.card);
    else $("manage-note").textContent = data.error || "We couldn't save your card. Please try again.";
    return;
  }
  (await cardField).clear();
  $("card-form").hidden = true;
  renderMember(data.member);
  $("manage-note").textContent = data.retried === true ? "Your new card is saved, and your payment went through. Thank you!"
    : data.retried === false ? "Your new card is saved, but the payment was declined again. Please try a different card, or call your bank."
    : "Your new card is saved. We'll use it for your next payment.";
});

// ---------- cancel ----------

$("cancel")?.addEventListener("click", async () => {
  const m = current;
  if (!m) return;
  const until = m.nextPaymentAt ? ` You can keep using TogetherMore until ${day(m.nextPaymentAt)}.` : "";
  if (!confirm(`Cancel your founding membership?\n\nYou won't be charged again.${until} If you come back later, today's founding price may not be available.`)) return;
  const btn = $("cancel");
  btn.disabled = true;
  const { ok, data } = await api("/api/beta/cancel", { method: "POST" });
  btn.disabled = false;
  if (!ok) {
    $("manage-note").textContent = data.error || "We couldn't cancel your membership. Please try again, or email hello@togethermore.ai.";
    return;
  }
  $("card-form").hidden = true;
  renderMember(data.member);
  $("manage-note").textContent = "Your membership is canceled. We're sorry to see you go. If there's anything we could do better, email hello@togethermore.ai.";
});

start();
