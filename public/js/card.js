/*
 * Easy Pay Direct's secure card field (EPD Elements: https://docs.epd.com/guides/elements), for the founding-member
 * payment (waitlist.js) and for updating a card on the welcome page. The card is typed into EPD's own iframe and never
 * reaches this site: EPD hands back a single-use card_token (cct_…, valid 15 minutes) that our server attaches.
 * The script URL and the publishable key come from /api/site → payments.
 *
 *   window.tmCardField(container, { jsUrl, publishableKey }) → Promise<{ token(), clear(), onChange(fn), isEmpty() }>
 *   window.tmCardError(err) → a message for the visitor
 */
(function () {
  "use strict";
  var sdk = null;

  function loadSdk(cfg) {
    if (sdk) return sdk;
    sdk = new Promise(function (resolve, reject) {
      if (typeof window.EPD === "function") return resolve();
      var s = document.createElement("script");
      s.src = cfg.jsUrl; // always EPD's own copy: never self-hosted, so EPD can ship security fixes to it
      s.async = true;
      s.onload = function () {
        if (typeof window.EPD === "function") resolve();
        else reject(new Error("EPD's card field didn't load"));
      };
      s.onerror = function () { reject(new Error("EPD's card field didn't load")); };
      document.head.appendChild(s);
    }).then(function () { return window.EPD(cfg.publishableKey); });
    sdk.catch(function () { sdk = null; }); // try again next time
    return sdk;
  }

  // Only some CSS properties reach inside EPD's iframe; these match the form's inputs.
  var STYLE = {
    fonts: ["https://fonts.googleapis.com/css2?family=Urbanist:wght@500&display=swap"],
    base: { fontFamily: "Urbanist, system-ui, sans-serif", fontSize: "16px", color: "#1c1724", "::placeholder": { color: "#9a95a3" } },
    invalid: { color: "#c43b3b" },
  };

  window.tmCardField = function (container, cfg) {
    return loadSdk(cfg).then(function (epd) {
      var card = epd.create("card", {
        style: STYLE,
        placeholder: { cardNumber: "Card number", expirationDate: "MM / YY", cvc: "CVC" },
        iconPosition: "left",
      });
      container.innerHTML = "";
      return card.mount(container).then(function () {
        return {
          token: function () { return epd.createToken(card).then(function (t) { return t.token; }); },
          clear: function () { try { card.clear(); } catch (e) { /* already gone */ } },
          onChange: function (fn) { return card.on("change", fn); },
          isEmpty: function () { try { var s = card.getState(); return Boolean(s && s.empty); } catch (e) { return false; } },
        };
      });
    });
  };

  window.tmCardError = function (err) {
    var code = err && err.code;
    if (code === "card_invalid" || code === "invalid_request") return "Please check your card number, expiry date and security code.";
    if (code === "network_error") return "We couldn't reach our payment processor. Please check your connection and try again.";
    if (err && err.message && /didn't load/.test(err.message)) return "The secure card field didn't load. Please refresh the page and try again.";
    return "We couldn't read your card. Please check the details and try again.";
  };
})();
