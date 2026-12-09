"use strict";

/* Citator annotator: the page's script. build.py inlines it into
   template.html and fills in the four allowlists below.

   One site serves every annotator. The work arrives as a package: a folder
   with one JSON file per case, named <citing id>-<cited id>.json.
   - Chrome and Edge can edit a folder, so answers are written back into
     those files shortly after each change.
   - Other browsers can only read the folder. Answers are kept in browser
     storage, and "Download results" returns the whole package as one zip. */

const SCHEMA = "flp-citator-annotation/4";
const PREFIX = "citator-annotator/v4/";
const CL = "https://www.courtlistener.com/";
const RESOLUTIONS = ["as_tagged", "other_authority", "not_listed", "not_a_citation"];
/* The part of the decision a mention sits in. */
const PARTS = { majority: "Majority or lead opinion", concurrence: "Concurrence", dissent: "Dissent" };
const SAVE_DELAY_MS = 500;      /* a burst of typing becomes one write */
const TOAST_MS = 5000;
const TIP_STAYS_MS = 60000;     /* how long an untouched tip stays up */
const MENTION_AT = 0.3;         /* a selected mention sits this far down the opinion */

/* The opinion-HTML allowlists, the same ones build.py applies. */
const SAFE_TAGS = __SAFE_TAGS__;
const DROP_TAGS = __DROP_TAGS__;
const SAFE_ATTRS = __SAFE_ATTRS__;
const SAFE_CLASSES = __SAFE_CLASSES__;

let pack = null;              /* the open package: { package_id, title, treatments, cases, builtAt } */
let treatments = new Map();   /* label -> treatment */
let folder = null;            /* the package folder, when the browser can edit it */
let state = emptyState();     /* the answers and the place in the package */
let saving = { status: "idle", at: null };
let saveTimer = null;
let saveQueue = Promise.resolve();   /* folder writes run one at a time */
let edits = 0;                /* stamps each unsaved change */
let storageOk = true;
let currentCase = null;
let activeMention = null;
let spans = new Map();        /* mention id -> its element in the opinion */
let items = new Map();        /* mention id -> its row in the side list */
let options = new Map();      /* treatment label -> its button in the panel */
let lastFolder = null;        /* the folder opened on an earlier visit */
let editingName = false;
let tipAt = -1;
let tipTimer = null;

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, text) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) { node.setAttribute(name, value); }
  if (text !== undefined) { node.textContent = text; }
  return node;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function toast(msg) {
  const box = $("toast");
  box.textContent = msg;
  box.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => box.classList.remove("show"), TOAST_MS);
}

function remember(key, value) {
  try { localStorage.setItem(PREFIX + key, value); return true; } catch { return false; }
}

function recall(key) {
  try { return localStorage.getItem(PREFIX + key); } catch { return null; }
}

/* ---------- answers ---------- */

function emptyState() {
  return { annotator: "", records: {}, dirty: {}, hashes: {}, last_export_at: null, ui: { case: null } };
}

function emptyRecord() {
  return { treatments: [], note: "", resolution: "as_tagged", opinion_part: "majority",
           corrected_cited_id: null, corrected_text: "", updated_at: null };
}

const recKey = (caseId, mentionId) => `${caseId}:${mentionId}`;

function recordOf(st, caseId, mentionId) {
  return st.records[recKey(caseId, mentionId)] || emptyRecord();
}

/* The part every mention of a case sits in, when the citing opinion is of
   one kind (a dissent, say). Null when the text may hold several parts (a
   combined opinion): the annotator then says which, mention by mention. */
const fixedPart = (kase) => (Object.hasOwn(PARTS, kase.citing.opinion_part) ? kase.citing.opinion_part : null);

const partOf = (kase, rec) => fixedPart(kase) || rec.opinion_part;

const getRecord = (mentionId) => recordOf(state, currentCase.case_id, mentionId);

/* A mention is done once it has a treatment or has been retagged (the same
   rule as is_done() in shared.py). */
const isDone = (rec) => rec.treatments.length > 0 || rec.resolution !== "as_tagged";

/* A mention retagged to another case takes no treatment. What was picked
   before stays in memory, and comes back if the tag is restored in the same
   visit, but is not shown, counted or saved. */
const effectiveTreatments = (rec) => (rec.resolution === "as_tagged" ? rec.treatments : []);

const currentTreatments = (mentionId) => effectiveTreatments(getRecord(mentionId));

function updateRecord(mentionId, change) {
  const key = recKey(currentCase.case_id, mentionId);
  state.records[key] = { ...emptyRecord(), ...state.records[key], ...change, updated_at: new Date().toISOString() };
  markUnsaved(key);
  saveState();
  if (navigator.storage && navigator.storage.persist && !updateRecord.asked) {
    updateRecord.asked = true;
    navigator.storage.persist();
  }
  refreshMention(mentionId);
  renderProgress();
}

function markUnsaved(key) { state.dirty[key] = (edits += 1); }

function toggleTreatment(mentionId, label) {
  const have = currentTreatments(mentionId);
  updateRecord(mentionId, { treatments: have.some((t) => t.label === label)
    ? have.filter((t) => t.label !== label)
    : [...have, { label, class: "applied" }] });
}

function countDone(st = state, data = pack) {
  let total = 0;
  let done = 0;
  for (const kase of data.cases) {
    for (const m of kase.mentions) {
      total += 1;
      if (isDone(recordOf(st, kase.case_id, m.mention_id))) { done += 1; }
    }
  }
  return { total, done, cases: data.cases.length };
}

/* Called after every change. With a folder the answers go into the package
   files; otherwise into browser storage. */
function saveState() {
  storageOk = remember(`ui/${pack.package_id}`, JSON.stringify(state.ui));
  storageOk = remember(`state/${pack.package_id}`, JSON.stringify(state)) && storageOk;
  if (folder) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveResults, SAVE_DELAY_MS);
  } else {
    $("storageBanner").hidden = storageOk;
  }
  renderSaveStatus();
}

/* ---------- header ---------- */

/* "3:42 PM" for today, "Dec 8, 3:42 PM" for another day. */
function shortTime(iso) {
  const when = new Date(iso);
  const time = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (when.toDateString() === new Date().toDateString()) { return time; }
  return `${when.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function renderSaveStatus() {
  const waiting = Object.keys(state.dirty).length;
  $("dirtyCount").hidden = waiting === 0;
  $("dirtyCount").textContent = waiting;
  $("exportLabel").textContent = folder ? "Save results" : "Download results";
  let text;
  if (!folder) {
    text = waiting ? `${plural(waiting, "answer")} not yet downloaded`
      : state.last_export_at ? `Downloaded ${shortTime(state.last_export_at)}` : "";
  } else if (saving.status === "error") {
    text = "Not saved to your folder. Click Save results.";
  } else if (waiting || saving.status === "saving") {
    text = "Saving to your folder…";
  } else {
    text = saving.at ? `Last saved ${shortTime(saving.at)}` : "Nothing saved yet";
  }
  $("saveStatus").textContent = text;
  $("saveStatus").classList.toggle("bad", Boolean(folder) && saving.status === "error");
}

function renderProgress() {
  const { total, done } = countDone();
  $("progressText").textContent = `${done} of ${plural(total, "mention")} done`;
  $("progressBar").style.width = `${total ? (100 * done) / total : 0}%`;
  renderRail();
  renderCaseHint(done === total);
}

/* ---------- the package's cases ---------- */

function renderRail() {
  const many = pack.cases.length > 1;
  $("rail").hidden = !many;
  if (!many) { return; }
  $("railTitle").textContent = `${pack.cases.length} cases in your package`;
  const list = $("railList");
  list.textContent = "";
  for (const kase of pack.cases) {
    const done = kase.mentions.filter((m) => isDone(recordOf(state, kase.case_id, m.mention_id))).length;
    const btn = el("button", { type: "button", class: "rail-item", "aria-current": String(kase === currentCase) }, kase.target.case_name);
    btn.appendChild(el("small", {}, `${done} / ${kase.mentions.length} done · in ${kase.citing.case_name}`));
    btn.addEventListener("click", () => { openCase(kase.case_id); saveState(); });
    list.appendChild(btn);
  }
}

/* When every mention of the open case is answered, say so beside the case
   buttons, so "Next case" is not missed. */
function renderCaseHint(allDone) {
  if (pack.cases.length < 2) { return; }
  const caseDone = currentCase.mentions.every((m) => isDone(getRecord(m.mention_id)));
  const hasNext = pack.cases.indexOf(currentCase) < pack.cases.length - 1;
  const hint = $("caseHint");
  hint.hidden = !caseDone;
  hint.classList.toggle("points-on", hasNext && !allDone);
  hint.textContent = allDone ? "Every case in your package is done"
    : hasNext ? "This case is done. Go on to the next one." : "This case is done.";
}

function turnCase(delta) {
  const other = pack.cases[pack.cases.indexOf(currentCase) + delta];
  if (!other) { return; }
  hideTip(true);
  openCase(other.case_id);
  saveState();
}

/* ---------- the opinion ---------- */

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

function openCase(caseId) {
  currentCase = pack.cases.find((t) => t.case_id === caseId) || pack.cases[0];
  state.ui.case = currentCase.case_id;
  activeMention = null;
  $("pop").hidden = true;

  const at = pack.cases.indexOf(currentCase);
  $("caseNav").hidden = pack.cases.length < 2;
  $("caseCount").textContent = `Case ${at + 1} of ${pack.cases.length}`;
  $("casePrev").disabled = at === 0;
  $("caseNext").disabled = at === pack.cases.length - 1;
  fillCaseHeader("opTitle", "opMeta", "opLink", currentCase.citing);
  const kind = isText(currentCase.citing.opinion_type) ? currentCase.citing.opinion_type : "";
  $("opType").textContent = kind;
  $("opType").hidden = !kind;
  fillCaseHeader("mTitle", "mMeta", "mLink", currentCase.target);
  $("mCount").textContent = `${plural(currentCase.mentions.length, "mention")} in this opinion`;

  const opinion = $("opinion");
  opinion.textContent = "";
  opinion.appendChild(safeOpinion(currentCase.html));
  opinion.scrollTop = 0;
  spans = new Map();
  items = new Map();
  const list = $("mentionList");
  list.textContent = "";
  const known = new Map(currentCase.mentions.map((m) => [m.mention_id, m]));
  for (const span of opinion.querySelectorAll("[data-mention-id]")) {
    const m = known.get(span.getAttribute("data-mention-id"));
    if (!m || spans.has(m.mention_id)) { span.removeAttribute("data-mention-id"); continue; }
    spans.set(m.mention_id, span);
    span.classList.add("mention");
    span.setAttribute("data-n", m.index);
    span.setAttribute("tabindex", "0");
    span.setAttribute("role", "button");
  }
  for (const m of currentCase.mentions) {
    const item = el("button", { type: "button", class: "mention-item" });
    item.appendChild(el("span", { class: "mnum" }, m.index));
    const words = el("span", { class: "mention-item-text" });
    words.appendChild(el("span", { class: "mention-item-name" }, m.text));
    words.appendChild(el("small"));
    item.appendChild(words);
    item.addEventListener("click", () => activate(m.mention_id));
    list.appendChild(item);
    items.set(m.mention_id, item);
    refreshMention(m.mention_id);
  }
  renderProgress();
  const first = currentCase.mentions.find((m) => !isDone(getRecord(m.mention_id))) || currentCase.mentions[0];
  activate(first.mention_id);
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

/* ---------- the annotation panel ---------- */

const panelPart = (role) => $("popBody").querySelector(`[data-role="${role}"]`);

function activate(mentionId, byKeyboard = false) {
  const m = currentCase.mentions.find((x) => x.mention_id === mentionId);
  if (!m) { return; }
  activeMention = mentionId;
  for (const [id, span] of spans) { span.classList.toggle("active", id === mentionId); }
  for (const [id, item] of items) { item.setAttribute("aria-current", String(id === mentionId)); }

  /* at either end of a case, Previous / Next carry on into the package's
     neighbouring case */
  const at = currentCase.mentions.indexOf(m);
  const caseAt = pack.cases.indexOf(currentCase);
  const first = at === 0;
  const last = at === currentCase.mentions.length - 1;
  $("popNum").textContent = m.index;
  $("popName").textContent = m.text;
  $("popCount").textContent = `Mention ${m.index} of ${currentCase.mentions.length}` +
    (pack.cases.length > 1 ? ` · case ${caseAt + 1} of ${pack.cases.length}` : "");
  $("prevBtn").disabled = first && caseAt === 0;
  $("nextBtn").disabled = last && caseAt === pack.cases.length - 1;
  $("prevLabel").textContent = first && caseAt > 0 ? "Previous case" : "Previous";
  $("nextLabel").textContent = last && caseAt < pack.cases.length - 1 ? "Next case" : "Next";
  $("popBody").textContent = "";
  $("popBody").appendChild(buildForm(m));
  $("pop").hidden = false;
  refreshMention(mentionId);

  /* the panel sits under the opinion, so the mention goes in its upper part */
  const span = spans.get(mentionId);
  if (span) {
    scrollWithin($("opinion"), span, MENTION_AT);
    span.classList.remove("flash");
    void span.offsetWidth;   /* restart the flash animation */
    span.classList.add("flash");
  }
  scrollWithin($("sideScroll"), items.get(mentionId));
  if (byKeyboard) { options.values().next().value.focus(); }
}

function closePanel() {
  $("pop").hidden = true;
  if (activeMention) {
    spans.get(activeMention)?.classList.remove("active");
    items.get(activeMention).setAttribute("aria-current", "false");
  }
}

function step(delta) {
  const ids = currentCase.mentions.map((m) => m.mention_id);
  let at = ids.indexOf(activeMention);
  if ($("pop").hidden && at !== -1) { activate(ids[at]); return; }
  /* the panel is rebuilt for the next mention: if the keyboard was in it,
     put it back on the first treatment, not nowhere */
  const inPanel = $("popBody").contains(document.activeElement);
  at += delta;
  const other = pack.cases[pack.cases.indexOf(currentCase) + delta];
  if ((at < 0 || at >= ids.length) && other) {
    openCase(other.case_id);
    if (delta < 0) { activate(other.mentions[other.mentions.length - 1].mention_id, inPanel); }
    saveState();
    return;
  }
  activate(ids[Math.max(0, Math.min(ids.length - 1, at))], inPanel);
}

function buildForm(m) {
  const id = m.mention_id;
  const form = el("div", { class: "pop-form" });

  /* in the order the decision is made: first the two checks on the mention
     itself, then the treatments, with the note under them */
  const context = buildRefersTo(id);
  if (!fixedPart(currentCase)) {
    const where = el("div", { class: "part-pick" });
    where.appendChild(el("label", { class: "ref-label", for: "opinionPart" }, "This mention is in the"));
    const part = el("select", { id: "opinionPart", "data-role": "part" });
    for (const [value, text] of Object.entries(PARTS)) { part.appendChild(el("option", { value }, text)); }
    part.addEventListener("change", () => updateRecord(id, { opinion_part: part.value }));
    where.appendChild(part);
    context.appendChild(where);
  }
  form.appendChild(context);
  form.appendChild(buildOptions(id));

  const side = el("div", { class: "pop-note" });
  side.appendChild(el("label", { class: "field", for: "note" }, "Note"));
  const note = el("textarea", { id: "note", "data-role": "note", placeholder: "Why this treatment?" });
  note.addEventListener("input", () => updateRecord(id, { note: note.value }));
  side.appendChild(note);
  form.appendChild(side);
  return form;
}

/* Every treatment stays on show as a button; a click switches it on or
   off. A picked one grows a switch beside it (see renderCourts). */
function buildOptions(id) {
  const box = el("div", { class: "picker-list", id: "treatList", "data-role": "options" });
  const head = el("div", { class: "picker-head" });
  head.appendChild(el("span", { class: "picker-title" }, "Treatment(s)"));
  head.appendChild(el("span", { class: "picker-off", "data-role": "offNote", hidden: "" }));
  const key = el("span", { class: "picker-key" });
  for (const severity of ["Neutral", "Caution", "Warning", "Stop"]) {
    const item = el("span");
    item.appendChild(el("span", { class: `dot dot-${severity}` }));
    item.appendChild(document.createTextNode(` ${severity}`));
    key.appendChild(item);
  }
  head.appendChild(key);
  box.appendChild(head);

  options = new Map();
  const rows = new Map();
  for (const t of pack.treatments) {
    if (!rows.has(t.group)) {
      const row = el("div", { class: "picker-row", role: "group", "aria-label": t.group });
      row.appendChild(el("span", { class: "picker-group" }, t.group));
      rows.set(t.group, row);
      box.appendChild(row);
    }
    const item = el("span", { class: "picker-item" });
    const btn = el("button", { type: "button", class: "picker-opt", "aria-pressed": "false", title: t.severity });
    btn.appendChild(el("span", { class: `dot dot-${t.severity}` }));
    btn.appendChild(el("span", { class: "picker-label" }, t.label));
    btn.addEventListener("click", () => toggleTreatment(id, t.label));
    item.appendChild(btn);
    rows.get(t.group).appendChild(item);
    options.set(t.label, btn);
  }
  return box;
}

/* Which case the mention refers to: one line, opened only to correct it. */
function buildRefersTo(id) {
  const foot = el("div", { class: "pop-foot" });
  const line = el("div", { class: "ref-line", "data-role": "refLine" });
  line.appendChild(document.createTextNode("Refers to "));
  line.appendChild(el("strong", {}, currentCase.target.case_name));
  line.appendChild(document.createTextNode(" · "));
  const change = el("button", { type: "button", class: "linkbtn", "data-role": "change" }, "Change");
  line.appendChild(change);
  foot.appendChild(line);

  const edit = el("div", { class: "ref-edit", "data-role": "refEdit", hidden: "" });
  edit.appendChild(el("label", { class: "ref-label", for: "refersTo" }, "This mention refers to"));
  const pick = el("select", { id: "refersTo", "data-role": "resolution" });
  pick.appendChild(el("option", { value: "as_tagged" }, currentCase.target.case_name));
  const others = el("optgroup", { label: "Another case cited in this opinion" });
  for (const a of currentCase.authorities) {
    if (String(a.cited_id) !== String(currentCase.target.cited_id)) {
      others.appendChild(el("option", { value: `other:${a.cited_id}` }, a.case_name));
    }
  }
  pick.appendChild(others);
  const none = el("optgroup", { label: "Something else" });
  none.appendChild(el("option", { value: "not_listed" }, "A case not in this list…"));
  none.appendChild(el("option", { value: "not_a_citation" }, "Not a citation to any case"));
  pick.appendChild(none);
  edit.appendChild(pick);
  const other = el("input", { type: "text", "data-role": "other", hidden: "", "aria-label": "Which case",
    placeholder: "Which case? Name, citation or CourtListener link" });
  edit.appendChild(other);
  foot.appendChild(edit);

  change.addEventListener("click", () => { line.hidden = true; edit.hidden = false; pick.focus(); });
  pick.addEventListener("change", () => {
    const value = pick.value;
    const isOther = value.startsWith("other:");
    updateRecord(id, {
      resolution: isOther ? "other_authority" : value,
      corrected_cited_id: isOther ? value.slice(6) : null,
      corrected_text: value === "not_listed" ? getRecord(id).corrected_text : "",
    });
  });
  other.addEventListener("input", () => updateRecord(id, { corrected_text: other.value }));
  return foot;
}

function statusOf(rec) {
  if (rec.resolution === "not_a_citation") { return { text: "Not a citation", cls: "badge-violet" }; }
  if (rec.resolution !== "as_tagged") { return { text: "Other case", cls: "badge-violet" }; }
  return isDone(rec) ? { text: "Done", cls: "badge-green" } : { text: "To do", cls: "badge-amber" };
}

/* Bring one mention's highlight, list row and (if open on it) panel in line
   with its saved answer. */
function refreshMention(mentionId) {
  const rec = getRecord(mentionId);
  const m = currentCase.mentions.find((x) => x.mention_id === mentionId);
  const done = isDone(rec);
  const retagged = rec.resolution !== "as_tagged";
  const picked = effectiveTreatments(rec);

  const span = spans.get(mentionId);
  if (span) {
    span.classList.toggle("done", done);
    span.setAttribute("aria-label", `Mention ${m.index}: ${m.text}. ${done ? "Done" : "To do"}. Annotate.`);
  }
  const item = items.get(mentionId);
  item.classList.toggle("done", done);
  const elsewhere = !fixedPart(currentCase) && rec.opinion_part !== "majority" ? `${PARTS[rec.opinion_part]} · ` : "";
  const why = rec.resolution === "not_a_citation" ? "Not a citation" : "Refers to another case";
  item.querySelector("small").textContent = elsewhere + (retagged ? `${why}: no treatment needed`
    : picked.map((t) => t.label + (t.class === "recognized" ? " (another court)" : "")).join(", ") || "To do");

  if (mentionId !== activeMention || !panelPart("options")) { return; }
  const status = statusOf(rec);
  $("popNum").classList.toggle("done", done);
  $("popStatus").className = `badge ${status.cls}`;
  $("popStatus").textContent = status.text;

  /* retagged: the treatment controls are greyed out and switched off */
  const box = panelPart("options");
  box.inert = retagged;
  box.classList.toggle("off", retagged);
  panelPart("offNote").hidden = !retagged;
  panelPart("offNote").textContent = `No treatment needed: ${rec.resolution === "not_a_citation"
    ? "this mention is not a citation" : "this mention refers to another case"}`;
  for (const [label, btn] of options) {
    btn.setAttribute("aria-pressed", String(picked.some((t) => t.label === label)));
  }
  renderCourts(mentionId, picked);

  const part = panelPart("part");
  if (part) {
    part.value = rec.opinion_part;
    part.classList.toggle("flagged", rec.opinion_part !== "majority");
  }
  const note = panelPart("note");
  if (document.activeElement !== note) { note.value = rec.note; }
  panelPart("resolution").value = rec.resolution === "other_authority" ? `other:${rec.corrected_cited_id}` : rec.resolution;
  if (retagged) {
    panelPart("refLine").hidden = true;
    panelPart("refEdit").hidden = false;
  }
  const other = panelPart("other");
  other.hidden = rec.resolution !== "not_listed";
  if (document.activeElement !== other) { other.value = rec.corrected_text; }
}

/* Beside each picked treatment, the switch that says who applied it: this
   court, or another court whose treatment the opinion only reports. */
function renderCourts(mentionId, picked) {
  for (const [label, btn] of options) {
    const item = btn.parentNode;
    item.querySelector(".court-switch")?.remove();
    const mine = picked.find((t) => t.label === label);
    if (!mine || treatments.get(label).recognizable === false) { continue; }
    const pair = el("span", { class: "court-switch", role: "group", "aria-label": `Who applied ${label}` });
    for (const [cls, text] of [["applied", "this court"], ["recognized", "another court"]]) {
      const side = el("button", { type: "button", class: "court-opt", "data-court": label, "data-class": cls,
        "aria-pressed": String(mine.class === cls) }, text);
      side.addEventListener("click", () => {
        updateRecord(mentionId, { treatments: currentTreatments(mentionId).map((x) =>
          (x.label === label ? { label, class: cls } : x)) });
        [...$("treatList").querySelectorAll(".court-opt")]
          .find((b) => b.dataset.court === label && b.dataset.class === cls)?.focus();
      });
      pair.appendChild(side);
    }
    item.appendChild(pair);
  }
}

function onOpinionKeyOrClick(evt) {
  const span = evt.target.closest?.("[data-mention-id]");
  if (!span) { return; }
  const byKeyboard = evt.type === "keydown";
  if (byKeyboard && evt.key !== "Enter" && evt.key !== " ") { return; }
  evt.preventDefault();
  activate(span.getAttribute("data-mention-id"), byKeyboard);
}

function onKey(evt) {
  if (evt.metaKey || evt.ctrlKey || evt.altKey) { return; }
  if (!pack || document.body.classList.contains("is-home") || $("leaveDialog").open) { return; }
  const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(evt.target.tagName);
  if (evt.key === "Escape") {
    if (typing) { evt.target.blur(); } else { closePanel(); }
    return;
  }
  if (typing) { return; }
  /* arrows: left / right for mentions, with Shift for cases. Up and down
     are left alone so they keep scrolling the opinion. */
  if (evt.key === "ArrowRight" || evt.key === "ArrowLeft") {
    evt.preventDefault();
    const way = evt.key === "ArrowRight" ? 1 : -1;
    if (evt.shiftKey) { turnCase(way); } else { step(way); }
    return;
  }
  if ($("pop").hidden || !activeMention) { return; }
  if (evt.key === "t" || evt.key === "n") {
    evt.preventDefault();
    (evt.key === "t" ? options.values().next().value : panelPart("note")).focus();
  }
}

/* ---------- saving ---------- */

/* One case's file: the blank file with the answers filled in. */
function caseFile(data, st, kase) {
  const { file, ...rest } = kase;
  const records = kase.mentions.map((m) => {
    const rec = recordOf(st, kase.case_id, m.mention_id);
    const resolved = rec.resolution === "as_tagged" ? String(kase.target.cited_id)
      : rec.resolution === "other_authority" ? String(rec.corrected_cited_id) : null;
    return {
      case_id: kase.case_id,
      citing_opinion_id: kase.citing.opinion_id,
      citing_cluster_id: kase.citing.cluster_id,
      html_sha256: kase.html_sha256,
      mention_id: m.mention_id,
      mention_index: m.index,
      mention_text: m.text,
      char_start: m.char_start,
      char_end: m.char_end,
      tagged_cited_id: String(kase.target.cited_id),
      resolution: rec.resolution,
      resolved_cited_id: resolved,
      corrected_text: rec.resolution === "not_listed" ? rec.corrected_text : "",
      opinion_part: partOf(kase, rec),
      treatments: effectiveTreatments(rec).map((t) => ({ label: t.label, class: t.class })),
      note: rec.note,
      updated_at: rec.updated_at,
    };
  });
  return { schema: SCHEMA, package_id: data.package_id, position: data.cases.indexOf(kase) + 1,
           title: data.title, built_at: data.builtAt[file] ?? null, annotator: st.annotator.trim(),
           saved_at: new Date().toISOString(), records, treatments: data.treatments, case: rest };
}

const unsavedIn = (st, kase) => Object.keys(st.dirty).filter((key) => key.startsWith(`${kase.case_id}:`));

/* Save now. Saves are queued, so two never write at once, and each works on
   the package that was open when it was asked for. */
function saveResults(byClick = false) {
  saveQueue = saveQueue.then(() => saveNow(byClick === true));
  return saveQueue;
}

async function saveNow(byClick) {
  clearTimeout(saveTimer);
  if (!pack) { return; }
  if (!folder) {
    if (byClick) { downloadResults(); }
    return;
  }
  const dir = folder;
  const data = pack;
  const st = state;
  const changed = data.cases.filter((kase) => unsavedIn(st, kase).length);
  if (!changed.length) {
    if (byClick) { toast("Everything is already saved in your folder."); }
    return;
  }
  const current = () => st === state;
  saving.status = "saving";
  renderSaveStatus();
  try {
    if (!(await allowed(dir, byClick))) { throw new Error("no permission"); }
    for (const kase of changed) {
      const pending = Object.fromEntries(unsavedIn(st, kase).map((key) => [key, st.dirty[key]]));
      const out = await (await dir.getFileHandle(kase.file, { create: true })).createWritable();
      try {
        await out.write(JSON.stringify(caseFile(data, st, kase), null, 1));
        await out.close();
      } catch (err) {
        await out.abort().catch(() => {});
        throw err;
      }
      /* an answer changed again during the write stays unsaved */
      for (const [key, stamp] of Object.entries(pending)) {
        if (st.dirty[key] === stamp) { delete st.dirty[key]; }
      }
      /* the browser's copy now knows these answers reached the folder */
      remember(`state/${data.package_id}`, JSON.stringify(st));
    }
    if (current()) {
      saving = { status: "saved", at: new Date().toISOString() };
      if (byClick) { toast("Saved to your package folder."); }
    }
  } catch {
    if (current()) {
      saving.status = "error";
      showNotice("Your latest answers were not saved to the folder. Click “Save results” to try again. If that fails, click the site title and open the folder again.");
    }
  }
  if (current()) { renderSaveStatus(); }
}

async function allowed(handle, mayAsk) {
  if (!handle.queryPermission) { return true; }
  const want = { mode: "readwrite" };
  if ((await handle.queryPermission(want)) === "granted") { return true; }
  return mayAsk && (await handle.requestPermission(want)) === "granted";
}

/* Without folder saving: the whole package as <package id>.zip, a folder
   of the same name holding every case file, answered or not. One file,
   because browsers block a page from starting several downloads at once. */
function downloadResults() {
  const files = pack.cases.map((kase) => ({
    name: `${pack.package_id}/${kase.file}`,
    text: JSON.stringify(caseFile(pack, state, kase), null, 1),
  }));
  const link = el("a", { href: URL.createObjectURL(zipOf(files)), download: `${pack.package_id}.zip` });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  state.dirty = {};
  state.last_export_at = new Date().toISOString();
  saveState();
  toast(`Downloaded ${pack.package_id}.zip: your whole package with your answers. Send that file back to share your results.`);
}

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

/* ---------- opening a package ---------- */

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

/* Turn the files of a folder into one package. files: [{ name, payload }]. */
function assemble(files) {
  const good = files.filter((f) => isCaseFile(f.payload));
  if (!good.length) {
    return { error: files.length
      ? "None of those files are case files for this site. Please open the package folder you were sent."
      : "That folder has no case files in it. Please open the package folder you were sent." };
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

/* The case files directly inside a folder the browser can edit. */
async function readFolder(handle) {
  const files = [];
  for await (const entry of handle.values()) {
    if (entry.kind === "file" && isCandidate(entry.name)) {
      files.push(parseFile(entry.name, await (await entry.getFile()).text()));
    }
  }
  return files;
}

/* The same, for a folder chosen through a file input (subfolders left out). */
function readPicked(list) {
  const top = [...list].filter((f) => isCandidate(f.name) && (f.webkitRelativePath || f.name).split("/").length <= 2);
  return Promise.all(top.map(async (f) => parseFile(f.name, await f.text())));
}

/* The usable answers among `records`, keyed like state.records, plus a note
   for each one that was dropped. */
function checkRecords(data, records) {
  const kept = {};
  const problems = [];
  for (const r of records) {
    if (!r || !r.updated_at) { continue; }
    const where = `Mention ${r.mention_index} (${r.mention_text})`;
    const kase = data.cases.find((t) => t.case_id === r.case_id);
    const m = kase?.mentions.find((x) => x.mention_id === r.mention_id);
    if (!m) { problems.push(`${where}: not part of this package.`); continue; }
    if (r.mention_text !== m.text || r.html_sha256 !== kase.html_sha256) {
      problems.push(`${where}: the opinion text differs from the one the answer was given on.`);
      continue;
    }
    const picked = Array.isArray(r.treatments) ? r.treatments : [];
    const bad = picked.filter((t) => {
      const def = treatments.get(t?.label);
      return !def || !["applied", "recognized"].includes(t.class) || (t.class === "recognized" && def.recognizable === false);
    });
    if (bad.length || !RESOLUTIONS.includes(r.resolution)) {
      problems.push(`${where}: the saved answer is not one this site understands.`);
      continue;
    }
    kept[recKey(r.case_id, r.mention_id)] = {
      treatments: picked.map((t) => ({ label: t.label, class: t.class })),
      note: isText(r.note) ? r.note : "",
      resolution: r.resolution,
      opinion_part: Object.hasOwn(PARTS, r.opinion_part) ? r.opinion_part : "majority",
      corrected_cited_id: r.resolution === "other_authority" ? r.resolved_cited_id : null,
      corrected_text: isText(r.corrected_text) ? r.corrected_text : "",
      updated_at: r.updated_at,
    };
  }
  return { kept, problems };
}

/* The answers kept in this browser for a package (no folder saving), minus
   any given on a different version of an opinion. */
function browserState(data) {
  let saved = emptyState();
  try { saved = { ...saved, ...JSON.parse(recall(`state/${data.package_id}`)) }; } catch { /* start fresh */ }
  for (const kase of data.cases) {
    const was = saved.hashes[kase.case_id];
    if (was && was !== kase.html_sha256) {
      for (const key of Object.keys(saved.records)) {
        if (key.startsWith(`${kase.case_id}:`)) { delete saved.records[key]; delete saved.dirty[key]; }
      }
    }
    saved.hashes[kase.case_id] = kase.html_sha256;
  }
  return saved;
}

/* With folder saving the folder is the record. The browser's copy only
   brings back answers that never reached the folder (a failed save, or a
   tab closed too soon); they are marked unsaved, so the next save writes
   them. Returns how many came back. */
function recoverUnsaved(data, st) {
  const saved = browserState(data);
  const known = new Set(data.cases.flatMap((kase) => kase.mentions.map((m) => recKey(kase.case_id, m.mention_id))));
  let back = 0;
  for (const key of Object.keys(saved.dirty)) {
    const rec = saved.records[key];
    if (!known.has(key) || !rec?.updated_at || st.records[key]?.updated_at >= rec.updated_at) { continue; }
    st.records[key] = rec;
    st.dirty[key] = (edits += 1);
    back += 1;
  }
  st.hashes = saved.hashes;
  return back;
}

/* Open a package from the files read; `handle` is its folder, if any. */
function openPackage(files, handle) {
  const found = assemble(files);
  if (found.error) { fileFailed(found.error); return false; }
  clearTimeout(saveTimer);
  folder = handle || null;
  saving = { status: "idle", at: handle ? found.saved_at : null };
  pack = found.data;
  treatments = new Map(pack.treatments.map((t) => [t.label, t]));
  const typed = $("homeName").value.trim();
  const { total, cases } = countDone(emptyState());
  const size = `${plural(cases, "case")}, ${plural(total, "mention")}`;
  const { kept, problems } = checkRecords(pack, found.records);
  const fromFiles = Object.keys(kept).length;
  let msg;
  if (folder) {
    /* the folder's files are the record: what they hold is what shows */
    state = { ...emptyState(), records: kept };
    const back = recoverUnsaved(pack, state);
    msg = back
      ? `Welcome back. ${plural(back, "answer")} from your last visit had not reached your folder. ${back === 1 ? "It was" : "They were"} kept in this browser and ${back === 1 ? "is" : "are"} being saved to the folder now.`
      : fromFiles
      ? `Welcome back. ${plural(fromFiles, "answered mention")} found in your folder (${size}).`
      : `Package opened: ${size}. Your answers are saved into the folder as you go.`;
  } else {
    /* browser answers and file answers are merged: the newer one wins */
    state = browserState(pack);
    const hadLocal = Object.keys(state.records).length > 0;
    for (const [key, rec] of Object.entries(kept)) {
      if (!state.records[key] || rec.updated_at > state.records[key].updated_at) { state.records[key] = rec; }
    }
    msg = fromFiles ? `Loaded ${plural(fromFiles, "answered mention")} from the files (${size}).`
      : hadLocal ? "Welcome back. Your saved answers for this package are still here."
      : `Package opened: ${size}. In this browser your answers are kept in the browser, not in the folder. “Download results” downloads your whole package, with your answers, as one zip file.`;
    keepPackage();
  }
  if (found.skipped) {
    problems.unshift(`${plural(found.skipped, "other file")} ignored (not a case file for this package, or a second copy of a case).`);
  }
  /* answers already in the files keep the name they were saved under */
  state.annotator = found.annotator || state.annotator || typed;
  try { state.ui = JSON.parse(recall(`ui/${pack.package_id}`)) || state.ui; } catch { /* start at the top */ }
  if (typed) { remember("name", typed); remember("name-set", "1"); }
  enterPackage();
  saveState();
  showNotice(msg, problems);
  if (!recall("tips-seen")) { showTip(0); }
  return true;
}

function enterPackage() {
  $("annotator").textContent = state.annotator;
  $("packageLabel").textContent = pack.package_id + (folder ? ` · folder “${folder.name}”` : "");
  $("storageBanner").hidden = Boolean(folder) || storageOk;
  document.title = pack.title;
  document.body.classList.remove("is-home");
  openCase(state.ui.case);
  renderSaveStatus();
}

function fileFailed(msg) {
  if (document.body.classList.contains("is-home")) {
    $("homeError").textContent = msg;
    $("homeError").hidden = false;
  } else {
    showNotice(msg);
  }
}

function showNotice(msg, problems = []) {
  const box = $("noticeMsg");
  box.textContent = msg;
  if (problems.length) {
    const list = el("ul");
    for (const problem of problems) { list.appendChild(el("li", {}, problem)); }
    box.appendChild(list);
  }
  $("noticeBanner").hidden = false;
}

/* The browser's database remembers which folder was open (so a return
   visit goes straight back to it) and, without folder saving, the package. */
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

const keepFolder = (handle) => withStore("readwrite", (store) => { store.delete("package"); return store.put(handle, "folder"); });
const keptFolder = () => withStore("readonly", (store) => store.get("folder"));
const keptPackage = () => withStore("readonly", (store) => store.get("package"));

function keepPackage() {
  const data = pack;   /* the write happens later; hold on to this package */
  return withStore("readwrite", (store) => { store.delete("folder"); return store.put(data, "package"); });
}

/* ---------- welcome page ---------- */

/* How many answers are waiting: to be downloaded, or (after a failed save)
   to be written to the folder. */
const unsavedCount = () => (pack ? Object.keys(state.dirty).length : 0);

function wantName() {
  if ($("homeName").value.trim()) {
    remember("name", $("homeName").value.trim());
    return true;
  }
  fileFailed("Please enter your name first.");
  $("homeName").focus();
  return false;
}

/* "Open your package folder" on the welcome page and "Open another
   package" in the header both come here. */
async function pickFolder(sure = false) {
  if (!wantName()) { return; }
  if (folder) { await saveResults(); }
  const waiting = unsavedCount();
  if (waiting && sure !== true) {
    const verb = folder ? "saved" : "downloaded";
    $("leaveTitle").textContent = folder ? "Save your results first?" : "Download your results first?";
    $("leaveText").textContent = `You have ${plural(waiting, "answer")} in ${pack.package_id} that ${waiting === 1 ? "has" : "have"} not been ${verb} yet. ${folder ? "Save" : "Download"} your results before you open another package.`;
    $("leaveSave").textContent = folder ? "Save results" : "Download results";
    $("leaveSave").hidden = false;
    $("leaveOpen").textContent = "Open another package anyway";
    $("leaveDialog").showModal();
    return;
  }
  /* browsers that cannot edit a folder can still read one */
  if (typeof window.showDirectoryPicker !== "function") { $("fileInput").click(); return; }
  try {
    await useFolder(await window.showDirectoryPicker({ mode: "readwrite" }));
  } catch (err) {
    if (err?.name !== "AbortError") {   /* AbortError: the annotator cancelled */
      fileFailed("The folder chooser could not be opened. Please click the button again.");
    }
  }
}

async function useFolder(handle) {
  try {
    if (!(await allowed(handle, true))) {
      fileFailed("The browser was not given permission to edit that folder, so answers could not be saved. Please open the folder again and choose “Edit files” or “Allow”.");
      return false;
    }
    if (!openPackage(await readFolder(handle), handle)) { return false; }
    lastFolder = handle;
    keepFolder(handle);
    return true;
  } catch {
    fileFailed("That folder could not be opened. Please try again.");
    return false;
  }
}

/* Change the annotator's name. Every answered case is marked unsaved, so
   the new name is written to the folder, or goes into the next download. */
function changeName() {
  const name = $("homeName").value.trim();
  if (!name) { fileFailed("Please enter your name."); $("homeName").focus(); return; }
  remember("name", name);
  editingName = false;
  if (pack && name !== state.annotator) {
    state.annotator = name;
    $("annotator").textContent = name;
    for (const [key, rec] of Object.entries(state.records)) {
      if (rec.updated_at) { markUnsaved(key); }
    }
    saveState();
  }
  showHome();
  toast(`Your name is now ${name}.` + (pack && !folder && unsavedCount() ? " Download your results again so they carry the new name." : ""));
}

function showHome() {
  hideTip(true);
  document.body.classList.add("is-home");
  document.body.classList.toggle("can-folder", typeof window.showDirectoryPicker === "function");
  $("homeError").hidden = true;

  /* the name is entered once: after the first package has been opened with
     it, it is shown, with a link to change it */
  const fixed = recall("name-set") === "1" && Boolean(recall("name"));
  const current = pack && state.annotator ? state.annotator : recall("name") || "";
  if (fixed && !editingName) { $("homeName").value = current; }
  else if (!$("homeName").value) { $("homeName").value = current; }
  $("homeName").hidden = $("homeNameLabel").hidden = fixed && !editingName;
  $("homeNameEdit").hidden = !(fixed && editingName);
  const who = $("homeWho");
  who.hidden = !fixed || editingName;
  who.textContent = "";
  if (fixed) {
    who.appendChild(document.createTextNode("Annotating as "));
    who.appendChild(el("strong", {}, current));
    who.appendChild(document.createTextNode(" · "));
    const change = el("button", { type: "button", class: "linkbtn", id: "homeNameChange" }, "Change name");
    change.addEventListener("click", () => { editingName = true; showHome(); $("homeName").focus(); $("homeName").select(); });
    who.appendChild(change);
  }

  /* an open package: what it is, how far along, when it was last saved */
  const waiting = folder ? 0 : unsavedCount();
  $("homeStatus").hidden = !pack;
  $("homeCardText").hidden = Boolean(pack);
  $("homeCardTitle").textContent = pack ? "Your open package" : lastFolder && fixed ? "Welcome back" : "Start here";
  $("homeCardText").textContent = fixed ? "Open the package folder you were sent." : "Enter your name, then open the package folder you were sent.";
  if (pack) {
    const { total, done, cases } = countDone();
    $("homePack").textContent = pack.package_id;
    $("homeFolder").hidden = !folder;
    $("homeFolder").textContent = folder ? `Folder “${folder.name}”` : "";
    $("homeBar").style.width = `${total ? (100 * done) / total : 0}%`;
    $("homeProgress").textContent = `${done} of ${plural(total, "mention")} done · ${plural(cases, "case")}`;
    $("homeSaved").textContent = folder ? (saving.at ? `Last saved ${shortTime(saving.at)}` : "Nothing saved yet")
      : waiting ? "" : state.last_export_at ? `Last downloaded ${shortTime(state.last_export_at)}`
      : "Kept in this browser. Download your results before you stop for the day.";
    $("homeSaved").hidden = !$("homeSaved").textContent;
  }
  /* without folder saving: answers not yet downloaded should come down
     before another package is opened */
  $("homeWarn").hidden = $("homeDownload").hidden = !waiting;
  if (waiting) {
    $("homeWarn").textContent = `You have ${plural(waiting, "answer")} in ${pack.package_id} that you have not downloaded yet. Download your results before you open another package.`;
  }
  $("homeContinue").hidden = !pack;
  $("homeContinue").className = `${waiting ? "btn-outline" : "btn-primary"} btn-big`;
  $("homeReopen").hidden = Boolean(pack) || !lastFolder;
  if (lastFolder) { $("homeReopen").textContent = `Continue with folder “${lastFolder.name}”`; }
  $("homeOpen").textContent = pack || lastFolder ? "Open another package folder" : "Open your package folder";
  $("homeOpen").className = `${pack || lastFolder ? "btn-outline" : "btn-primary"} btn-big`;
}

/* ---------- tips ---------- */

/* First where to find the tips again and the code book, then the page as a
   whole (the package, the citing opinion, the cited case), then how to
   annotate a mention. A tip whose target is not on the page is left out. */
const TIPS = [
  { id: "tips", at: () => $("tipsBtn"),
    text: "These short tips show you around the page. A tip left alone hides by itself. Click “Show tips” here to bring them back at any time, starting from where you left off." },
  { id: "codebook", at: () => $("codebookLink"),
    text: "Start with the code book. It defines every treatment, most with an example that fits and one that does not. Come back to it whenever you are unsure. It opens in a new tab, so you keep your place here." },
  { id: "package", at: () => ($("noticeBanner").hidden ? $("packageLabel") : $("noticeBanner")),
    text: () => {
      const { total, cases } = countDone();
      return `Your package is open. It holds ${plural(cases, "case")} and ${plural(total, "mention")} to annotate.` +
        (folder ? " Your answers are saved into the package folder as you go."
          : " In this browser your answers are kept in the browser, not in the folder: use Download results to get them as one zip file.");
    } },
  { id: "citing", at: () => document.querySelector(".op-card > header"),
    text: "This is the citing opinion: the court opinion you are reading. Its full text is below." },
  { id: "cited", at: () => document.querySelector(".side-head"),
    text: "This is the cited case to annotate. Your job is to record how the citing opinion treats this case. Its mentions in the opinion are listed underneath." },
  { id: "mention", at: () => spans.get(activeMention),
    text: "Each highlighted phrase is a mention of the cited case. Yellow means it still needs your answer, green with a tick means it is done. Click any mention to work on it." },
  { id: "refers", at: () => panelPart("refLine"),
    text: "If this mention is not for the cited case, click Change to assign it to its correct case. Such a mention needs no treatment." },
  { id: "part", at: () => panelPart("part")?.parentNode,
    text: "This opinion's text may hold a concurrence or a dissent as well as the majority opinion. If this mention sits in one of those, choose it here." },
  { id: "treatments", at: () => $("treatList"),
    text: "Read the mention in its surrounding context, then click every treatment that applies. Click a treatment again to remove it." },
  { id: "court", at: () => $("treatList"),
    text: "Each treatment you pick, except “Cited by”, shows a switch beside it. If the opinion is only reporting what a different court did to the case, click “another court” on that treatment." },
  { id: "note", at: () => panelPart("note"),
    text: "Add a short note when your choice needs explaining. Notes are optional." },
  { id: "next", at: () => $("nextBtn"),
    text: "Next moves to the following mention and scrolls the opinion to it. Previous goes back." },
  { id: "cases", at: () => $("caseNav"),
    text: "Your package has more than one case. These buttons move between them, and the count shows where you are. The list of cases is also at the bottom of the panel on the right." },
  { id: "save", at: () => $("saveGroup"),
    text: () => (folder
      ? "Your answers are saved into your package folder as you go. You can also click Save results to save them right away. When you are done, send the package folder back."
      : "Your answers are kept in this browser as you go. Click Download results to download your whole package, with your answers, as one zip file. When you are done, send that zip file back.") },
];

/* The tips that have something to point at right now. */
const tour = () => TIPS.filter((tip) => tip.at()?.getClientRects().length);

function showTip(n) {
  clearTip();
  if ($("pop").hidden) { activate(activeMention || currentCase.mentions[0].mention_id); }
  const tips = tour();
  if (n >= tips.length) { tipAt = -1; remember("tip-at", ""); hideTip(); return; }
  tipAt = n;
  const tip = tips[n];
  const target = tip.at();
  target.classList.add("tip-target");
  $("tipText").textContent = typeof tip.text === "function" ? tip.text() : tip.text;
  $("tipCount").textContent = `Tip ${n + 1} of ${tips.length}`;
  $("tipNext").textContent = n === tips.length - 1 ? "Done" : "Next tip";
  $("tipRestart").hidden = n === 0;
  remember("tip-at", tip.id);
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
  showTip(Math.max(0, tour().findIndex((tip) => tip.id === recall("tip-at"))));
}

function clearTip() {
  clearTimeout(tipTimer);
  document.querySelector(".tip-target")?.classList.remove("tip-target");
}

function hideTip(quietly) {
  clearTip();
  tipAt = -1;
  $("tip").hidden = true;
  if (quietly !== true) { remember("tips-seen", "1"); }
}

/* ---------- start ---------- */

function wire() {
  $("brand").addEventListener("click", showHome);
  $("loadBtn").addEventListener("click", () => pickFolder());
  $("exportBtn").addEventListener("click", () => saveResults(true));
  $("tipsBtn").addEventListener("click", resumeTips);
  $("tipNext").addEventListener("click", () => showTip(tipAt + 1));
  $("tipRestart").addEventListener("click", () => showTip(0));
  $("tipSkip").addEventListener("click", hideTip);
  $("tip").addEventListener("mouseenter", () => clearTimeout(tipTimer));
  $("tip").addEventListener("mouseleave", () => { if (tipAt !== -1) { startTipTimer(); } });
  $("homeOpen").addEventListener("click", () => pickFolder());
  $("homeReopen").addEventListener("click", () => { if (wantName()) { useFolder(lastFolder); } });
  $("homeContinue").addEventListener("click", () => document.body.classList.remove("is-home"));
  $("homeDownload").addEventListener("click", () => saveResults(true).then(showHome));
  $("homeNameSave").addEventListener("click", changeName);
  $("homeNameCancel").addEventListener("click", () => { editingName = false; showHome(); });
  $("homeName").addEventListener("keydown", (evt) => {
    if (evt.key !== "Enter") { return; }
    if (editingName) { changeName(); } else { (lastFolder && !pack ? $("homeReopen") : $("homeOpen")).click(); }
  });
  $("leaveCancel").addEventListener("click", () => $("leaveDialog").close());
  $("leaveOpen").addEventListener("click", () => { $("leaveDialog").close(); pickFolder(true); });
  $("leaveSave").addEventListener("click", async () => {
    await saveResults(true);
    if (unsavedCount()) { return; }   /* the save failed; its notice says so */
    $("leaveText").textContent = `Your results have been ${folder ? "saved" : "downloaded"}. You can now open another package.`;
    $("leaveSave").hidden = true;
    $("leaveOpen").textContent = "Open another package";
    if (document.body.classList.contains("is-home")) { showHome(); }
  });
  $("fileInput").addEventListener("change", async () => {
    const list = [...$("fileInput").files];
    $("fileInput").value = "";
    if (list.length) { openPackage(await readPicked(list), null); }
  });
  $("noticeDismiss").addEventListener("click", () => { $("noticeBanner").hidden = true; });
  $("opinion").addEventListener("click", onOpinionKeyOrClick);
  $("opinion").addEventListener("keydown", onOpinionKeyOrClick);
  $("casePrev").addEventListener("click", () => turnCase(-1));
  $("caseNext").addEventListener("click", () => turnCase(1));
  $("prevBtn").addEventListener("click", () => step(-1));
  $("nextBtn").addEventListener("click", () => step(1));
  $("popClose").addEventListener("click", closePanel);
  document.addEventListener("keydown", onKey);
  /* leaving the page: write anything still waiting, and ask the annotator
     to stay while answers are not yet in the folder */
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && folder) { saveResults(); }
  });
  window.addEventListener("beforeunload", (evt) => {
    if (folder && (unsavedCount() || saving.status === "saving")) { evt.preventDefault(); }
  });
}

/* A return visit goes straight back to the folder if the browser still
   allows it, else offers it on the welcome page; without folder saving, it
   brings back the package kept in the browser. */
async function init() {
  storageOk = remember("probe", "1");
  wire();
  showHome();
  const handle = await keptFolder();
  if (handle?.queryPermission) {
    lastFolder = handle;
    showHome();
    return (await allowed(handle, false)) ? useFolder(handle) : false;
  }
  const kept = await keptPackage();
  if (!Array.isArray(kept?.cases) || !isText(kept.package_id)) { return false; }
  pack = kept;
  treatments = new Map(pack.treatments.map((t) => [t.label, t]));
  state = browserState(pack);
  enterPackage();
  return true;
}

/* The tests wait on this before they drive the page. */
const ready = init();
