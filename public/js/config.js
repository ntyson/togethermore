/*
 * TogetherMore landing page settings. Edit these without touching the rest of the code.
 */
window.TM_CONFIG = {
  // Where the form sends signups: this site's own server (start.mjs → waitlist.mjs), which saves them
  // to the database. Overrides the data-waitlist-endpoint attribute on the form when set.
  waitlistEndpoint: "/api/waitlist",

  // Social proof. "Join N families already on the waitlist" (under the hero button) and the
  // "N of 1,000 spots claimed" founding counter both use the REAL number of signups in the database.
  // They stay hidden until that number reaches `showCountFrom` (a small number can put people off).
  // `countBaseline`: real signups collected before the database existed (e.g. on the old waitlist),
  // added to the live count. Never put a made-up number here.
  // `spotsClaimed`: "auto" uses the live count; a number shows that number; null hides the counter.
  showCountFrom: 50,
  countBaseline: 0,
  foundingSpots: 1000,
  spotsClaimed: "auto",

  // URL used by the "Share" and "Copy link" buttons.
  shareUrl: "https://togethermore.ai/",
  // Pre-filled message for the Share, WhatsApp, Text and Email buttons (the link is added after it).
  shareText:
    "Thought you'd like this. TogetherMore is a companion with your face and your voice that keeps the people you love company and engaged when you can't be there. They're opening to the first 1,000 families:",
  shareEmailSubject: "Thought you'd like this",
};
