/*
 * TogetherMore landing page settings. Edit these without touching the rest of the code.
 */
window.TM_CONFIG = {
  // The live waitlist API (same one togethermore.ai uses today). Overrides the
  // data-waitlist-endpoint attribute on the form when set.
  waitlistEndpoint: "https://api.iankoncevich.com/api/waitlist/submit-lead.php",

  // Founding-families counter. Leave `spotsClaimed` as null to hide the counter.
  // Only show a real number (e.g. the count of rows in the waitlist table).
  foundingSpots: 1000,
  spotsClaimed: null,

  // URL used by the "Share" and "Copy link" buttons.
  shareUrl: "https://togethermore.ai/",
  // Pre-filled message for the Share, WhatsApp, Text and Email buttons (the link is added after it).
  shareText:
    "Thought of you. TogetherMore makes an AI version of you, with your face, voice and family stories, to keep a loved one with dementia company when you can't be there. They're opening to 1,000 founding families first:",
  shareEmailSubject: "Thought this might help",
};
