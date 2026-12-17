// /welcome: after paying the first month on Stripe (?session_id=…), or to manage a membership later.
//   1. Confirm the payment (GET /api/beta/session). That also starts their subscription: the first month, then the
//      free months, then the next payment.
//   2. Create an account (or sign in) with Clerk: the same account the demo app uses.
//   3. Link the payment to that account (POST /api/beta/link). Until an admin gives them beta access, the page says
//      founding members get in first and we'll email them; then it sends them to set up their companion.
import { loadClerk, api, escapeHtml } from "./account.js";

const $ = (id) => document.getElementById(id);
const sessionId = new URLSearchParams(location.search).get("session_id");
let clerk = null;
let appUrl = null;
let linked = false;

function show(id) {
  for (const el of document.querySelectorAll("[data-state]")) el.hidden = el.dataset.state !== id;
}

function renderMember(m) {
  const first = m.name ? String(m.name).trim().split(/\s+/)[0] : "";
  $("title").textContent = first ? `You're a founding member, ${first}.` : "You're a founding member.";
  $("price").innerHTML = `${escapeHtml(m.terms.locked)}<small>/mo</small>`;
  $("lock").textContent = m.terms.lock[0].toUpperCase() + m.terms.lock.slice(1);
  $("terms").textContent = m.terms.terms;
  const day = (d) => new Date(d).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  const free = m.terms.freeMonths ? `With ${m.terms.free} after your first month, your` : "Your";
  const next = m.firstBillAt && new Date(m.firstBillAt) > new Date() ? m.firstBillAt : m.currentPeriodEnd;
  $("status").textContent = m.waiting ? "Your first month is paid. We're starting your membership; this can take a minute."
    : m.started ? `Your membership started on ${day(m.startedAt)}.${next ? ` ${free} next payment is on ${day(next)}.` : ""}${m.lockEndsAt ? ` Your founding price is locked until ${day(m.lockEndsAt)}.` : ""}`
    : "";
  if (m.cancelAtPeriodEnd) $("status").textContent += " Your membership is set to end at the close of this billing period.";
  $("access").textContent = m.access ? "Your beta access is ready."
    : m.live ? "Founding members get in first: we're letting families into the beta over the next 30 days, and we'll email you as soon as you're in."
    : "";
  $("ready-waiting").hidden = Boolean(m.access);
  $("ready-active").hidden = !m.access;
  $("manage-row").hidden = !m.started;
}

async function confirmPayment() {
  for (let i = 0; i < 12; i++) {
    const { ok, status, data } = await api(`/api/beta/session?session_id=${encodeURIComponent(sessionId)}`);
    if (!ok) {
      $("error-text").textContent = data.error || (status === 404 ? "We couldn't find that payment." : "Something went wrong.");
      show("error");
      return null;
    }
    appUrl = data.appUrl;
    if (data.member?.live) return data.member;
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
  const { ok, data } = await api("/api/beta/link", { method: "POST", body: { session_id: sessionId || "" } });
  if (!ok) {
    linked = false;
    $("account-note").textContent = data.error || "We couldn't link your account. Please refresh the page.";
    return;
  }
  const member = data.members?.find((m) => m.live) || data.members?.[0];
  if (member) renderMember(member);
  $("account").hidden = true;
  $("ready").hidden = false;
  if (appUrl) $("go").href = `${appUrl.replace(/\/$/, "")}/create`;
}

async function signedInWithoutSession() {
  const { ok, data } = await api("/api/beta/me");
  const member = ok && (data.members?.find((m) => m.live) || data.members?.[0]);
  if (!member) {
    $("error-text").textContent = "There's no beta membership on this account yet.";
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

  if (!sessionId) {
    if (clerk?.user) return signedInWithoutSession();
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

$("manage")?.addEventListener("click", async (e) => {
  e.preventDefault();
  const { ok, data } = await api("/api/beta/portal", { method: "POST" });
  if (ok && data.url) location.href = data.url;
  else $("account-note").textContent = data.error || "We couldn't open billing. Please try again.";
});

start();
