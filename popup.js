const $ = (id) => document.getElementById(id);

const formatSel = $("format");
const afterSel = $("after");
const delaySel = $("delay");
const delayRow = $("delayRow");
const qualityRow = $("qualityRow");
const quality = $("quality");
const qualityVal = $("qualityVal");
const btn = $("capture");
const cancelBtn = $("cancel");
const status = $("status");
const pct = $("pct");
const bar = $("bar");
const barWrap = $("barWrap");
const modeHint = $("modeHint");
const modeButtons = Array.from(document.querySelectorAll(".modes button"));
const previewLink = $("openPreview");

const RUNNING = ["starting", "capturing", "saving", "selecting", "waiting"];

// The popup renders only from what the worker reports (`state`), plus a local
// overlay (`pending`) for the moment between a click and the worker's answer.
let mode = "full"; // the mode selected for the next capture
let state = null; // latest worker state; null until the first status is known
let pending = null; // null | { kind: "starting" | "stopping", at, jobId? }
let unreachable = false; // the first status request timed out
let blocked = null; // why the active tab can't be captured (from GET_STATUS)
let settingsReady = false; // stored options have been loaded into the controls

const MODE_META = {
  full: {
    label: "Capture Full Page",
    hint: "Scrolls the page — or the app panel / embedded preview that scrolls — and stitches one tall image.",
  },
  visible: {
    label: "Capture Visible Area",
    hint: "Captures only what's currently on screen.",
  },
  selection: {
    label: "Select Area to Capture",
    hint: "Drag a rectangle on the page to capture just that region.",
  },
};

// Show the shortcut Chrome actually assigned (it skips suggested keys that
// clash with another extension, and users can rebind them).
chrome.commands.getAll().then((cmds) => {
  const cmd = cmds.find((c) => c.name === "capture-full-page");
  const el = $("shortcut");
  el.textContent = "";
  if (cmd && cmd.shortcut) {
    const kbd = document.createElement("kbd");
    kbd.textContent = cmd.shortcut;
    el.append(kbd, " captures the full page.");
  } else {
    el.textContent = "No shortcut is set for full-page capture.";
  }
});

function view() {
  return { state, pending, blocked, settingsReady, mode };
}

function isRunning(v) {
  return (!!v.state && RUNNING.includes(v.state.phase)) || (!!v.pending && v.pending.kind === "starting");
}

// The one place that decides what the main button is and does.
function buttonAction(v) {
  const s = v.state;
  const jobLabel = MODE_META[(s && RUNNING.includes(s.phase) && s.mode) || v.mode].label;
  if (!s) {
    if (unreachable) return { action: "retry", label: "Retry", disabled: false };
    return { action: "none", label: MODE_META[v.mode].label, disabled: true };
  }
  const stopping = (v.pending && v.pending.kind === "stopping") || !!s.stopping;
  // While a full-page capture scrolls, the main button stops it early and
  // keeps what's been captured (handy on infinite-scroll feeds).
  if (s.phase === "capturing" && s.mode === "full") {
    return stopping
      ? { action: "none", label: "Stopping…", disabled: true }
      : { action: "stop", label: "Stop & save", disabled: false };
  }
  if (isRunning(v)) return { action: "none", label: jobLabel, disabled: true };
  return { action: "start", label: MODE_META[v.mode].label, disabled: !!v.blocked || !v.settingsReady };
}

function setStatus(text, kind) {
  // Only touch the live region when the message changes, so screen readers
  // hear phase changes rather than every percent.
  if (status.textContent !== (text || "")) status.textContent = text || "";
  status.parentElement.className = "statusRow " + (kind || "");
}

function statusFor(v) {
  const s = v.state;
  if (v.pending && v.pending.kind === "starting") {
    return [v.mode === "selection" ? "Switch to the page and drag to select…" : "Starting…"];
  }
  if (!s) return unreachable ? ["Can't reach the extension's background — try again", "err"] : [""];
  const what = s.target && s.target !== "page" ? ` ${s.target}` : "";
  // After a capture the active tab may be one that can't be captured (the
  // preview itself) — say why the button is disabled, without recolouring.
  const tail = v.blocked ? " " + v.blocked : "";
  const stopping = (v.pending && v.pending.kind === "stopping") || !!s.stopping;
  switch (s.phase) {
    case "starting":
      return [s.mode === "selection" ? "Switch to the page and drag to select…" : "Starting…"];
    case "capturing":
      return [stopping ? "Stopping — saving what's captured…" : `Capturing${what}…`];
    case "saving":
      return ["Saving image…"];
    case "selecting":
      return ["Drag on the page to select an area (Esc cancels)."];
    case "waiting":
      return [`Capturing in ${s.seconds} s…`];
    case "done":
      return ["✓ " + (s.message || "Done.") + tail, "ok"];
    case "error":
      return ["Error: " + (s.message || "capture failed") + tail, "err"];
    case "cancelled":
      return [(s.message || "Cancelled.") + tail];
    default:
      return v.blocked ? [v.blocked, "err"] : [""];
  }
}

function previewIdOf(v) {
  return !v.pending && v.state && v.state.phase === "done" ? v.state.previewId || null : null;
}

// Derives the whole UI from one view; nothing else touches the controls.
function render() {
  const v = view();
  const s = v.state;
  const running = isRunning(v);
  const starting = !!v.pending && v.pending.kind === "starting";

  qualityRow.hidden = formatSel.value !== "jpeg";
  delayRow.hidden = v.mode !== "visible";
  qualityVal.textContent = Math.round(parseFloat(quality.value) * 100) + "%";
  modeHint.textContent = MODE_META[v.mode].hint;
  modeButtons.forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.mode === v.mode));
    b.disabled = !v.settingsReady || running;
  });
  for (const el of [formatSel, afterSel, delaySel, quality]) el.disabled = !v.settingsReady;

  const act = buttonAction(v);
  btn.textContent = act.label;
  btn.disabled = act.disabled;
  btn.dataset.action = act.action;
  cancelBtn.hidden = !running;

  const showBar = !starting && !!s && (s.phase === "capturing" || s.phase === "saving");
  const percent = (showBar && s.percent) || 0;
  barWrap.style.display = showBar ? "block" : "none";
  bar.style.width = percent + "%";
  barWrap.setAttribute("aria-valuenow", String(percent));
  pct.textContent = showBar ? `${percent}%` : "";

  const [text, kind] = statusFor(v);
  setStatus(text, kind);
  previewLink.hidden = !previewIdOf(v);
}

// Accepts a worker state if it is at least as new as the one shown. Returns
// whether it was applied.
function applyState(s) {
  if (!s) return false;
  if (state) {
    // A restarted worker starts a new epoch, and its counter may be lower.
    const sameEpoch = !s.epoch || !state.epoch || s.epoch === state.epoch;
    if (sameEpoch) {
      // Order by the worker's monotonic seq; fall back to wall-clock `at`.
      // An equal seq is the same state again (e.g. a GET_STATUS reply that
      // crossed its own broadcast), so it must never replace what is shown.
      const bySeq = typeof s.seq === "number" && typeof state.seq === "number";
      if (bySeq ? s.seq <= state.seq : (s.at || 0) < (state.at || 0)) return false;
    }
  }
  state = s;
  unreachable = false;
  if (pending) {
    if (pending.kind === "starting" && (s.at || 0) >= pending.at) pending = null;
    else if (
      pending.kind === "stopping" &&
      (s.stopping || s.phase !== "capturing" || (pending.jobId && s.jobId && s.jobId !== pending.jobId))
    ) {
      pending = null;
    }
  }
  return true;
}

async function refreshStatus() {
  let timer = null;
  try {
    const req = chrome.runtime.sendMessage({ type: "GET_STATUS" });
    const res = await Promise.race([
      req,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), 4000);
      }),
    ]);
    // `blocked` is about the active tab, not the job: always take it.
    blocked = (res && res.blocked) || null;
    if (!applyState((res && res.state) || { phase: "idle", at: 0 }) && !state) state = { phase: "idle", at: 0 };
  } catch (e) {
    if (!state) {
      if (e && e.message === "timeout") unreachable = true;
      else state = { phase: "idle", at: 0 };
    }
  } finally {
    clearTimeout(timer);
  }
  render();
}

function currentOptions() {
  return {
    mode,
    format: formatSel.value,
    quality: parseFloat(quality.value),
    after: afterSel.value,
    delay: parseInt(delaySel.value, 10) || 0,
  };
}

let saveTimer = null;
function saveOptions() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!settingsReady) return;
  chrome.storage.local.set({ options: currentOptions() }).catch(() => {});
}
function saveOptionsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveOptions, 250);
}

function setSelect(sel, value) {
  if (value == null) return;
  const v = String(value);
  if (Array.from(sel.options).some((o) => o.value === v)) sel.value = v;
}

async function loadOptions() {
  try {
    const { options } = await chrome.storage.local.get(["options"]);
    if (options && typeof options === "object") {
      if (MODE_META[options.mode]) mode = options.mode;
      setSelect(formatSel, options.format);
      setSelect(afterSel, options.after);
      setSelect(delaySel, options.delay);
      const q = parseFloat(options.quality);
      const min = parseFloat(quality.min);
      const max = parseFloat(quality.max);
      if (Number.isFinite(q)) quality.value = String(Math.min(max, Math.max(min, q)));
    }
  } catch (_) {
    // Fall back to the defaults in the markup.
  }
  settingsReady = true;
  render();
}

function init() {
  render(); // everything disabled until settings and status are known
  loadOptions();
  refreshStatus();
}

modeButtons.forEach((b) =>
  b.addEventListener("click", () => {
    if (!settingsReady || isRunning(view())) return;
    mode = b.dataset.mode;
    render();
    saveOptions();
  })
);
for (const el of [formatSel, afterSel, delaySel]) {
  el.addEventListener("change", () => {
    render();
    saveOptions();
  });
}
quality.addEventListener("input", () => {
  render();
  saveOptionsSoon();
});
quality.addEventListener("change", saveOptions);
window.addEventListener("pagehide", () => {
  if (saveTimer) saveOptions();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== "CAPTURE_STATE" || !msg.state) return;
  if (!applyState(msg.state)) return;
  if (RUNNING.includes(msg.state.phase)) blocked = null;
  else if (["done", "error", "cancelled"].includes(msg.state.phase)) refreshStatus(); // the active tab may now be uncapturable
  render();
  // Seen here, so the worker needn't show it (or its badge) again.
  if (msg.state.phase === "error") chrome.runtime.sendMessage({ type: "ERROR_SEEN", at: msg.state.at }).catch(() => {});
});

function jobIdOf(v) {
  return v.state && RUNNING.includes(v.state.phase) ? v.state.jobId : undefined;
}

// Sends STOP/CANCEL for the current job; resolves to the worker's reply
// ({ ok } or undefined when it couldn't be read).
function sendJobMessage(type) {
  const jobId = jobIdOf(view());
  return chrome.runtime.sendMessage(jobId ? { type, jobId } : { type }).catch(() => undefined);
}

function stopCapture() {
  if (buttonAction(view()).action !== "stop") return;
  const jobId = jobIdOf(view());
  const p = { kind: "stopping", at: Date.now(), jobId };
  pending = p;
  render();
  sendJobMessage("STOP_CAPTURE").then((res) => {
    // Refused (too late, or not stoppable): drop the overlay and re-sync.
    if (!res || res.ok === false) {
      if (pending === p) pending = null;
      refreshStatus();
    }
  });
}

// The one guard for Esc and the Cancel button.
function cancelCapture() {
  if (!isRunning(view())) return false;
  sendJobMessage("CANCEL_CAPTURE").then((res) => {
    // Refused (already committed/finished): show what the worker says now.
    if (!res || res.ok === false) refreshStatus();
  });
  return true;
}

async function startCapture() {
  if (buttonAction(view()).action !== "start") return;
  saveOptions();
  const opts = currentOptions();
  const startedAt = Date.now();
  pending = { kind: "starting", at: startedAt };
  render();
  const fallback = (message) => {
    // Only if the worker hasn't reported anything since the click.
    if (!state || (state.at || 0) < startedAt) state = { phase: "error", message, at: startedAt };
  };
  try {
    const res = await chrome.runtime.sendMessage({ type: "START_CAPTURE", options: opts });
    if (pending && pending.kind === "starting") pending = null;
    if (res && res.ok) {
      // The worker broadcasts "starting" before replying; re-sync if missed.
      if (!state || (state.at || 0) < startedAt) await refreshStatus();
      else render();
      // Get out of the way so the page can take the drag (or the menu the user
      // wants to open during the delay) right away.
      if (opts.mode === "selection" || (opts.mode === "visible" && opts.delay > 0)) window.close();
      return;
    }
    // Busy: another capture runs — show it (with its Cancel button). Any
    // other refusal was broadcast as an error state; re-sync in case the
    // broadcast was missed, and only then fall back to the reply's error.
    await refreshStatus();
    if (!(res && res.busy)) fallback((res && res.error) || "could not start");
  } catch (e) {
    if (pending && pending.kind === "starting") pending = null;
    fallback((e && e.message) || String(e));
  }
  render();
}

btn.addEventListener("click", () => {
  if (btn.dataset.action === "stop") stopCapture();
  else if (btn.dataset.action === "retry") {
    unreachable = false;
    render();
    refreshStatus();
  } else startCapture();
});

cancelBtn.addEventListener("click", cancelCapture);

// Esc in the popup cancels a running capture (the page's own Esc handler only
// sees keys while the page has focus).
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && cancelCapture()) e.preventDefault();
});

previewLink.addEventListener("click", (e) => {
  e.preventDefault();
  const id = previewIdOf(view());
  if (id) chrome.tabs.create({ url: chrome.runtime.getURL(`viewer.html?id=${encodeURIComponent(id)}`) });
});

$("shortcuts").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});

init();
