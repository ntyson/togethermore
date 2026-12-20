function initWaitlistModal() {
  const modal = document.querySelector("[data-waitlist-modal]");
  if (!(modal instanceof HTMLElement)) return;

  const form = modal.querySelector("[data-waitlist-form]");
  const body = modal.querySelector("[data-waitlist-body]");
  const success = modal.querySelector("[data-waitlist-success]");
  const successEmail = modal.querySelector("[data-waitlist-success-email]");
  const submitBtn = form instanceof HTMLFormElement ? form.querySelector('[type="submit"]') : null;
  const submitError = form instanceof HTMLFormElement ? form.querySelector("[data-waitlist-submit-error]") : null;
  if (!(form instanceof HTMLFormElement) || !(body instanceof HTMLElement) || !(success instanceof HTMLElement)) return;

  const endpoint =
    form.dataset.waitlistEndpoint ||
    (() => {
      const script = document.querySelector('script[src*="waitlist.js"]');
      if (script instanceof HTMLScriptElement && script.src) {
        return new URL("submit-lead.php", script.src).href;
      }
      return "waitlist/submit-lead.php";
    })();
  const closers = modal.querySelectorAll("[data-waitlist-close]");
  const inputs = [...form.querySelectorAll("[data-waitlist-input]")];

  const triggers = document.querySelectorAll('a[href="#waitlist"]');

  const notice = modal.querySelector("[data-waitlist-notice]");
  const noticeEmailSuffix = modal.querySelector("[data-waitlist-notice-email-suffix]");
  const noticeDismiss = modal.querySelector("[data-waitlist-notice-dismiss]");

  const heroVideo = document.querySelector(".hero__media-visual");
  let heroWasPlaying = false;
  let lastTrigger = null;
  let inFlight = false;
  const RETRY_COOLDOWN_MS = 1500;
  const FORM_OPENED_AT_KEY = "waitlistOpenedAt";
  const STORAGE_KEY = "togethermore_waitlist_submitted";

  const readPriorSubmission = () => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  };

  const savePriorSubmission = (email) => {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ email, at: Date.now() })
      );
    } catch {
      /* localStorage unavailable — silent no-op */
    }
  };

  const showPriorSubmissionNotice = () => {
    if (!(notice instanceof HTMLElement)) return;
    const prior = readPriorSubmission();
    if (!prior) {
      notice.hidden = true;
      return;
    }
    if (noticeEmailSuffix instanceof HTMLElement) {
      noticeEmailSuffix.textContent = prior.email ? ` with ${prior.email}` : "";
    }
    notice.hidden = false;
  };

  const hidePriorSubmissionNotice = () => {
    if (notice instanceof HTMLElement) notice.hidden = true;
  };

  if (noticeDismiss instanceof HTMLElement) {
    noticeDismiss.addEventListener("click", () => {
      hidePriorSubmissionNotice();
      const firstInput = form.querySelector("input:not([tabindex='-1']), select");
      if (firstInput instanceof HTMLElement) firstInput.focus();
    });
  }

  const showError = (name, message) => {
    const target = form.querySelector(`[data-error-for="${name}"]`);
    if (target instanceof HTMLElement) {
      target.textContent = message ?? "";
    }
    const input = form.querySelector(`[name="${name}"]`);
    if (input instanceof HTMLElement) {
      input.classList.toggle("is-invalid", Boolean(message));
      if (message) {
        input.setAttribute("aria-invalid", "true");
      } else {
        input.removeAttribute("aria-invalid");
      }
    }
  };

  const clearErrors = () => {
    form.querySelectorAll("[data-error-for]").forEach((el) => {
      if (el instanceof HTMLElement) el.textContent = "";
    });
    inputs.forEach((el) => {
      if (el instanceof HTMLElement) {
        el.classList.remove("is-invalid");
        el.removeAttribute("aria-invalid");
      }
    });
    if (submitError instanceof HTMLElement) {
      submitError.textContent = "";
    }
  };

  const showSubmitError = (message) => {
    if (submitError instanceof HTMLElement) {
      submitError.textContent = message;
    }
  };

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

  const validate = (data) => {
    const errors = {};

    if (!data.name || data.name.length < 2) {
      errors.name = "Please enter your name (at least 2 characters).";
    }

    if (!data.email) {
      errors.email = "Please enter your email.";
    } else if (!EMAIL_RE.test(data.email)) {
      errors.email = "Please enter a valid email address.";
    }

    if (!data.careName || data.careName.length < 2) {
      errors.careName = "Please enter the care receiver's name.";
    }

    if (data.careAge === "" || data.careAge === null || data.careAge === undefined) {
      errors.careAge = "Please enter the age.";
    } else {
      const age = Number(data.careAge);
      if (!Number.isInteger(age) || age < 0 || age > 120) {
        errors.careAge = "Age must be a whole number between 0 and 120.";
      }
    }

    if (!["early", "middle", "severe"].includes(data.dementia)) {
      errors.dementia = "Please choose a dementia level.";
    }

    return errors;
  };

  const resetForm = () => {
    form.reset();
    clearErrors();
    body.hidden = false;
    success.hidden = true;
    inFlight = false;
    if (submitBtn instanceof HTMLButtonElement) {
      submitBtn.disabled = false;
    }
  };

  const open = (trigger) => {
    if (modal.classList.contains("is-open")) return;
    if (trigger instanceof HTMLElement) {
      lastTrigger = trigger;
    }

    if (heroVideo instanceof HTMLVideoElement) {
      heroWasPlaying = !heroVideo.paused && !heroVideo.ended;
      if (heroWasPlaying) heroVideo.pause();
    }

    resetForm();
    showPriorSubmissionNotice();
    form.dataset[FORM_OPENED_AT_KEY] = String(Date.now());
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("waitlist-modal-open");

    requestAnimationFrame(() => {
      const firstInput = form.querySelector("input, select");
      if (firstInput instanceof HTMLElement) firstInput.focus();
    });
  };

  const close = () => {
    if (!modal.classList.contains("is-open")) return;
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("waitlist-modal-open");

    if (heroVideo instanceof HTMLVideoElement && heroWasPlaying) {
      const resume = heroVideo.play();
      if (resume && typeof resume.catch === "function") {
        resume.catch(() => {});
      }
      heroWasPlaying = false;
    }

    if (lastTrigger instanceof HTMLElement) {
      try {
        lastTrigger.focus({ preventScroll: true });
      } catch {
        lastTrigger.focus();
      }
      lastTrigger = null;
    }
  };

  triggers.forEach((trigger) => {
    trigger.addEventListener("click", (event) => {
      event.preventDefault();
      open(trigger);
    });
  });

  closers.forEach((btn) => {
    btn.addEventListener("click", close);
  });

  inputs.forEach((input) => {
    input.addEventListener("input", () => {
      if (input instanceof HTMLElement && input.classList.contains("is-invalid")) {
        showError(input.getAttribute("name") ?? "", "");
      }
    });
    input.addEventListener("change", () => {
      if (input instanceof HTMLElement && input.classList.contains("is-invalid")) {
        showError(input.getAttribute("name") ?? "", "");
      }
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && modal.classList.contains("is-open")) {
      event.preventDefault();
      close();
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();

    if (inFlight) return;

    clearErrors();

    const fd = new FormData(form);
    const data = {
      name: String(fd.get("name") ?? "").trim(),
      email: String(fd.get("email") ?? "").trim(),
      careName: String(fd.get("careName") ?? "").trim(),
      careAge: String(fd.get("careAge") ?? "").trim(),
      dementia: String(fd.get("dementia") ?? ""),
      website: String(fd.get("website") ?? ""),
      openedAt: Number(form.dataset[FORM_OPENED_AT_KEY] ?? 0),
    };

    const errors = validate(data);

    if (Object.keys(errors).length > 0) {
      Object.entries(errors).forEach(([name, message]) => showError(name, message));
      const firstName = Object.keys(errors)[0];
      const firstField = form.querySelector(`[name="${firstName}"]`);
      if (firstField instanceof HTMLElement) firstField.focus();
      return;
    }

    inFlight = true;
    if (submitBtn instanceof HTMLButtonElement) {
      submitBtn.disabled = true;
    }

    let succeeded = false;

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });

      let result = {};
      try {
        result = await response.json();
      } catch {
        result = {};
      }

      if (!response.ok || !result.success) {
        if (result.fields && typeof result.fields === "object") {
          Object.entries(result.fields).forEach(([name, message]) => showError(name, String(message)));
          const firstName = Object.keys(result.fields)[0];
          const firstField = form.querySelector(`[name="${firstName}"]`);
          if (firstField instanceof HTMLElement) firstField.focus();
        } else {
          showSubmitError(result.error || "Something went wrong. Please try again.");
        }
        return;
      }

      succeeded = true;
      savePriorSubmission(data.email);
      hidePriorSubmissionNotice();
      if (successEmail instanceof HTMLElement) {
        successEmail.textContent = data.email;
      }
      body.hidden = true;
      success.hidden = false;
    } catch {
      showSubmitError("Network error. Please check your connection and try again.");
    } finally {
      inFlight = false;
      if (submitBtn instanceof HTMLButtonElement && !succeeded) {
        window.setTimeout(() => {
          submitBtn.disabled = false;
        }, RETRY_COOLDOWN_MS);
      }
    }
  });

  document.addEventListener("waitlist-modal:open", () => open(null));
  document.addEventListener("waitlist-modal:close", close);
}

initWaitlistModal();
