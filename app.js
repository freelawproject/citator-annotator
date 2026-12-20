/* Citator annotator: the annotator page's script. build.py inlines it
   into template.html, after common.js.

   One site serves every annotator. The work arrives as a package: a zip
   file holding one JSON file per case, named <citing id>-<cited id>.json.
   The page only reads it. Answers are kept in browser storage as they are
   given, and "Download results" returns the whole package, with the
   answers, as a zip of the same shape: what goes in is what comes out. */

const PREFIX = "citator-annotator/v4/";
const TOAST_MS = 5000;
const MENTION_AT = 0.3;         /* a selected mention sits this far down the opinion */

let pack = null;              /* the open package: { package_id, title, treatments, cases, builtAt } */
let treatments = new Map();   /* label -> treatment */
let state = emptyState();     /* the answers and the place in the package */
let edits = 0;                /* stamps each unsaved change */
let storageOk = true;
let noticeKind = "";          /* what the notice on show is about */
let leaveGo = null;           /* what going ahead does, in the dialog on show */
let currentCase = null;
let activeMention = null;
let spans = new Map();        /* mention id -> its element in the opinion */
let items = new Map();        /* mention id -> its row in the side list */
let options = new Map();      /* treatment label -> its button in the panel */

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
  return { annotator: "", records: {}, dirty: {}, hashes: {}, last_export_at: null,
    ui: { case: null, mention: null } };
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

/* Called after every change: the answers go into browser storage. */
function saveState() {
  storageOk = remember(`ui/${pack.package_id}`, JSON.stringify(state.ui));
  storageOk = remember(`state/${pack.package_id}`, JSON.stringify(state)) && storageOk;
  $("storageBanner").hidden = storageOk;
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
  $("saveStatus").textContent = waiting ? `${plural(waiting, "answer")} not yet downloaded`
    : state.last_export_at ? `Downloaded ${shortTime(state.last_export_at)}` : "";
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

/* `mentionId`, when given, is the mention to open on (where an earlier
   visit left off); otherwise the first one still to do. */
function openCase(caseId, mentionId) {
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
  const first = known.get(mentionId) || currentCase.mentions.find((m) => !isDone(getRecord(m.mention_id))) ||
    currentCase.mentions[0];
  activate(first.mention_id);
}

/* ---------- the annotation panel ---------- */

const panelPart = (role) => $("popBody").querySelector(`[data-role="${role}"]`);

function activate(mentionId, byKeyboard = false) {
  const m = currentCase.mentions.find((x) => x.mention_id === mentionId);
  if (!m) { return; }
  activeMention = mentionId;
  state.ui.mention = mentionId;   /* a reload comes back to this mention */
  remember(`ui/${pack.package_id}`, JSON.stringify(state.ui));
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
    /* an answer given and then taken back leaves the mention untouched */
    const blank = !isDone(rec) && !rec.note.trim() && partOf(kase, rec) === (fixedPart(kase) || "majority");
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
      updated_at: blank ? null : rec.updated_at,
    };
  });
  return { schema: SCHEMA, package_id: data.package_id, position: data.cases.indexOf(kase) + 1,
           title: data.title, built_at: data.builtAt[file] ?? null, annotator: st.annotator.trim(),
           saved_at: new Date().toISOString(), records, treatments: data.treatments, case: rest };
}

/* The whole package as <package id>.zip: a folder of the same name holding
   every case file, answered or not. One file, because browsers block a
   page from starting several downloads at once. */
function downloadResults() {
  if (!state.annotator.trim()) {
    showWork();
    showNotice("Please enter your name at the top of the page first: it is saved in your results.", [], "name");
    $("annotatorName").focus();
    return false;
  }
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
  return true;
}

/* ---------- opening a package ---------- */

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

/* The answers kept in this browser for a package, minus any given on a
   different version of an opinion. */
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
  try { saved.ui = { ...saved.ui, ...JSON.parse(recall(`ui/${data.package_id}`)) }; } catch { /* start at the top */ }
  return saved;
}

/* Open a package from the case files read out of its zip. When the zip
   holds one annotator's answers and this browser another's, to the same
   package, the annotator is asked first: `sure` is their go-ahead. */
function openPackage(files, sure = false) {
  const found = assemble(files);
  if (found.error) { fileFailed(found.error); return false; }
  const theirs = found.annotator.trim();
  const here = browserState(found.data);
  const mine = here.annotator.trim();
  if (!sure && theirs && mine && theirs !== mine && found.records.some((r) => r?.updated_at) &&
      Object.values(here.records).some((r) => r.updated_at)) {
    ask({
      title: "These answers are from someone else",
      text: `This zip file holds answers saved by ${theirs}. This browser already holds ${mine}’s answers to ` +
        `${found.data.package_id}. If you open it, the two are combined: for each mention the newer answer is ` +
        `kept, and the name on the results becomes ${theirs}.`,
      go: "Open it anyway",
      then: () => openPackage(files, true),
    });
    return false;
  }
  pack = found.data;
  treatments = new Map(pack.treatments.map((t) => [t.label, t]));
  const { total, cases } = countDone(emptyState());
  const size = `${plural(cases, "case")}, ${plural(total, "mention")}`;
  const { kept, problems } = checkRecords(pack, found.records);
  const fromFiles = Object.keys(kept).length;
  /* the answers kept in the browser and those in the files are merged: the
     newer one wins */
  state = browserState(pack);
  const hadLocal = Object.keys(state.records).length > 0;
  for (const [key, rec] of Object.entries(kept)) {
    if (!state.records[key] || rec.updated_at > state.records[key].updated_at) { state.records[key] = rec; }
  }
  const msg = fromFiles ? `Loaded ${plural(fromFiles, "answered mention")} from the files (${size}).`
    : hadLocal ? "Welcome back. Your saved answers for this package are still here."
    : `Package opened: ${size}. Your answers are kept in this browser as you go. “Download results” downloads your whole package, with your answers, as one zip file.`;
  keepPackage();
  if (found.skipped) {
    problems.unshift(`${plural(found.skipped, "other file")} ignored (not a case file for this package, or a second copy of a case).`);
  }
  /* answers already in the files keep the name they were saved under */
  state.annotator = found.annotator || state.annotator || recall("name") || "";
  enterPackage();
  saveState();
  showNotice(msg, problems);
  if (!recall("tips-seen")) { showTip(0); }
  return true;
}

/* Show the open package. With `home`, the welcome page then stays on show
   (the package is ready behind it). */
function enterPackage(home = false) {
  $("annotatorName").value = state.annotator;
  $("packageLabel").textContent = $("packageLabel").title = pack.package_id;
  $("storageBanner").hidden = storageOk;
  $("noticeBanner").hidden = true;
  document.title = pack.title;
  document.body.classList.remove("is-home");   /* on show, so the opinion can be scrolled into place */
  openCase(state.ui.case, state.ui.mention);
  renderSaveStatus();
  if (home) { showHome(); } else { showWork(); }
}

/* From the welcome page into the package. */
function showWork() {
  document.body.classList.remove("is-home");
  remember("view", "work");
  enterWork();
}

function fileFailed(msg) {
  if (document.body.classList.contains("is-home")) {
    $("homeError").textContent = msg;
    $("homeError").hidden = false;
  } else {
    showNotice(msg);
  }
}

/* `kind` says what the notice is about, so it can be taken down once it no
   longer holds ("name": a name is asked for). */
function showNotice(msg, problems = [], kind = "") {
  noticeKind = kind;
  const box = $("noticeMsg");
  box.textContent = msg;
  if (problems.length) {
    const list = el("ul");
    for (const problem of problems) { list.appendChild(el("li", {}, problem)); }
    box.appendChild(list);
  }
  $("noticeBanner").hidden = false;
}

const keptPackage = () => withStore("readonly", (store) => store.get("package"));

/* The open package is kept in the browser, so a return visit needs no file. */
function keepPackage() {
  const data = pack;   /* the write happens later; hold on to this package */
  return withStore("readwrite", (store) => store.put(data, "package"));
}

/* ---------- welcome page ---------- */

/* How many answers are waiting to be downloaded. */
const unsavedCount = () => (pack ? Object.keys(state.dirty).length : 0);

/* "Choose a zip file" on the welcome page and "Open another package" in
   the header both come here. */
function pickPackage(sure = false) {
  const waiting = unsavedCount();
  if (waiting && sure !== true) {
    ask({
      title: "Download your results first?",
      text: `You have ${plural(waiting, "answer")} in ${pack.package_id} that ${waiting === 1 ? "has" : "have"} not been downloaded yet. Download your results before you open another package.`,
      save: true,
      go: "Open another package anyway",
      then: () => pickPackage(true),
    });
    return;
  }
  $("zipInput").click();
}

/* A question asked in the page before something that cannot be undone.
   `go` names the button that goes ahead and `then` is what it does; with
   `save`, "Download results" is offered first. */
function ask({ title, text, save = false, go, then }) {
  $("leaveTitle").textContent = title;
  $("leaveText").textContent = text;
  $("leaveSave").textContent = "Download results";
  $("leaveSave").hidden = !save;
  $("leaveOpen").textContent = go;
  leaveGo = then;
  $("leaveDialog").showModal();
}

/* The name typed at the top of the page. Every answered mention is marked
   as not yet downloaded, so the next download carries the name. */
function changeName() {
  const name = $("annotatorName").value;
  remember("name", name.trim());
  if (!pack || name.trim() === state.annotator.trim()) { return; }
  state.annotator = name;
  if (noticeKind === "name" && name.trim()) { $("noticeBanner").hidden = true; }
  for (const [key, rec] of Object.entries(state.records)) {
    if (rec.updated_at) { markUnsaved(key); }
  }
  saveState();
}

function showHome() {
  remember("view", "home");   /* a reload comes back here, not into the package */
  hideTip(true);
  document.body.classList.add("is-home");
  $("homeError").hidden = true;
  $("noticeBanner").hidden = true;   /* a notice is about the work it was shown on */
  renderHome();
}

/* The welcome page's card: the open package and what can be done with it. */
function renderHome() {

  /* an open package: what it is, how far along, when it was last downloaded */
  const waiting = unsavedCount();
  $("homeStatus").hidden = !pack;
  $("homeCardText").hidden = Boolean(pack);
  $("homeCardTitle").textContent = pack ? "Your open package" : "Start here";
  $("homeCardText").textContent = "Choose the package you were sent.";
  if (pack) {
    const { total, done, cases } = countDone();
    $("homePack").textContent = pack.package_id;
    $("homeBar").style.width = `${total ? (100 * done) / total : 0}%`;
    $("homeProgress").textContent = `${done} of ${plural(total, "mention")} done · ${plural(cases, "case")}`;
    $("homeSaved").textContent = waiting ? "" : state.last_export_at ? `Last downloaded ${shortTime(state.last_export_at)}`
      : "Kept in this browser. Download your results before you stop for the day.";
    $("homeSaved").hidden = !$("homeSaved").textContent;
  }
  /* answers not yet downloaded should come down before another package is
     opened */
  $("homeWarn").hidden = $("homeDownload").hidden = !waiting;
  if (waiting) {
    $("homeWarn").textContent = `You have ${plural(waiting, "answer")} in ${pack.package_id} that you have not downloaded yet. Download your results before you open another package.`;
  }
  $("homeContinue").hidden = !pack;
  $("homeContinue").className = `${waiting ? "btn-outline" : "btn-primary"} btn-big`;
  /* the same words as on the compare page */
  $("homeOpen").textContent = pack ? "Choose another zip file" : "Choose a zip file";
  $("homeOpen").className = `${pack ? "btn-outline" : "btn-primary"} btn-big`;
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
        " Your answers are kept in this browser as you go: use Download results to get them as one zip file.";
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
    text: "Your answers are kept in this browser as you go. Enter your name, then click Download results to download your whole package, with your answers, as one zip file. When you are done, send that zip file back." },
];

/* What the tips in common.js need from this page. */
const tipKeep = remember;
const tipKept = recall;

/* A tip needs the annotation panel open, to have something to point at. */
function tipReady() {
  if ($("pop").hidden) { activate(activeMention || currentCase.mentions[0].mention_id); }
}

/* ---------- start ---------- */

function wire() {
  $("brand").addEventListener("click", () => leaveWork(showHome));
  /* the browser's Back and Forward buttons, between the two screens */
  window.addEventListener("popstate", () => {
    if (window.history.state?.work && pack) {
      document.body.classList.remove("is-home");
      remember("view", "work");
    } else {
      showHome();
    }
  });
  window.addEventListener("storage", otherTabSaved);
  $("loadBtn").addEventListener("click", () => pickPackage());
  $("exportBtn").addEventListener("click", downloadResults);
  $("tipsBtn").addEventListener("click", resumeTips);
  $("tipNext").addEventListener("click", () => showTip(tipAt + 1));
  $("tipRestart").addEventListener("click", () => showTip(0));
  $("tipSkip").addEventListener("click", hideTip);
  $("tip").addEventListener("mouseenter", () => clearTimeout(tipTimer));
  $("tip").addEventListener("mouseleave", () => { if (tipAt !== -1) { startTipTimer(); } });
  $("homeOpen").addEventListener("click", () => pickPackage());
  $("zipInput").addEventListener("change", async () => {
    const file = $("zipInput").files[0];
    $("zipInput").value = "";
    if (!file) { return; }
    try {
      openPackage(await unzip(file));
    } catch {
      fileFailed("That zip file could not be read. Please choose the package zip file you were sent.");
    }
  });
  $("homeContinue").addEventListener("click", showWork);
  $("homeDownload").addEventListener("click", () => { if (downloadResults()) { renderHome(); } });
  $("annotatorName").addEventListener("input", changeName);
  $("leaveCancel").addEventListener("click", () => $("leaveDialog").close());
  $("leaveOpen").addEventListener("click", () => { $("leaveDialog").close(); leaveGo(); });
  $("leaveSave").addEventListener("click", () => {
    if (!downloadResults()) { $("leaveDialog").close(); return; }
    $("leaveTitle").textContent = "Your results are downloaded";
    $("leaveText").textContent = "You can now open another package.";
    $("leaveSave").hidden = true;
    $("leaveOpen").textContent = "Open another package";
    if (document.body.classList.contains("is-home")) { renderHome(); }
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
  /* answers live in browser storage, so the page can be closed at any time;
     only where storage is blocked is there something to lose */
  window.addEventListener("beforeunload", (evt) => {
    if (!storageOk && unsavedCount()) { evt.preventDefault(); }
  });
}

/* The site open in a second tab on the same package: each tab takes up
   the other's answers as they are saved, so that neither writes an older
   copy over them. This tab keeps its own place in the package. */
function otherTabSaved(evt) {
  if (!pack || !evt.newValue || evt.key !== `${PREFIX}state/${pack.package_id}`) { return; }
  const ui = state.ui;
  state = browserState(pack);
  state.ui = ui;
  edits = Math.max(edits, ...Object.values(state.dirty));
  if (document.activeElement !== $("annotatorName")) { $("annotatorName").value = state.annotator; }
  for (const m of currentCase.mentions) { refreshMention(m.mention_id); }
  renderProgress();
  renderSaveStatus();
  if (document.body.classList.contains("is-home")) { renderHome(); }
}

/* A return visit brings back the package kept in the browser, with its
   answers. */
async function init() {
  storageOk = remember("probe", "1");
  wire();
  /* the welcome page stays on show when it was on show last time, and when
     arriving from the compare page; the package is opened all the same */
  const home = recall("view") === "home" || askedForHome();
  showHome();
  const kept = await keptPackage();
  if (!Array.isArray(kept?.cases) || !isText(kept.package_id)) { return false; }
  pack = kept;
  treatments = new Map(pack.treatments.map((t) => [t.label, t]));
  state = browserState(pack);
  enterPackage(home);
  return true;
}

/* The tests wait on this before they drive the page. */
const ready = init();
