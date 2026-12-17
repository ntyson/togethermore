// The founding-member price in plain words, from the prices in /admin. No database or Node code here: the admin
// page's live preview bundles this same file (client/admin.js), so what the admin sees is what families see.

/** "$499" or "$499.50". */
export function money(c) {
  const d = c / 100;
  return "$" + (Number.isInteger(d) ? d.toLocaleString("en-US") : d.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
}

const plural = (n, word) => (n === 1 ? word : word + "s");
const cap = (x) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : x);

/**
 * The wording shown on the page, at checkout and on the welcome page. It leads with the founding price and how long
 * it lasts ("$499 a month for your first 12 months, plus 3 months free"). The membership starts the day they pay:
 * the first month, then freeMonths free, so the next payment is 1 + freeMonths months later. The locked price covers
 * lockMonths paid months (the first included; 0 = for as long as they stay a member); the free months come on top.
 *
 *   lock      follows the big "$499/mo": "for your first 12 months"
 *   headline  "$499 a month for your first 12 months"
 *   terms     the full paragraph
 */
export function describe(s) {
  const first = money(s.betaPriceCents);
  const locked = money(s.lockedPriceCents);
  const regular = money(s.regularPriceCents);
  const freeMonths = s.freeMonths || 0;
  const free = freeMonths ? `${freeMonths} ${plural(freeMonths, "month")} free` : "";
  const nextIn = freeMonths ? `in ${1 + freeMonths} months` : "in a month";
  const L = s.lockMonths;
  const same = s.betaPriceCents === s.lockedPriceCents;

  let lock, headline;
  if (L === 0) {
    lock = same ? "for as long as you stay a member" : "after your first month, for as long as you stay a member";
    headline = same ? `${locked} a month for as long as you stay a member` : `${first} for your first month, then ${locked} a month for as long as you stay a member`;
  } else if (L === 1) {
    lock = "for your first month";
    headline = `${first} for your first month`;
  } else {
    lock = same ? `for your first ${L} months` : `for ${L - 1} months after your first month`;
    headline = same ? `${locked} a month for your first ${L} months` : `${first} for your first month, then ${locked} a month for ${L - 1} more months`;
  }

  const next = freeMonths
    ? `Your ${freeMonths} free ${plural(freeMonths, "month")} ${freeMonths === 1 ? "comes" : "come"} next, so your next payment is ${nextIn}.`
    : `Your next payment is ${nextIn}.`;
  const terms = [
    `Founding member price: ${headline}${free ? `, plus ${free}` : ""}.`,
    L === 0 ? "" : `Then it's ${regular} a month.`,
    `You pay your first month (${first}) today, and your membership starts today.`,
    next,
    "Cancel any time.",
  ].filter(Boolean).join(" ");

  return { first, locked, regular, lock, lockCap: cap(lock), headline, free, freeMonths, nextIn, save: savings(s), terms };
}

/** What a founding member saves against the regular price ("You save $8,997 over your first 15 months."), or "". */
function savings(s) {
  const free = s.freeMonths || 0;
  const perMonth = s.regularPriceCents - s.lockedPriceCents;
  if (s.lockMonths === 0) {
    // Every month at the locked price saves perMonth. Only say so if the first month saves at least as much.
    if (perMonth > 0 && s.betaPriceCents <= s.lockedPriceCents) return `You save ${money(perMonth)} every month${free ? `, plus ${free} ${plural(free, "month")} free` : ""}.`;
    return "";
  }
  const total = (s.regularPriceCents - s.betaPriceCents) + s.regularPriceCents * free + perMonth * (s.lockMonths - 1);
  const months = s.lockMonths + free;
  if (total <= 0) return "";
  return months === 1 ? `You save ${money(total)} on your first month.` : `You save ${money(total)} over your first ${months} months.`;
}
