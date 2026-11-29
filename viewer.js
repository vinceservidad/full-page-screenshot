const $ = (id) => document.getElementById(id);

const shot = $("shot");
const meta = $("meta");
const note = $("note");
const toast = $("toast");
const empty = $("empty");
const copyBtn = $("copy");
const downloadBtn = $("download");

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
$("copyKbd").textContent = isMac ? "⌘C" : "Ctrl+C";
$("saveKbd").textContent = isMac ? "⌘S" : "Ctrl+S";

let record = null;
let objectUrl = null;
let toastTimer = 0;
let ready = false; // a capture is loaded and displayable
let copying = false; // a clipboard write is in flight

function syncButtons() {
  copyBtn.disabled = !ready || copying;
  downloadBtn.disabled = !ready;
}

function setReady(v) {
  ready = v;
  syncButtons();
}

function showToast(text, kind) {
  toast.textContent = text;
  toast.className = kind || "";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.textContent = "";
    toast.className = "";
  }, 3500);
}

function formatBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

function showMissing(text) {
  setReady(false);
  meta.textContent = "";
  shot.style.display = "none";
  empty.hidden = false;
  empty.textContent = text;
}

function download() {
  if (!ready || !record || !objectUrl) return;
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = record.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast("Saved to Downloads", "ok");
}

// The clipboard only accepts PNG, so JPEG captures are converted first. The
// ClipboardItem takes a promise so the write stays inside the click gesture.
async function toPng(blob) {
  if (blob.type === "image/png") return blob;
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  canvas.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close();
  return canvas.convertToBlob({ type: "image/png" });
}

async function copy() {
  if (!ready || copying || !record) return;
  copying = true;
  syncButtons();
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": toPng(record.blob) })]);
    showToast("Copied to clipboard", "ok");
  } catch (e) {
    showToast("Copy failed: " + ((e && e.message) || e), "err");
  } finally {
    copying = false;
    syncButtons();
  }
}

async function load() {
  const id = new URLSearchParams(location.search).get("id");
  if (!id) return showMissing("No screenshot selected.");
  let rec;
  try {
    rec = await fpsGetCapture(id);
  } catch (e) {
    return showMissing("Couldn't read the screenshot: " + ((e && e.message) || e));
  }
  if (!rec) {
    return showMissing(`This screenshot is no longer available — only the ${FPS_KEEP} most recent captures are kept.`);
  }

  let url;
  try {
    if (!(rec.blob instanceof Blob)) throw new Error("invalid image data");
    url = URL.createObjectURL(rec.blob);
    shot.onerror = () => {
      showMissing("Couldn't display this image.");
    };
    shot.src = url;
    shot.style.display = "block";

    let host = "";
    try {
      host = new URL(rec.url).hostname;
    } catch (_) {}
    document.title = "Screenshot — " + (rec.title || host || rec.filename);

    const kind = rec.blob.type === "image/jpeg" ? "JPEG" : "PNG";
    meta.textContent = `${rec.width} × ${rec.height} px · ${formatBytes(rec.blob.size)} · ${kind}`;
    if (rec.url) {
      meta.append(" · ");
      const link = document.createElement("a");
      link.href = rec.url;
      link.textContent = rec.title || host || rec.url;
      link.target = "_blank";
      link.rel = "noopener";
      meta.append(link);
    }
    if (rec.notes && rec.notes.length) {
      note.textContent = rec.notes.join(" ");
      note.style.display = "block";
    }
  } catch (e) {
    if (url) URL.revokeObjectURL(url);
    return showMissing("Couldn't display this screenshot: " + ((e && e.message) || e));
  }
  record = rec;
  objectUrl = url;
  setReady(true);
}

window.addEventListener("pagehide", () => {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
});

shot.addEventListener("click", () => shot.classList.toggle("actual"));
copyBtn.addEventListener("click", copy);
downloadBtn.addEventListener("click", download);
document.addEventListener("keydown", (e) => {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (!mod || e.altKey || e.shiftKey) return;
  const key = e.key.toLowerCase();
  if (key === "s") {
    e.preventDefault();
    download();
  } else if (key === "c" && !String(getSelection())) {
    e.preventDefault();
    copy();
  }
});
load();
