/*
 * TogetherMore landing page settings. Edit these without touching the rest of the code.
 */
window.TM_CONFIG = {
  // Where the form sends signups: this site's own server (start.mjs → waitlist.mjs), which saves them
  // to the database. Overrides the data-waitlist-endpoint attribute on the form when set.
  waitlistEndpoint: "/api/waitlist",

  // Founding counter ("N of 1,000 spots claimed"): "auto" uses the real number of signups from the
  // database, a number shows that number, null hides it. The other settings (spots, the threshold below
  // which the count stays hidden, signups from before the database) are edited in /admin.
  foundingSpots: 1000,
  spotsClaimed: "auto",

  // URL used by the "Share" and "Copy link" buttons.
  shareUrl: "https://togethermore.ai/",
  // Pre-filled message for the Share, WhatsApp, Text and Email buttons (the link is added after it).
  shareText:
    "Thought you'd like this. TogetherMore is a companion with your face and your voice that keeps the people you love company and engaged when you can't be there. They're opening to the first 1,000 families:",
  shareEmailSubject: "Thought you'd like this",
};
