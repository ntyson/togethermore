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
  shareText:
    "I just joined TogetherMore's founding 1,000 families: an AI version of you keeps a loved one with dementia company, every day.",
};
