/*
 * TogetherMore landing page settings. Edit these without touching the rest of the code.
 */
window.TM_CONFIG = {
  // Where the form sends signups: this site's own server (start.mjs → waitlist.mjs), which saves them
  // to the database. Overrides the data-waitlist-endpoint attribute on the form when set.
  waitlistEndpoint: "/api/waitlist",

  // Founding-families counter. Leave `spotsClaimed` as null to hide the counter.
  // Only show a real number (e.g. the count of rows in the waitlist table).
  foundingSpots: 1000,
  spotsClaimed: null,

  // URL used by the "Share" and "Copy link" buttons.
  shareUrl: "https://togethermore.ai/",
  // Pre-filled message for the Share, WhatsApp, Text and Email buttons (the link is added after it).
  shareText:
    "Thought you'd like this. TogetherMore is a friendly AI companion made with your face, your voice and your family's stories, so the people you love always have someone to chat with. They're opening to the first 1,000 families:",
  shareEmailSubject: "Thought you'd like this",
};
