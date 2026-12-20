"use strict";

/* What the annotator page (app.js) and the compare page (compare.js) share.
   build.py puts this file in front of each page's own script and fills in
   the four allowlists below. */

const SCHEMA = "flp-citator-annotation/4";
const CL = "https://www.courtlistener.com/";
const RESOLUTIONS = ["as_tagged", "other_authority", "not_listed", "not_a_citation"];
/* The part of the decision a mention sits in. */
const PARTS = { majority: "Majority or lead opinion", concurrence: "Concurrence", dissent: "Dissent" };
/* The opinion-HTML allowlists, the same ones build.py applies. */
const SAFE_TAGS = __SAFE_TAGS__;
const DROP_TAGS = __DROP_TAGS__;
const SAFE_ATTRS = __SAFE_ATTRS__;
const SAFE_CLASSES = __SAFE_CLASSES__;

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) { node.setAttribute(name, value); }
  if (text !== undefined) { node.textContent = text; }
  return node;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/* A link that ends in #home asks for the page's start screen, where the
   page would otherwise go straight back to the work in hand: moving
   between the annotator and the compare page, which look alike, should
   land somewhere that says which one this is. True when asked; the mark
   is then taken off the address, so a reload behaves as usual. */
function askedForHome() {
  if (window.location.hash !== "#home") { return false; }
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}

/* The browser's Back button. Going from a page's start screen into the work
   adds a step to the browser's history, so that Back returns to the start
   screen and does not leave the site. Each page's own "popstate" handler
   shows the screen a step belongs to. */
function enterWork() {
  if (!window.history.state?.work) { window.history.pushState({ work: true }, ""); }
}

/* Back to the start screen: by going back that step, if there is one. */
function leaveWork(showStart) {
  if (window.history.state?.work) { window.history.back(); } else { showStart(); }
}

/* ---------- showing a case ---------- */

/* Only CourtListener links are ever shown; anything else in a file is not. */
const safeUrl = (url) => (typeof url === "string" && url.startsWith(CL) ? url : "");

function fillCaseHeader(titleId, metaId, linkId, info) {
  $(titleId).textContent = info.case_name;
  $(metaId).textContent = [info.court, info.citation, info.date_filed ? `Filed ${info.date_filed}` : ""]
    .filter(Boolean).join(" · ");
  const link = $(linkId);
  link.textContent = "";
  if (safeUrl(info.url)) {
    link.appendChild(el("a", { href: info.url, target: "_blank", rel: "noopener" }, "Open on CourtListener"));
  }
}

/* The opinion's HTML comes from a file the annotator loaded, so it is
   rebuilt through the allowlists before it is shown. Its ids are prefixed
   so they cannot collide with this page's own. Citation links are dropped
   (their text stays): the only links out are "Open on CourtListener". */
function safeOpinion(markup) {
  const holder = document.createElement("template");
  holder.innerHTML = markup;
  for (const node of holder.content.querySelectorAll("*")) {
    const tag = node.tagName.toLowerCase();
    const href = node.getAttribute("href") || "";
    if (DROP_TAGS.includes(tag)) { node.remove(); continue; }
    if (!SAFE_TAGS.includes(tag) || (tag === "a" && !href.startsWith("#"))) {
      node.replaceWith(...node.childNodes);
      continue;
    }
    for (const attr of [...node.attributes]) {
      const name = attr.name.toLowerCase();
      if (name === "id") {
        node.setAttribute("id", `op-${attr.value}`);
      } else if (name === "href") {
        node.setAttribute("href", `#op-${attr.value.slice(1)}`);
      } else if (name === "class") {
        node.setAttribute("class", attr.value.split(/\s+/).filter((c) => SAFE_CLASSES.includes(c)).join(" "));
      } else if (!SAFE_ATTRS.includes(name)) {
        node.removeAttribute(attr.name);
      }
    }
  }
  return holder.content;
}

/* Scroll one panel so `node` shows: at `frac` of the way down the panel, or,
   without `frac`, just far enough to be seen. A jump, not a glide: the
   flash shows where it landed. */
function scrollWithin(box, node, frac) {
  const b = box.getBoundingClientRect();
  const n = node.getBoundingClientRect();
  const edge = 8;
  let top = box.scrollTop;
  if (frac !== undefined) {
    top += n.top - b.top - b.height * frac;
  } else if (n.top < b.top + edge) {
    top += n.top - b.top - edge;
  } else if (n.bottom > b.bottom - edge) {
    top += Math.min(n.top - b.top - edge, n.bottom - b.bottom + edge);
  } else {
    return;
  }
  box.scrollTo({ top, behavior: "auto" });
}

/* ---------- reading a package ---------- */

const isText = (value) => typeof value === "string";

/* Is this file's content a usable case file? */
function isCaseFile(payload) {
  const t = payload?.case;
  if (payload?.schema !== SCHEMA || !isText(payload.package_id) || !t) { return false; }
  const okTreatments = Array.isArray(payload.treatments) && payload.treatments.length > 0 &&
    payload.treatments.every((x) => isText(x?.label) && isText(x.group) && isText(x.severity));
  const okMentions = Array.isArray(t.mentions) && t.mentions.length > 0 &&
    t.mentions.every((m) => /^m\d+$/.test(m?.mention_id) && isText(m.text) && Number.isInteger(m.index));
  const okCases = isText(t.citing?.case_name) && isText(t.target?.case_name);
  const okAuthorities = Array.isArray(t.authorities) && t.authorities.every((a) => isText(a?.case_name));
  if (!(okTreatments && okMentions && okCases && okAuthorities && isText(t.case_id) && isText(t.html))) { return false; }
  /* every mention must be findable in the opinion */
  const marked = [...safeOpinion(t.html).querySelectorAll("[data-mention-id]")].map((s) => s.getAttribute("data-mention-id"));
  return t.mentions.every((m) => marked.includes(m.mention_id));
}

/* Turn the files of a zip into one package. files: [{ name, payload }]. */
function assemble(files) {
  const good = files.filter((f) => isCaseFile(f.payload));
  if (!good.length) {
    return { error: files.length
      ? "None of the files in that zip are case files for this site. Please choose the package zip file you were sent."
      : "That zip file has no case files in it. Please choose the package zip file you were sent." };
  }
  const id = good[0].payload.package_id;
  /* one file per case: if a case appears twice, the newest save wins */
  const byCase = new Map();
  for (const f of good.filter((x) => x.payload.package_id === id)) {
    const had = byCase.get(f.payload.case.case_id);
    if (!had || (f.payload.saved_at || "") > (had.payload.saved_at || "")) { byCase.set(f.payload.case.case_id, f); }
  }
  const mine = [...byCase.values()].sort((a, b) =>
    (a.payload.position || 0) - (b.payload.position || 0) || a.name.localeCompare(b.name));
  return {
    data: {
      package_id: id,
      title: mine[0].payload.title || "Citator annotator",
      treatments: mine[0].payload.treatments,
      cases: mine.map((f) => ({ ...f.payload.case, file: f.name })),
      builtAt: Object.fromEntries(mine.map((f) => [f.name, f.payload.built_at ?? null])),
    },
    records: mine.flatMap((f) => (Array.isArray(f.payload.records) ? f.payload.records : [])),
    annotator: mine.find((f) => f.payload.annotator)?.payload.annotator || "",
    saved_at: mine.map((f) => f.payload.saved_at || "").sort().pop() || null,
    skipped: files.length - mine.length,
  };
}

function parseFile(name, text) {
  try { return { name, payload: JSON.parse(text) }; } catch { return { name, payload: null }; }
}

const isCandidate = (name) => /\.json$/i.test(name) && !name.startsWith(".");

/* The json files of a zip: the one "Download results" makes, or a zipped
   package folder. Folders inside the zip are looked into. */
async function unzip(file) {
  const buf = await file.arrayBuffer();
  const view = new DataView(buf);
  const decoder = new TextDecoder();
  let end = buf.byteLength - 22;                 /* end of central directory */
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) { end -= 1; }
  if (end < 0) { throw new Error("not a zip"); }
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const files = [];
  for (let n = 0; n < count; n += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) { throw new Error("not a zip"); }
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const path = decoder.decode(new Uint8Array(buf, at + 46, nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    const name = path.split("/").pop();
    if (!isCandidate(name)) { continue; }   /* also skips macOS's hidden "._" twins */
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const bytes = new Uint8Array(buf, start, size);
    if (method === 0) {                          /* stored */
      files.push(parseFile(name, decoder.decode(bytes)));
    } else if (method === 8) {                   /* deflated */
      const plain = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      files.push(parseFile(name, await new Response(plain).text()));
    }
  }
  return files;
}

/* ---------- writing a zip ---------- */

let crcTable = null;

function crc32(bytes) {
  if (!crcTable) {
    crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k += 1) { c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; }
      return c >>> 0;
    });
  }
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) { crc = crcTable[(crc ^ byte) & 0xFF] ^ (crc >>> 8); }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/* A plain (uncompressed) zip of text files: [{ name, text }] -> Blob. */
function zipOf(files) {
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const encoder = new TextEncoder();
  const UTF8_NAMES = 0x0800;
  const parts = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    const data = encoder.encode(file.text);
    const crc = crc32(data);
    const head = new DataView(new ArrayBuffer(30));   /* local file header */
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, UTF8_NAMES, true);
    head.setUint16(8, 0, true);                       /* stored, not compressed */
    head.setUint16(10, time, true);
    head.setUint16(12, date, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, data.length, true);
    head.setUint32(22, data.length, true);
    head.setUint16(26, name.length, true);
    const entry = new DataView(new ArrayBuffer(46));  /* central directory entry */
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, UTF8_NAMES, true);
    entry.setUint16(12, time, true);
    entry.setUint16(14, date, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, data.length, true);
    entry.setUint32(24, data.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    parts.push(head.buffer, name, data);
    central.push(entry.buffer, name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((sum, piece) => sum + piece.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));      /* end of central directory */
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}

/* ---------- keeping things in the browser ---------- */

/* The browser's database. The annotator page keeps the open package, so a
   return visit needs no file; the compare page keeps the two packages it
   was given. */
function withStore(mode, work) {
  return new Promise((resolve) => {
    const done = (value) => resolve(value === undefined ? null : value);
    try {
      const open = indexedDB.open("citator-annotator", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("kept");
      open.onerror = () => done(null);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction("kept", mode);
          const request = work(tx.objectStore("kept"));
          tx.oncomplete = () => { db.close(); done(request?.result); };
          tx.onerror = tx.onabort = () => { db.close(); done(null); };
        } catch { db.close(); done(null); }
      };
    } catch { done(null); }
  });
}

/* ---------- tips ---------- */

/* One tip at a time, pointing at part of the page. The page's own script
   supplies TIPS ([{ id, at, text }]: `at` returns the element a tip points
   at, or several elements to ring together), tipKeep / tipKept (to remember where the tips got to) and
   tipReady (to bring the page into a state the tips can point at). */

const TIP_STAYS_MS = 60000;     /* how long an untouched tip stays up */
let tipAt = -1;
let tipTimer = null;

/* The tips that have something to point at right now. */
const tipTargets = (tip) => [tip.at()].flat().filter((node) => node?.getClientRects().length);
const tour = () => TIPS.filter((tip) => tipTargets(tip).length);

function showTip(n) {
  clearTip();
  tipReady();
  const tips = tour();
  if (n >= tips.length) { tipAt = -1; tipKeep("tip-at", ""); hideTip(); return; }
  tipAt = n;
  const tip = tips[n];
  const targets = tipTargets(tip);
  const target = targets[0];
  if (targets.length === 1) {
    target.classList.add("tip-target");
  } else {
    /* several things at once: one ring drawn around them all */
    const boxes = targets.map((node) => node.getBoundingClientRect());
    const left = Math.min(...boxes.map((b) => b.left));
    const top = Math.min(...boxes.map((b) => b.top));
    const ring = el("div", { class: "tip-ring", id: "tipRing" });
    ring.style.left = `${left}px`;
    ring.style.top = `${top}px`;
    ring.style.width = `${Math.max(...boxes.map((b) => b.right)) - left}px`;
    ring.style.height = `${Math.max(...boxes.map((b) => b.bottom)) - top}px`;
    document.body.appendChild(ring);
  }
  $("tipText").textContent = typeof tip.text === "function" ? tip.text() : tip.text;
  $("tipCount").textContent = `Tip ${n + 1} of ${tips.length}`;
  $("tipNext").textContent = n === tips.length - 1 ? "Done" : "Next tip";
  $("tipRestart").hidden = n === 0;
  tipKeep("tip-at", tip.id);
  const box = $("tip");
  box.hidden = false;
  const gap = 12;
  const r = target.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  let top = r.top - b.height - gap;
  if (top < 8) { top = Math.min(r.bottom + gap, window.innerHeight - b.height - 8); }
  box.style.top = `${top}px`;
  box.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - b.width - 8))}px`;
  startTipTimer();
}

/* A tip left alone hides itself; "Show tips" brings the tips back. There is
   only ever one countdown, and none while the pointer rests on the tip. */
function startTipTimer() {
  clearTimeout(tipTimer);
  if (!$("tip").matches(":hover")) { tipTimer = setTimeout(hideTip, TIP_STAYS_MS); }
}

/* "Show tips" picks up at the tip that was showing when the tips were last
   hidden, or at the first one once they have all been seen. */
function resumeTips() {
  showTip(Math.max(0, tour().findIndex((tip) => tip.id === tipKept("tip-at"))));
}

function clearTip() {
  clearTimeout(tipTimer);
  document.querySelector(".tip-target")?.classList.remove("tip-target");
  $("tipRing")?.remove();
}

function hideTip(quietly) {
  clearTip();
  tipAt = -1;
  $("tip").hidden = true;
  if (quietly !== true) { tipKeep("tips-seen", "1"); }
}
