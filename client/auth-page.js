// /sign-in and /sign-up (public/auth.html). Sends people back to ?redirect= afterwards.
import { loadClerk, redirectTarget } from "./account.js";

const node = document.getElementById("clerk");
const back = redirectTarget("/welcome");

loadClerk()
  .then((clerk) => {
    if (!clerk || clerk.user) {
      location.replace(back);
      return;
    }
    node.innerHTML = "";
    const opts = { forceRedirectUrl: back, signUpForceRedirectUrl: back, signInForceRedirectUrl: back };
    if (location.pathname.startsWith("/sign-up")) clerk.mountSignUp(node, { ...opts, signInUrl: `/sign-in${location.search}` });
    else clerk.mountSignIn(node, { ...opts, signUpUrl: `/sign-up${location.search}` });
  })
  .catch((err) => {
    console.error("Sign-in failed to load", err);
    node.textContent = "Sign-in couldn't load. Check your connection and refresh the page.";
  });
