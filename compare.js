/* Citator annotator: the compare page's script. build.py inlines it into
   compare_template.html, after common.js.

   The page reads two copies of a package, each answered by a different
   annotator, and shows the two answers to every mention side by side. An
   adjudicator can pick the final answer where they differ and download the
   result as a third package. The two packages are only read. A copy of
   each, and the adjudicator's choices, are kept in the browser so that a
   reload comes back to the same place. */

const KEPT = "citator-annotator/compare/v1/";

const MENTION_AT = 0.3;       /* a selected mention sits this far down the opinion */
const ORDINAL = ["first", "second"];
const STATUS = {
  same: { text: "Same", cls: "badge-green" },
  diff: { text: "Different", cls: "badge-amber" },
  none: { text: "No answers", cls: "badge-grey" },
};

const sides = [null, null];   /* each: { source, data, annotator, saved_at, answers } */
let names = ["", ""];         /* what each side is called on the page */
let treatments = new Map();   /* label -> treatment */
let cases = [];               /* the cases both packages hold: [{ kase, rows }] */
let current = null;           /* the entry of `cases` on show */
let activeMention = null;
let spans = new Map();        /* mention id -> its element in the opinion */
let items = new Map();        /* mention id -> its row in the side list */
let decisions = {};           /* "case:mention" -> { picks: { line id: 0 | 1 }, note, sig, done?, own? } */
let noticeKind = "";          /* what the notice on show is about */
let decisionsKey = "";        /* where this pair's decisions are kept in the browser */

/* ---------- reading the two packages ---------- */

const fixedPart = (kase) => Object.hasOwn(PARTS, kase.citing.opinion_part);

/* One saved record, reduced to what is compared and shown. */
function answerOf(r) {
  const resolution = RESOLUTIONS.includes(r.resolution) ? r.resolution : "as_tagged";
  const picked = resolution === "as_tagged" && Array.isArray(r.treatments)
    ? r.treatments.filter((t) => isText(t?.label))
        .map((t) => ({ label: t.label, class: t.class === "recognized" ? "recognized" : "applied" }))
    : [];
  return {
    resolution,
    cited: resolution === "other_authority" ? String(r.resolved_cited_id) : null,
    other: isText(r.corrected_text) ? r.corrected_text : "",
    part: Object.hasOwn(PARTS, r.opinion_part) ? r.opinion_part : "majority",
    treatments: picked,
    note: isText(r.note) ? r.note.trim() : "",
    /* the annotator page's rule for a finished mention */
    answered: picked.length > 0 || resolution !== "as_tagged",
  };
}

const slotPart = (n, role) => $(`slot${n}`).querySelector(`[data-role="${role}"]`);

function slotError(n, msg) {
  slotPart(n, "error").textContent = msg;
  slotPart(n, "error").hidden = !msg;
}

/* Take the files read for one side. `source` says where they came from.
   The files are also kept in the browser, so that opening the page again
   brings both packages back; `kept` is true when that is where they came
   from. */
function loadSide(n, files, source, kept = false) {
  const found = assemble(files);
  if (found.error) {
    slotError(n, files.length
      ? "None of the files in that zip are case files for this site. Please choose a package zip file."
      : "That zip file has no case files in it. Please choose a package zip file.");
    return false;
  }
  slotError(n, "");
  const answers = new Map();
  for (const r of found.records) {
    const kase = found.data.cases.find((c) => c.case_id === r?.case_id);
    const m = kase?.mentions.find((x) => x.mention_id === r.mention_id);
    /* as on the annotator page: an answer given on another text is not used */
    if (!m || !r.updated_at || r.html_sha256 !== kase.html_sha256 || r.mention_text !== m.text) { continue; }
    answers.set(`${r.case_id}:${r.mention_id}`, answerOf(r));
  }
  sides[n] = { source, data: found.data, annotator: found.annotator.trim(), saved_at: found.saved_at, answers,
    keptAt: kept || null };
  if (!kept) { withStore("readwrite", (store) => store.put({ files, source, at: new Date().toISOString() }, `compare${n}`)); }
  cases = [];      /* the comparison on show, if any, was of other packages */
  current = null;
  renderSlot(n);
  $("forgetBtn").hidden = false;
  return true;
}

function renderSlot(n) {
  const side = sides[n];
  const total = side.data.cases.reduce((sum, kase) => sum + kase.mentions.length, 0);
  const done = [...side.answers.values()].filter((a) => a.answered).length;
  slotPart(n, "who").textContent = side.annotator || "No annotator name";
  slotPart(n, "what").textContent = `${side.data.package_id} · ${side.source}` + (side.keptAt
    ? ` · as read on ${new Date(side.keptAt).toLocaleString()}. Choose it again to read it afresh.` : "");
  slotPart(n, "done").textContent = `${done} of ${plural(total, "mention")} answered`;
  slotPart(n, "saved").textContent = side.saved_at
    ? `Last saved ${new Date(side.saved_at).toLocaleString()}` : "Never saved";
  slotPart(n, "status").hidden = false;
  slotPart(n, "hint").hidden = true;
  slotPart(n, "zip").textContent = "Choose another zip file";
  slotPart(n, "zip").className = "btn-outline btn-big";
  $("compareBtn").disabled = !(sides[0] && sides[1]);
  $("compareError").hidden = true;
  /* worth a second look, though the comparison can go ahead */
  const warn = [];
  sides.forEach((x, k) => {
    if (x && !x.answers.size) { warn.push(`The ${ORDINAL[k]} package has no answers in it.`); }
  });
  if (sides[0]?.annotator && sides[0].annotator === sides[1]?.annotator) {
    warn.push(`Both packages are from ${sides[0].annotator}. Check that you chose two different annotators’ files.`);
  }
  $("compareWarn").textContent = warn.join(" ");
  $("compareWarn").hidden = !warn.length;
}

async function zipChosen(n) {
  const input = slotPart(n, "zipInput");
  const file = input.files[0];
  input.value = "";
  if (!file) { return; }
  try {
    loadSide(n, await unzip(file), `file “${file.name}”`);
  } catch {
    slotError(n, "That zip file could not be read. Please choose a package zip file.");
  }
}

/* ---------- comparing ---------- */

/* What two finished answers to one mention disagree on: a list of phrases,
   empty when they agree. Notes are shown but not compared. (A mention only
   one annotator answered is a difference too: see rowOf.) */
function differences(kase, a, b) {
  if (a.resolution !== b.resolution || a.cited !== b.cited) { return ["which case the mention refers to"]; }
  if (a.resolution !== "as_tagged") { return []; }
  const why = [];
  if (!fixedPart(kase) && a.part !== b.part) { why.push("the part of the opinion"); }
  const labels = (x) => x.treatments.map((t) => t.label).sort().join("\n");
  if (labels(a) !== labels(b)) {
    why.push("the treatments");
  } else if (a.treatments.some((t) => classIn(b, t.label) !== t.class)) {
    why.push("which court applied a treatment");
  }
  return why;
}

const classIn = (answer, label) => answer.treatments.find((t) => t.label === label)?.class ?? null;

function rowOf(kase, m) {
  const answers = sides.map((side) => side.answers.get(`${kase.case_id}:${m.mention_id}`) || null);
  const done = answers.filter((a) => a?.answered).length;
  const why = done === 2 ? differences(kase, answers[0], answers[1])
    : done === 1 ? [`only ${names[answers[0]?.answered ? 0 : 1]} answered`] : [];
  return { m, answers, why, status: done === 0 ? "none" : why.length ? "diff" : "same" };
}

const caseName = (kase) => `${kase.citing.case_name}, citing ${kase.target.case_name}`;

/* `place`, when given, is where an earlier visit left off. */
function startCompare(place) {
  const [a, b] = sides;
  treatments = new Map([...b.data.treatments, ...a.data.treatments].map((t) => [t.label, t]));
  const same = a.annotator && a.annotator === b.annotator;
  names = sides.map((side, n) => (side.annotator
    ? side.annotator + (same ? ` (${ORDINAL[n]} package)` : "")
    : `${ORDINAL[n][0].toUpperCase()}${ORDINAL[n].slice(1)} package`));

  cases = [];
  const left = [];
  for (const kase of a.data.cases) {
    const other = b.data.cases.find((c) => c.case_id === kase.case_id);
    if (!other) {
      left.push(`${caseName(kase)}: only in the first package.`);
    } else if (other.html_sha256 !== kase.html_sha256) {
      left.push(`${caseName(kase)}: the opinion text is not the same in the two packages.`);
    } else {
      cases.push({ kase, rows: kase.mentions.map((m) => rowOf(kase, m)) });
    }
  }
  for (const kase of b.data.cases) {
    if (!a.data.cases.some((c) => c.case_id === kase.case_id)) {
      left.push(`${caseName(kase)}: only in the second package.`);
    }
  }
  if (!cases.length) {
    $("compareError").textContent = "These two packages have no case in common, so there is nothing to compare. Please choose two copies of the same package.";
    $("compareError").hidden = false;
    return;
  }

  loadDecisions();
  renderStats();
  $("packageLabel").textContent = $("packageLabel").title =
    `Comparing ${names[0]} and ${names[1]} · ${a.data.package_id}` +
    (a.data.package_id === b.data.package_id ? "" : ` and ${b.data.package_id}`);
  showNotice(left.length ? `${plural(left.length, "case")} left out of the comparison:` : "", left);
  document.body.classList.remove("is-home");
  enterWork();
  /* start on the first difference, if there is one */
  const back = cases.find((c) => c.kase.case_id === place?.case_id);
  if (back) {
    openCase(back, back.rows.some((r) => r.m.mention_id === place.mention_id) ? place.mention_id : undefined);
  } else {
    const first = cases.find((c) => c.rows.some((r) => r.status === "diff")) || cases[0];
    openCase(first, (first.rows.find((r) => r.status === "diff") || first.rows[0]).m.mention_id);
  }
  if (!tipKept("tips-seen")) { showTip(0); }
}

/* ---------- adjudicating ---------- */

/* The adjudicator settles each difference between two answers on its own:
   which case the mention refers to, the part of the opinion, every
   treatment only one of them picked and every treatment they gave to
   different courts. Each is a choice between the first annotator's answer
   (0) and the second's (1). */

const rowKey = (entry, row) => `${entry.kase.case_id}:${row.m.mention_id}`;

/* A decision only stands while both answers are the ones it was made on. */
const rowSig = (row) => JSON.stringify(row.answers);

/* A missing answer, read as "the tagged case, no treatment". */
const BLANK = { resolution: "as_tagged", cited: null, other: "", part: null, treatments: [], note: "" };

/* The annotators' notes for the final answer: both, each under its name,
   when they wrote different ones. */
function notesOf(row) {
  const [a, b] = row.answers.map((x) => x?.note || "");
  return !a || !b || a === b ? a || b : `${names[0]}: ${a}\n${names[1]}: ${b}`;
}

/* One mention, line by line: `lines` are the parts of the two answers (the
   case referred to, the part of the opinion, each treatment either picked),
   each { id, label, cells: [first's, second's], differs, active, picked }.
   A line that differs is `active` when it has to be settled; a treatment
   line is not while the case is unsettled, or settled as another case.
   `answer` is the final answer once every active line is settled, or
   once the adjudicator has given an answer of their own (`own`). */
function settle(entry, row) {
  const kase = entry.kase;
  const picks = decisions[rowKey(entry, row)]?.picks || {};
  const pair = row.answers.map((a) => (a?.answered ? a : BLANK));
  const sameCase = pair[0].resolution === pair[1].resolution && pair[0].cited === pair[1].cited;
  /* the answer the case is taken from; null until that is settled */
  const from = sameCase ? pair[0] : pair[picks.refers] || null;
  const live = from?.resolution === "as_tagged";
  const lines = [];
  const line = (id, label, cells, differs, counts, more = {}) => lines.push({ id, label, cells, differs,
    active: differs && counts, picked: differs && counts ? picks[id] ?? null : null,
    /* set aside: the case was settled as one that takes no treatment */
    moot: differs && Boolean(from) && !counts, ...more });
  if (pair.some((a) => a.resolution !== "as_tagged")) {
    line("refers", "Refers to", pair.map((a) => refersToIn(kase, a)), !sameCase, true);
  }
  const answer = from && { resolution: from.resolution, cited: from.cited, other: from.other,
    part: "majority", treatments: [], note: notesOf(row), answered: true };
  /* an answer that points to another case has no part and no treatments */
  const src = pair.map((a) => (a.resolution === "as_tagged" ? a : BLANK));
  if (!fixedPart(kase)) {
    const differs = Boolean(src[0].part && src[1].part && src[0].part !== src[1].part);
    line("part", "In the", src.map((a) => (a.part ? PARTS[a.part] : "–")), differs, live);
    if (live) { answer.part = differs ? src[picks.part]?.part : src[0].part || src[1].part || "majority"; }
  }
  const picked = new Set(src.flatMap((a) => a.treatments.map((t) => t.label)));
  const labels = [...[...treatments.keys()].filter((label) => picked.has(label)),
    ...[...picked].filter((label) => !treatments.has(label))];
  for (const label of labels) {
    const def = treatments.get(label);
    const courts = src.map((a) => classIn(a, label));
    const id = `t:${label}`;
    const differs = courts[0] !== courts[1];
    line(id, label, courts.map((c) => (!c ? "Not picked" : def?.recognizable === false ? "Picked" : courtText(c))),
      differs, live, { severity: def?.severity || "Neutral", courts, court: def?.recognizable !== false,
        /* only one of them picked it: it is left out unless the adjudicator takes it */
        optional: !(courts[0] && courts[1]) });
    const court = differs ? courts[picks[id]] : courts[0];
    if (live && court) { answer.treatments.push({ label, class: court }); }
  }
  const items = lines.filter((x) => x.active);
  /* the adjudicator's own answer, given in place of both, settles it all */
  const own = decisions[rowKey(entry, row)]?.own || null;
  if (own) {
    return { lines, items, open: 0, touched: true, own, draft: own,
      answer: { ...own, note: notesOf(row), answered: true } };
  }
  /* what must be chosen between: not the treatments only one of them picked */
  const open = items.filter((x) => !x.optional && x.picked === null).length;
  /* nothing is final until the adjudicator has had a hand in it */
  const decision = decisions[rowKey(entry, row)];
  const touched = Boolean(decision && (Object.keys(picks).length || decision.done));
  /* `draft` is the answer so far: what they agree on plus what was taken */
  return { lines, items, open, touched, own: null, draft: answer, answer: open || !touched ? null : answer };
}

const courtText = (cls) => (cls === "recognized" ? "another court" : "this court");

/* Is every difference of this mention settled? */
const adjudicated = (entry, row) => row.status === "diff" && Boolean(settle(entry, row).answer);

const decidedCount = () => cases.reduce((sum, entry) =>
  sum + entry.rows.filter((row) => adjudicated(entry, row)).length, 0);

/* Bring back the decisions made earlier on this pair of packages. */
function loadDecisions() {
  decisionsKey = `${KEPT}decisions/${JSON.stringify([sides[0].data.package_id, sides[0].annotator, sides[1].annotator])}`;
  let kept = {};
  try { kept = JSON.parse(localStorage.getItem(decisionsKey)) || {}; } catch { /* start fresh */ }
  decisions = {};
  for (const entry of cases) {
    for (const row of entry.rows) {
      const was = kept[rowKey(entry, row)];
      if (row.status !== "diff" || was?.sig !== rowSig(row) || typeof was.picks !== "object" || !was.picks) { continue; }
      const picks = Object.fromEntries(Object.entries(was.picks).filter(([, side]) => side === 0 || side === 1));
      decisions[rowKey(entry, row)] = { picks, note: isText(was.note) ? was.note : "", sig: was.sig,
        ...(was.done === true ? { done: true } : {}),
        ...(checkedOwn(was.own) ? { own: was.own } : {}) };
    }
  }
}

/* Is this a usable answer of the adjudicator's own? */
function checkedOwn(own) {
  return Boolean(own) && RESOLUTIONS.includes(own.resolution) && Object.hasOwn(PARTS, own.part) &&
    isText(own.other) && Array.isArray(own.treatments) &&
    own.treatments.every((t) => treatments.has(t?.label) && ["applied", "recognized"].includes(t.class));
}

/* Keep something in the browser. Where the browser blocks storage (a
   private window), a banner says that nothing is being kept. */
function keep(key, value) {
  let ok = true;
  try { localStorage.setItem(key, value); } catch { ok = false; }
  $("storageBanner").hidden = ok;
  return ok;
}

function keepDecisions() { keep(decisionsKey, JSON.stringify(decisions)); }

/* The decision on the mention on show, made if there is none yet; null
   when the mention has nothing to settle. */
function decisionHere() {
  const row = rowFor(activeMention);
  if (!row || row.status !== "diff") { return null; }
  const key = rowKey(current, row);
  decisions[key] = decisions[key] || { picks: {}, note: "", sig: rowSig(row) };
  return { row, key, decision: decisions[key] };
}

/* After a change to the decision: save, and redraw what shows it. `focus`
   finds the control to put the keyboard back on. */
function decided(here, focus) {
  const { row, key, decision } = here;
  if (!Object.keys(decision.picks).length && !decision.own && !decision.note && !decision.done) { delete decisions[key]; }
  keepDecisions();
  /* "every difference is settled" may no longer be so */
  if (noticeKind === "download") { $("noticeBanner").hidden = true; }
  renderStats();
  refreshRow(row);
  renderBand(row);
  if (focus) { [...$("popBody").querySelectorAll("button, select")].find(focus)?.focus(); }
}

/* Settle one difference of the mention on show: accept the first
   annotator's answer (0) or the second's (1). Accepting the same one again
   unsettles it. */
function decide(id, side) {
  const here = decisionHere();
  if (!here) { return; }
  const picks = here.decision.picks;
  if (picks[id] === side) {
    delete picks[id];
    delete here.decision.done;
  } else {
    picks[id] = side;
  }
  decided(here, (btn) => btn.dataset.item === id && btn.dataset.side === String(side));
}

/* Take one annotator's answer for everything not yet settled: their side
   of each open difference, and the treatments only they picked. */
function decideRest(side) {
  const here = decisionHere();
  if (!here || here.decision.own) { return; }
  const picks = here.decision.picks;
  for (;;) {
    const next = settle(current, here.row).items.find((x) =>
      x.picked === null && (!x.optional || x.courts[side]));
    if (!next) { break; }
    picks[next.id] = side;
  }
  here.decision.done = true;
  decided(here, (btn) => btn.dataset.rest === String(side));
}

/* Neither is right: the adjudicator gives the answer. It starts from the
   answer so far. Called again, it goes back to choosing between the two. */
function toggleOwn() {
  const here = decisionHere();
  if (!here) { return; }
  if (here.decision.own) {
    delete here.decision.own;
  } else {
    const draft = settle(current, here.row).draft;
    here.decision.own = { resolution: draft?.resolution || "as_tagged", cited: draft?.cited || null,
      other: draft?.other || "", part: draft?.part || "majority",
      treatments: (draft?.treatments || []).map((t) => ({ label: t.label, class: t.class })) };
  }
  decided(here, (btn) => btn.dataset.rest === "own");
}

function changeOwn(change, focus) {
  const here = decisionHere();
  if (!here?.decision.own) { return; }
  Object.assign(here.decision.own, change);
  decided(here, focus);
}

/* One mention's record in the adjudicated package. */
function finalRecord(entry, row, now) {
  const kase = entry.kase;
  const target = String(kase.target.cited_id);
  const decision = decisions[rowKey(entry, row)];
  const settled = row.status === "diff" ? settle(entry, row) : null;
  const answer = row.status === "same" ? { ...row.answers[0], note: notesOf(row) }
    : settled?.answer || null;
  const record = {
    case_id: kase.case_id,
    citing_opinion_id: kase.citing.opinion_id,
    citing_cluster_id: kase.citing.cluster_id,
    html_sha256: kase.html_sha256,
    mention_id: row.m.mention_id,
    mention_index: row.m.index,
    mention_text: row.m.text,
    char_start: row.m.char_start,
    char_end: row.m.char_end,
    tagged_cited_id: target,
    resolution: "as_tagged",
    resolved_cited_id: target,
    corrected_text: "",
    opinion_part: fixedPart(kase) ? kase.citing.opinion_part : "majority",
    treatments: [],
    note: "",
    updated_at: null,
  };
  if (answer) {
    Object.assign(record, {
      resolution: answer.resolution,
      resolved_cited_id: answer.resolution === "as_tagged" ? target : answer.cited,
      corrected_text: answer.resolution === "not_listed" ? answer.other : "",
      opinion_part: fixedPart(kase) ? kase.citing.opinion_part : answer.part,
      treatments: answer.treatments.map((t) => ({ label: t.label, class: t.class })),
      note: answer.note,
      updated_at: now,
    });
  }
  /* how the final answer came about: agreed (both gave it), adjudicated
     (every difference settled; `choices` lists them), own (the adjudicator
     gave an answer in place of both), undecided (some difference still
     open: left blank) or unanswered (neither answered) */
  record.adjudication = {
    decision: row.status === "same" ? "agreed" : row.status === "none" ? "unanswered"
      : settled.own ? "own" : settled.answer ? "adjudicated" : "undecided",
    choices: (settled?.own ? [] : settled?.items || []).filter((x) => x.picked !== null)
      .map((x) => ({ difference: x.label, taken: x.cells[x.picked], from: ORDINAL[x.picked] })),
    note: decision?.note.trim() || "",
  };
  return record;
}

/* The adjudicated package: every compared case, in the package's own file
   format, as one zip. The annotator page and summarize.py can read it. */
function downloadFinal() {
  const who = $("adjName").value.trim();
  if (!who) {
    showNotice("Please enter the adjudicator's name first: it is saved in the adjudicated package.", [], "name");
    $("adjName").focus();
    return;
  }
  const data = sides[0].data;
  const now = new Date().toISOString();
  const folder = `${data.package_id}-adjudicated`;
  const files = cases.map((entry) => {
    const { file, ...rest } = entry.kase;
    return {
      name: `${folder}/${file}`,
      text: JSON.stringify({
        schema: SCHEMA, package_id: data.package_id, position: data.cases.indexOf(entry.kase) + 1,
        title: data.title, built_at: data.builtAt[file] ?? null, annotator: who, saved_at: now,
        adjudicated: { first: names[0], second: names[1] },
        records: entry.rows.map((row) => finalRecord(entry, row, now)),
        treatments: data.treatments, case: rest,
      }, null, 1),
    };
  });
  const link = el("a", { href: URL.createObjectURL(zipOf(files)), download: `${folder}.zip` });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  const open = cases.reduce((sum, entry) =>
    sum + entry.rows.filter((row) => row.status === "diff" && !adjudicated(entry, row)).length, 0);
  showNotice(`Downloaded ${folder}.zip.` + (open
    ? ` ${plural(open, "mention")} still ${open === 1 ? "has" : "have"} a difference to settle and ${open === 1 ? "is" : "are"} left blank in it.`
    : " Every difference is settled."), [], "download");
}

/* ---------- the figures ---------- */

const tally = (rows) => Object.fromEntries(["same", "diff", "none"].map((status) =>
  [status, rows.filter((r) => r.status === status).length]));

function tableRow(table, cells, head = false) {
  const tr = el("tr");
  for (const cell of cells) {
    const td = el(head ? "th" : "td");
    if (cell instanceof Node) { td.appendChild(cell); } else { td.textContent = cell; }
    tr.appendChild(td);
  }
  table.appendChild(tr);
}

/* The tiles above the opinion, and the detail behind "Show details". */
function renderStats() {
  const rows = cases.flatMap((c) => c.rows);
  const all = tally(rows);
  const compared = all.same + all.diff;
  const share = compared ? `${Math.round((100 * all.same) / compared)}%` : "–";
  const tiles = $("tiles");
  tiles.textContent = "";
  for (const [cls, figure, label] of [
    ["", rows.length, `${rows.length === 1 ? "mention" : "mentions"} in ${plural(cases.length, "case")}`],
    ["is-same", all.same, "same"],
    ["is-diff", all.diff, "different"],
    ["is-none", all.none, "not answered"],
    ["", share, "agreement"],
    ...(all.diff ? [["is-decided", `${decidedCount()} of ${all.diff}`, "differing mentions adjudicated"]] : []),
  ]) {
    const tile = el("div", { class: `cmp-tile ${cls}` });
    tile.appendChild(el("strong", {}, figure));
    tile.appendChild(el("span", {}, label));
    tiles.appendChild(tile);
  }
  $("statsLead").textContent = compared
    ? `Agreement is ${share}: of the ${plural(compared, "mention")} that at least one annotator answered, ` +
      `${all.same} ${all.same === 1 ? "has" : "have"} the same answer from both.`
    : "Neither annotator has answered a mention yet.";

  const kinds = ["the treatments", "which court applied a treatment", "which case the mention refers to",
    "the part of the opinion", `only ${names[0]} answered`, `only ${names[1]} answered`];
  const kindTable = $("kindTable");
  kindTable.textContent = "";
  tableRow(kindTable, ["Difference", "Mentions"], true);
  for (const kind of kinds) {
    const n = rows.filter((r) => r.why.includes(kind)).length;
    if (n) { tableRow(kindTable, [kind[0].toUpperCase() + kind.slice(1), n]); }
  }
  kindTable.hidden = !all.diff;
  $("kindNote").textContent = all.diff
    ? "A mention counts in two rows when the two answers differ in two ways." : "No differences.";

  const whoTable = $("whoTable");
  whoTable.textContent = "";
  tableRow(whoTable, ["Annotator", "Answered", "Left blank"], true);
  names.forEach((name, n) => {
    const done = rows.filter((r) => r.answers[n]?.answered).length;
    tableRow(whoTable, [name, `${done} of ${rows.length}`, rows.length - done]);
  });

  const caseTable = $("caseTable");
  caseTable.textContent = "";
  tableRow(caseTable, ["Cited case", "Same", "Different", "Not answered"], true);
  for (const entry of cases) {
    const here = tally(entry.rows);
    const open = el("button", { type: "button", class: "linkbtn" }, entry.kase.target.case_name);
    open.addEventListener("click", () => {
      showDetails(false);
      openCase(entry, entry.rows.find((r) => r.status === "diff")?.m.mention_id);
    });
    tableRow(caseTable, [open, here.same, here.diff, here.none]);
  }
}

function showDetails(open) {
  $("statsMore").hidden = !open;
  $("statsBtn").setAttribute("aria-expanded", String(open));
  $("statsLabel").textContent = open ? "Hide details" : "Show details";
}

/* `kind` says what the notice is about, so it can be taken down once it no
   longer holds. */
function showNotice(msg, problems, kind = "") {
  noticeKind = kind;
  const box = $("noticeMsg");
  box.textContent = msg;
  if (problems.length) {
    const list = el("ul");
    for (const problem of problems) { list.appendChild(el("li", {}, problem)); }
    box.appendChild(list);
  }
  $("noticeBanner").hidden = !msg;
}

/* ---------- showing a case ---------- */

const rowFor = (mentionId) => current.rows.find((r) => r.m.mention_id === mentionId);

/* The line under a mention in the side list. */
function summaryOf(row) {
  if (row.status === "none") { return "Not answered"; }
  if (row.status === "diff") {
    return `Different: ${row.why.join(", ")}` + (adjudicated(current, row) ? " · adjudicated" : "");
  }
  const a = row.answers[0];
  return `Same: ${a.resolution === "as_tagged" ? a.treatments.map((t) => t.label).join(", ") : refersTo(a)}`;
}

function openCase(entry, mentionId) {
  current = entry;
  const kase = entry.kase;
  const at = cases.indexOf(entry);
  $("caseNav").hidden = cases.length < 2;
  $("caseCount").textContent = `Case ${at + 1} of ${cases.length}`;
  $("casePrev").disabled = at === 0;
  $("caseNext").disabled = at === cases.length - 1;
  fillCaseHeader("opTitle", "opMeta", "opLink", kase.citing);
  const kind = isText(kase.citing.opinion_type) ? kase.citing.opinion_type : "";
  $("opType").textContent = kind;
  $("opType").hidden = !kind;
  fillCaseHeader("mTitle", "mMeta", "mLink", kase.target);
  $("mCount").textContent = `${plural(kase.mentions.length, "mention")} in this opinion`;

  const opinion = $("opinion");
  opinion.textContent = "";
  opinion.appendChild(safeOpinion(kase.html));
  opinion.scrollTop = 0;
  spans = new Map();
  items = new Map();
  const list = $("mentionList");
  list.textContent = "";
  for (const span of opinion.querySelectorAll("[data-mention-id]")) {
    const row = rowFor(span.getAttribute("data-mention-id"));
    if (!row || spans.has(row.m.mention_id)) { span.removeAttribute("data-mention-id"); continue; }
    spans.set(row.m.mention_id, span);
    span.classList.add("mention");
    span.classList.toggle("done", row.status === "same");
    span.classList.toggle("unanswered", row.status === "none");
    span.setAttribute("data-n", row.m.index);
    span.setAttribute("tabindex", "0");
    span.setAttribute("role", "button");
  }
  for (const row of entry.rows) {
    const item = el("button", { type: "button", class: `mention-item is-${row.status}` });
    item.appendChild(el("span", { class: "mnum" }, row.m.index));
    const words = el("span", { class: "mention-item-text" });
    words.appendChild(el("span", { class: "mention-item-name" }, row.m.text));
    words.appendChild(el("small"));
    item.appendChild(words);
    item.addEventListener("click", () => activate(row.m.mention_id));
    list.appendChild(item);
    items.set(row.m.mention_id, item);
    refreshRow(row);
  }
  renderRail();
  activate(mentionId || entry.rows[0].m.mention_id);
}

/* Bring one mention's highlight and list row in line with its decision. */
function refreshRow(row) {
  const decided = adjudicated(current, row);
  const summary = summaryOf(row);
  const span = spans.get(row.m.mention_id);
  if (span) {
    span.classList.toggle("decided", decided);
    span.setAttribute("aria-label", `Mention ${row.m.index}: ${row.m.text}. ${summary}.`);
  }
  const item = items.get(row.m.mention_id);
  item.classList.toggle("decided", decided);
  item.querySelector("small").textContent = summary;
}

/* The list of cases, shown when there is more than one. */
function renderRail() {
  $("rail").hidden = cases.length < 2;
  $("railTitle").textContent = `${cases.length} cases compared`;
  const list = $("railList");
  list.textContent = "";
  for (const entry of cases) {
    const count = (status) => entry.rows.filter((r) => r.status === status).length;
    const open = count("none");
    const item = el("button", { type: "button", class: "rail-item", "aria-current": String(entry === current) },
      entry.kase.target.case_name);
    item.appendChild(el("small", {}, `${count("diff")} different · ${count("same")} same` +
      (open ? ` · ${open} not answered` : "")));
    item.addEventListener("click", () => openCase(entry));
    list.appendChild(item);
  }
}

function activate(mentionId) {
  const row = rowFor(mentionId);
  if (!row) { return; }
  activeMention = mentionId;
  keepPlace({ case_id: current.kase.case_id, mention_id: mentionId });
  for (const [id, span] of spans) { span.classList.toggle("active", id === mentionId); }
  for (const [id, item] of items) { item.setAttribute("aria-current", String(id === mentionId)); }

  const at = current.rows.indexOf(row);
  const caseAt = cases.indexOf(current);
  const first = at === 0;
  const last = at === current.rows.length - 1;
  $("popNum").textContent = row.m.index;
  $("popNum").className = `mnum is-${row.status}`;
  $("popName").textContent = row.m.text;
  $("popCount").textContent = `Mention ${row.m.index} of ${current.rows.length}` +
    (cases.length > 1 ? ` · case ${caseAt + 1} of ${cases.length}` : "");
  $("prevBtn").disabled = first && caseAt === 0;
  $("nextBtn").disabled = last && caseAt === cases.length - 1;
  $("prevLabel").textContent = first && caseAt > 0 ? "Previous case" : "Previous";
  $("nextLabel").textContent = last && caseAt < cases.length - 1 ? "Next case" : "Next";
  const more = nextDifference(1);
  $("diffBtn").disabled = !more;
  $("diffBtn").textContent = more ? "Next difference ›"
    : cases.some((c) => c.rows.some((r) => r.status === "diff")) ? "No more differences" : "No differences";
  renderBand(row);
  $("pop").hidden = false;
  $("pop").scrollTop = 0;   /* a new mention starts at the top of its band */

  const span = spans.get(mentionId);
  if (span) {
    scrollWithin($("opinion"), span, MENTION_AT);
    span.classList.remove("flash");
    void span.offsetWidth;   /* restart the flash animation */
    span.classList.add("flash");
  }
  scrollWithin($("sideScroll"), items.get(mentionId));
}

/* ---------- the two answers and the final one ---------- */

function renderBand(row) {
  const status = adjudicated(current, row) ? { text: "Adjudicated", cls: "badge-blue" } : STATUS[row.status];
  $("popStatus").className = `badge ${status.cls}`;
  $("popStatus").textContent = status.text;
  const why = row.why.join(", and ");
  /* the line is cut short where there is no room: the whole of it on hover */
  $("popWhy").textContent = $("popWhy").title = row.status !== "diff" ? ""
    : why.startsWith("only ") ? `O${why.slice(1)} this mention` : `They differ on ${why}`;
  $("popBody").textContent = "";
  $("popBody").appendChild(buildAnswers(row));
}

const refersTo = (answer) => refersToIn(current.kase, answer);

function refersToIn(kase, answer) {
  if (answer.resolution === "not_a_citation") { return "Not a citation to any case"; }
  if (answer.resolution === "not_listed") { return `Another case: ${answer.other || "not named"}`; }
  if (answer.resolution === "other_authority") {
    const found = kase.authorities.find((x) => String(x.cited_id) === answer.cited);
    return `Another case: ${found ? found.case_name : `case ${answer.cited}`}`;
  }
  return kase.target.case_name;
}

/* A treatment as it shows everywhere: its pill, then the court. */
function treatmentPill(label, cls) {
  const def = treatments.get(label);
  const severity = def?.severity || "Neutral";
  const item = el("span", { class: "cmp-treat" });
  const chip = el("span", { class: `chip sev-${severity}`, title: severity });
  chip.appendChild(el("span", { class: `dot dot-${severity}` }));
  chip.appendChild(el("span", { class: "chip-label" }, label));
  item.appendChild(chip);
  if (def?.recognizable !== false) { item.appendChild(el("span", { class: `cmp-court cmp-${cls}` }, courtText(cls))); }
  return item;
}

/* Nothing given on a row. */
const dash = () => el("span", { class: "cmp-text is-blank cmp-dash" }, "–");

/* What one annotator gave on one line, as it shows in a row: the case or
   the part in words, or a treatment as its pill. Null when there is
   nothing to show: the row is then empty in that annotator's card.
   `marked` puts the dark outline on the piece that differs. */
function valueOf(line, side, marked) {
  if (line.id === "refers" || line.id === "part") {
    if (line.cells[side] === "–") { return null; }
    return el("span", { class: `cmp-text${marked ? " cmp-only" : ""}` }, line.cells[side]);
  }
  if (!line.courts[side]) { return null; }
  const pill = treatmentPill(line.label, line.courts[side]);
  if (marked) {
    /* both picked it: only the court differs, so only the court is marked */
    (line.courts[1 - side] && line.court ? pill.lastChild : pill.firstChild).classList.add("cmp-only");
  }
  return pill;
}

/* The label a row carries in each card: treatments share one, on the
   first of them. */
const rowLabel = (line, lines) => (line.id === "refers" || line.id === "part" ? line.label
  : lines.find((x) => x.id.startsWith("t:")) === line ? "Treatments" : "");

/* One cell of the band's grid. The three columns read as three cards. */
function cell(column, label, content, more = "") {
  const box = el("div", { class: `cmp-cell cmp-${column} ${more}` });
  if (label) { box.appendChild(el("span", { class: "cmp-label" }, label)); }
  const value = el("div", { class: "cmp-value" });
  if (content) { value.appendChild(content); }
  box.appendChild(value);
  return box;
}

/* The final answer on one line, as one of three things that look apart:
   - the two agree: their answer, already in, tagged "both" (when `tagged`);
   - they differ and one must be taken (the case, the part, the court): the
     two answers as radio buttons (the card's heading says "Choose one").
     For the court, the treatment itself shows once, with the two courts
     to choose from beside it;
   - a treatment only one of them picked: a tick box, empty and greyed
     until ticked, since it is left out unless the adjudicator keeps it. */
function finalValue(line, tagged) {
  const box = el("div", { class: "cmp-settle" });
  if (!line.differs) {
    box.appendChild(valueOf(line, 0, false) || valueOf(line, 1, false));
    if (tagged) { box.appendChild(el("span", { class: "cmp-tag" }, "both")); }
    return box;
  }
  if (!line.active) {
    box.appendChild(el("span", { class: "cmp-text is-blank" }, line.moot ? "No treatment needed" : "Choose the case first"));
    return box;
  }
  /* the same treatment from both, by different courts: the treatment shows
     once, as agreed, and only the court is there to choose */
  const courtOnly = Boolean(line.courts?.[0] && line.courts[1]);
  if (courtOnly) {
    box.appendChild(treatmentPill(line.label, line.courts[0]).firstChild);
  }
  const options = el("div", { class: "cmp-options", role: "group", "aria-label": `Final answer: ${line.label}` });
  for (const side of line.optional ? [line.courts[0] ? 0 : 1] : [0, 1]) {
    const state = line.picked === side ? "yes" : line.picked === 1 - side ? "no" : "open";
    const btn = el("button", { type: "button", class: `cmp-pick is-${line.optional ? "check" : "radio"} is-${state}`,
      "data-item": line.id, "data-side": side, "aria-pressed": String(state === "yes"),
      title: line.optional ? (state === "yes" ? "In the final answer. Click to leave it out."
        : "Not in the final answer. Click to keep it.") : `Take ${names[side]}’s answer` });
    btn.appendChild(el("span", { class: "cmp-mark", "aria-hidden": "true" }, state === "yes" && line.optional ? "✓" : ""));
    btn.appendChild(courtOnly
      ? el("span", { class: `cmp-court cmp-${line.courts[side]}` }, courtText(line.courts[side]))
      : valueOf(line, side, false));
    btn.appendChild(el("small", {}, line.optional ? `only ${names[side]}` : names[side]));
    btn.addEventListener("click", () => decide(line.id, side));
    options.appendChild(btn);
  }
  box.appendChild(options);
  return box;
}

/* The foot of the final answer's card: the ways to finish it in one go,
   and the adjudicator's note. Null where there is nothing to settle. */
function finalFoot(row, state) {
  if (row.status === "same") { return null; }
  const foot = el("div", { class: "cmp-foot" });
  const ways = el("div", { class: "cmp-ways" });
  const way = (rest, text, key, off, pressed) => {
    const btn = el("button", { type: "button", class: "cmp-way", "data-rest": rest,
      ...(pressed === undefined ? {} : { "aria-pressed": String(pressed) }) }, `${text} `);
    btn.appendChild(el("kbd", {}, key));
    btn.disabled = off;
    ways.appendChild(btn);
    return btn;
  };
  const rest = state.items.some((x) => x.picked !== null);
  names.forEach((name, n) => {
    const btn = way(n, `Use ${name}’s`, String(n + 1), Boolean(state.own));
    btn.title = `Use ${name}’s answer for ${rest ? "everything not yet answered" : "every row that differs"}`;
    btn.addEventListener("click", () => decideRest(n));
  });
  const neither = way("own", "Enter my own", "0", false, Boolean(state.own));
  neither.title = "Neither is right: give your own answer";
  neither.addEventListener("click", toggleOwn);
  const decision = decisions[rowKey(current, row)];
  if (decision) {
    const note = el("input", { type: "text", id: "adjNote", "aria-label": "Adjudicator's note",
      placeholder: "Adjudicator's note (optional)" });
    note.value = decision.note;
    note.addEventListener("input", () => { decision.note = note.value; keepDecisions(); });
    ways.appendChild(note);
  }
  foot.appendChild(ways);
  return foot;
}

/* The rows of the band when the adjudicator gives an answer of their own:
   the same rows, so that the answer fills the final answer's card as it is
   given, plus a row for the case if they changed it and one for each
   treatment neither annotator picked. */
function ownLines(row, state) {
  const own = state.own;
  const lines = [...state.lines];
  const tagged = own.resolution === "as_tagged";
  if (!tagged && !lines.some((x) => x.id === "refers")) {
    lines.unshift({ id: "refers", label: "Refers to", differs: false,
      cells: row.answers.map((a) => (a?.answered ? refersTo(a) : "–")) });
  }
  const extra = tagged ? own.treatments.filter((t) => !lines.some((x) => x.id === `t:${t.label}`)) : [];
  for (const t of extra) {
    lines.push({ id: `t:${t.label}`, label: t.label, differs: false, courts: [null, null] });
  }
  /* always a row to say what became of the treatments */
  if (!lines.some((x) => x.id.startsWith("t:"))) {
    lines.push({ id: "t:", label: "", differs: false, courts: [null, null] });
  }
  return lines;
}

/* The adjudicator's own answer on one row. */
function ownValue(line, own, lines) {
  const tagged = own.resolution === "as_tagged";
  if (line.id === "refers") { return el("span", { class: "cmp-text" }, refersTo(own)); }
  if (line.id === "part") { return tagged ? el("span", { class: "cmp-text" }, PARTS[own.part]) : dash(); }
  const mine = tagged && own.treatments.find((t) => t.label === line.label);
  if (mine) { return treatmentPill(line.label, mine.class); }
  /* on the first treatment row, when there is no treatment at all */
  const none = !tagged ? "No treatment needed" : own.treatments.length ? "" : "No treatment";
  return none && lines.find((x) => x.id.startsWith("t:")) === line
    ? el("span", { class: "cmp-text is-blank" }, none) : dash();
}

/* Neither annotator is right: the adjudicator's own answer, with the same
   controls as the annotator page. */
function ownEditor(own) {
  const kase = current.kase;
  const box = el("div", { class: "cmp-own" });
  const top = el("div", { class: "pop-foot" });
  const refer = el("div", { class: "ref-edit" });
  refer.appendChild(el("label", { class: "ref-label", for: "ownRefers" }, "This mention refers to"));
  const pick = el("select", { id: "ownRefers" });
  pick.appendChild(el("option", { value: "as_tagged" }, kase.target.case_name));
  const others = el("optgroup", { label: "Another case cited in this opinion" });
  for (const a of kase.authorities) {
    if (String(a.cited_id) !== String(kase.target.cited_id)) {
      others.appendChild(el("option", { value: `other:${a.cited_id}` }, a.case_name));
    }
  }
  pick.appendChild(others);
  const none = el("optgroup", { label: "Something else" });
  none.appendChild(el("option", { value: "not_listed" }, "A case not in this list…"));
  none.appendChild(el("option", { value: "not_a_citation" }, "Not a citation to any case"));
  pick.appendChild(none);
  pick.value = own.resolution === "other_authority" ? `other:${own.cited}` : own.resolution;
  pick.addEventListener("change", () => {
    const other = pick.value.startsWith("other:");
    changeOwn({ resolution: other ? "other_authority" : pick.value, cited: other ? pick.value.slice(6) : null },
      (node) => node.id === "ownRefers");
  });
  refer.appendChild(pick);
  if (own.resolution === "not_listed") {
    const which = el("input", { type: "text", "aria-label": "Which case",
      placeholder: "Which case? Name, citation or CourtListener link" });
    which.value = own.other;
    which.addEventListener("input", () => { own.other = which.value; keepDecisions(); });
    refer.appendChild(which);
  }
  top.appendChild(refer);
  const retagged = own.resolution !== "as_tagged";
  if (!fixedPart(kase) && !retagged) {
    const where = el("div", { class: "part-pick" });
    where.appendChild(el("label", { class: "ref-label", for: "ownPart" }, "This mention is in the"));
    const part = el("select", { id: "ownPart" });
    for (const [value, text] of Object.entries(PARTS)) { part.appendChild(el("option", { value }, text)); }
    part.value = own.part;
    part.addEventListener("change", () => changeOwn({ part: part.value }, (node) => node.id === "ownPart"));
    where.appendChild(part);
    top.appendChild(where);
  }
  box.appendChild(top);
  if (retagged) {
    box.appendChild(el("p", { class: "cmp-open" }, "No treatment needed."));
    return box;
  }

  const list = el("div", { class: "picker-list" });
  const rows = new Map();
  for (const t of treatments.values()) {
    if (!rows.has(t.group)) {
      const group = el("div", { class: "picker-row", role: "group", "aria-label": t.group });
      group.appendChild(el("span", { class: "picker-group" }, t.group));
      rows.set(t.group, group);
      list.appendChild(group);
    }
    const mine = own.treatments.find((x) => x.label === t.label);
    const item = el("span", { class: "picker-item" });
    const btn = el("button", { type: "button", class: "picker-opt", "aria-pressed": String(Boolean(mine)),
      title: t.severity, "data-own": t.label });
    btn.appendChild(el("span", { class: `dot dot-${t.severity}` }));
    btn.appendChild(el("span", { class: "picker-label" }, t.label));
    btn.addEventListener("click", () => changeOwn({ treatments: mine
      ? own.treatments.filter((x) => x.label !== t.label)
      : [...own.treatments, { label: t.label, class: "applied" }] }, (node) => node.dataset.own === t.label));
    item.appendChild(btn);
    if (mine && t.recognizable !== false) {
      const pair = el("span", { class: "court-switch", role: "group", "aria-label": `Who applied ${t.label}` });
      for (const cls of ["applied", "recognized"]) {
        const side = el("button", { type: "button", class: "court-opt", "data-court": t.label, "data-class": cls,
          "aria-pressed": String(mine.class === cls) }, courtText(cls));
        side.addEventListener("click", () => changeOwn({ treatments: own.treatments.map((x) =>
          (x.label === t.label ? { label: t.label, class: cls } : x)) },
          (node) => node.dataset.court === t.label && node.dataset.class === cls));
        pair.appendChild(side);
      }
      item.appendChild(pair);
    }
    rows.get(t.group).appendChild(item);
  }
  box.appendChild(list);
  return box;
}

/* The band: three cards side by side (the two annotators, then the final
   answer), cut into the same rows: the case, the part of the opinion, one
   row for each treatment either of them picked, the note. */
function buildAnswers(row) {
  const box = el("div", { class: "cmp-answers" });
  if (row.status === "none") {
    box.appendChild(el("p", { class: "cmp-why" }, "Neither annotator answered this mention."));
    return box;
  }
  const state = settle(current, row);
  const grid = el("div", { class: `cmp-grid${state.own ? " has-own" : ""}` });
  row.answers.forEach((a, n) => {
    const head = el("div", { class: `cmp-cell cmp-c${n} cmp-head` }, names[n]);
    if (!a?.answered) { head.appendChild(el("small", {}, "No answer")); }
    grid.appendChild(head);
  });
  /* beside the heading: what is still to do, in a word */
  const head = el("div", { class: "cmp-cell cmp-final cmp-head" }, "Final answer");
  const waiting = state.items.filter((x) => !x.optional && x.picked === null)
    .map((x) => (x.courts ? `the court for ${x.label}` : x.label));
  if (row.status === "same") {
    head.appendChild(el("span", { class: "cmp-tag" }, "both gave this answer"));
  } else if (state.own) {
    head.appendChild(el("span", { class: "cmp-done" }, "✓ your own answer"));
  } else if (waiting.length) {
    head.appendChild(el("span", { class: "cmp-tag is-need" }, `Choose one: ${waiting.join(", ")}`));
  } else if (state.answer) {
    head.appendChild(el("span", { class: "cmp-done" }, "✓ settled"));
  } else {
    head.appendChild(el("span", { class: "cmp-tag is-need" }, "Tick the treatments to keep"));
  }
  grid.appendChild(head);

  const lines = state.own ? ownLines(row, state) : state.lines;
  for (const line of lines) {
    const label = rowLabel(line, lines);
    /* a treatment row has its label above it, so the pill gets the width */
    const kind = line.id.startsWith("t:") ? "is-treat" : "";
    for (const n of [0, 1]) {
      /* a dash where an annotator gave nothing on this row */
      grid.appendChild(cell(`c${n}`, label, valueOf(line, n, line.differs) || dash(), kind));
    }
    /* an answer of the adjudicator's own shows in the same rows */
    grid.appendChild(cell("final", label, state.own ? ownValue(line, state.own, lines)
      : finalValue(line, row.status === "diff"), kind));
  }
  if (row.answers.some((a) => a?.note)) {
    for (const n of [0, 1]) {
      const note = row.answers[n]?.note;
      grid.appendChild(cell(`c${n}`, note ? "Note" : "", note ? el("span", { class: "cmp-note" }, note) : null));
    }
    grid.appendChild(cell("final", "", null));
  }
  for (const n of [0, 1]) { grid.appendChild(el("div", { class: `cmp-cell cmp-c${n} cmp-last` })); }
  const last = el("div", { class: "cmp-cell cmp-final cmp-last" });
  const foot = finalFoot(row, state);
  if (foot) { last.appendChild(foot); }
  grid.appendChild(last);
  box.appendChild(grid);
  if (state.own) { box.appendChild(ownEditor(state.own)); }
  return box;
}

/* ---------- moving about ---------- */

function step(delta) {
  const at = current.rows.indexOf(rowFor(activeMention)) + delta;
  const other = cases[cases.indexOf(current) + delta];
  if ((at < 0 || at >= current.rows.length) && other) {
    openCase(other, other.rows[delta < 0 ? other.rows.length - 1 : 0].m.mention_id);
    return;
  }
  activate(current.rows[Math.max(0, Math.min(current.rows.length - 1, at))].m.mention_id);
}

function turnCase(delta) {
  const other = cases[cases.indexOf(current) + delta];
  if (other) { openCase(other); }
}

/* The nearest difference after (or, with -1, before) the mention on show,
   in any case: { entry, row }, or null. */
function nextDifference(delta) {
  const all = cases.flatMap((entry) => entry.rows.map((row) => ({ entry, row })));
  let at = all.findIndex((x) => x.entry === current && x.row.m.mention_id === activeMention) + delta;
  while (at >= 0 && at < all.length) {
    if (all[at].row.status === "diff") { return all[at]; }
    at += delta;
  }
  return null;
}

function stepDifference(delta) {
  const to = nextDifference(delta);
  if (!to) { return; }
  if (to.entry === current) { activate(to.row.m.mention_id); } else { openCase(to.entry, to.row.m.mention_id); }
}

function onOpinionKeyOrClick(evt) {
  const span = evt.target.closest?.("[data-mention-id]");
  if (!span) { return; }
  if (evt.type === "keydown" && evt.key !== "Enter" && evt.key !== " ") { return; }
  evt.preventDefault();
  activate(span.getAttribute("data-mention-id"));
}

function onKey(evt) {
  if (evt.metaKey || evt.ctrlKey || evt.altKey) { return; }
  if (!current || document.body.classList.contains("is-home")) { return; }
  if (["INPUT", "SELECT"].includes(evt.target.tagName)) {
    if (evt.key === "Escape") { evt.target.blur(); }
    return;
  }
  if (evt.key === "ArrowRight" || evt.key === "ArrowLeft") {
    evt.preventDefault();
    const way = evt.key === "ArrowRight" ? 1 : -1;
    if (evt.shiftKey) { turnCase(way); } else { step(way); }
  } else if (evt.key.toLowerCase() === "d") {
    evt.preventDefault();
    stepDifference(evt.shiftKey ? -1 : 1);
  } else if (evt.key === "1" || evt.key === "2") {
    decideRest(Number(evt.key) - 1);
  } else if (evt.key === "0") {
    toggleOwn();
  } else if (evt.key.toLowerCase() === "s") {
    showDetails($("statsMore").hidden);
  } else if (evt.key === "Escape") {
    showDetails(false);
  }
}

/* Where the comparison stands, kept so a reload comes back to it; null
   while the start page is on show. */
function keepPlace(place) { keep(`${KEPT}place`, JSON.stringify(place)); }

/* Back to the start page, with the two packages still chosen. */
function goHome() {
  hideTip(true);
  showDetails(false);
  keepPlace(null);
  $("noticeBanner").hidden = true;
  document.body.classList.add("is-home");
}

/* The page open in a second tab on the same two packages: this tab takes
   up the choices made in the other, so that neither writes over them. */
function otherTabSaved(evt) {
  if (evt.key === `${KEPT}name` && document.activeElement !== $("adjName")) { $("adjName").value = evt.newValue || ""; }
  if (!current || !evt.newValue || evt.key !== decisionsKey) { return; }
  loadDecisions();
  renderStats();
  for (const row of current.rows) { refreshRow(row); }
  renderBand(rowFor(activeMention));
}

/* Drop the copies of both packages kept in the browser. The adjudicator's
   choices stay: they come back if the same two packages are chosen again. */
async function forgetPackages() {
  await withStore("readwrite", (store) => { store.delete("compare0"); return store.delete("compare1"); });
  keepPlace(null);
  window.location.reload();
}

/* ---------- tips ---------- */

/* What the tips in common.js need from this page. */
const tipKeep = (key, value) => keep(KEPT + key, value);

function tipKept(key) {
  try { return localStorage.getItem(KEPT + key); } catch { return null; }
}

function tipReady() {
  showDetails(false);   /* the details panel would cover what a tip points at */
}

/* First the page as a whole, then one mention's answers, then how to settle
   them, then how to get the result. A tip whose target is not on the page
   (there is nothing to settle on a mention both answered alike) is left
   out. */
const TIPS = [
  { id: "tips", at: () => $("tipsBtn"),
    text: "These short tips show you around the page. A tip left alone hides by itself. Click “Show tips” here to bring them back at any time, starting from where you left off." },
  { id: "tiles", at: () => [$("tiles"), $("statsBtn")],
    text: "These figures sum up the comparison: the mentions the two annotators answered the same, differently, or not at all, and how many of the differing ones you have adjudicated. “Show details” breaks them down by kind, by annotator and by case." },
  { id: "mention", at: () => spans.get(activeMention),
    text: "Each highlighted phrase is a mention of the cited case. Green means the two annotators gave the same answer, yellow that they differ, grey that neither answered. Click any mention to see its answers." },
  { id: "answers", at: () => [...document.querySelectorAll(".cmp-c0, .cmp-c1")],
    text: "The two annotators' answers sit side by side, in the same rows: the part of the opinion and one row for each treatment either of them picked. A dark outline marks what differs." },
  { id: "final", at: () => [...document.querySelectorAll(".cmp-cell.cmp-final")],
    text: "The final answer is yours to settle. Where the two annotators agree, their answer is already in. Where they differ, pick the one you agree with." },
  { id: "ways", at: () => document.querySelector(".cmp-ways"),
    text: "These buttons use one annotator's answer for everything still open. If neither is right, “Enter my own” lets you give a different answer." },
  { id: "next", at: () => $("diffBtn"),
    text: "Next difference jumps to the next mention where the two differ. Previous and Next step through every mention." },
  { id: "cases", at: () => $("caseNav"),
    text: "The packages hold more than one case. These buttons move between them. The list of cases is also at the bottom of the panel on the right." },
  { id: "save", at: () => $("finalBtn").parentNode,
    text: "Your choices are kept in this browser as you go. When you are done, enter your name and click Download adjudicated package: it downloads the package with the final answers as one zip file." },
];

function wire() {
  for (const n of [0, 1]) {
    slotPart(n, "zip").addEventListener("click", () => slotPart(n, "zipInput").click());
    slotPart(n, "zipInput").addEventListener("change", () => zipChosen(n));
  }
  $("compareBtn").addEventListener("click", () => startCompare());
  $("againBtn").addEventListener("click", () => leaveWork(goHome));
  /* the browser's Back and Forward buttons, between the two screens */
  window.addEventListener("popstate", () => {
    if (window.history.state?.work && current) {
      document.body.classList.remove("is-home");
      keepPlace({ case_id: current.kase.case_id, mention_id: activeMention });
    } else {
      goHome();
    }
  });
  window.addEventListener("storage", otherTabSaved);
  $("forgetBtn").addEventListener("click", forgetPackages);
  $("statsBtn").addEventListener("click", () => showDetails($("statsMore").hidden));
  $("finalBtn").addEventListener("click", downloadFinal);
  $("tipsBtn").addEventListener("click", resumeTips);
  $("tipNext").addEventListener("click", () => showTip(tipAt + 1));
  $("tipRestart").addEventListener("click", () => showTip(0));
  $("tipSkip").addEventListener("click", hideTip);
  $("tip").addEventListener("mouseenter", () => clearTimeout(tipTimer));
  $("tip").addEventListener("mouseleave", () => { if (tipAt !== -1) { startTipTimer(); } });
  try { $("adjName").value = localStorage.getItem(`${KEPT}name`) || ""; } catch { /* no storage */ }
  $("adjName").addEventListener("input", () => {
    keep(`${KEPT}name`, $("adjName").value);
    if (noticeKind === "name" && $("adjName").value.trim()) { $("noticeBanner").hidden = true; }
  });
  $("noticeDismiss").addEventListener("click", () => { $("noticeBanner").hidden = true; });
  $("opinion").addEventListener("click", onOpinionKeyOrClick);
  $("opinion").addEventListener("keydown", onOpinionKeyOrClick);
  $("casePrev").addEventListener("click", () => turnCase(-1));
  $("caseNext").addEventListener("click", () => turnCase(1));
  $("prevBtn").addEventListener("click", () => step(-1));
  $("nextBtn").addEventListener("click", () => step(1));
  $("diffBtn").addEventListener("click", () => stepDifference(1));
  document.addEventListener("keydown", onKey);
}

/* A return visit brings back the two packages read last time and, if the
   comparison was open, the mention it was on. */
async function init() {
  wire();
  for (const n of [0, 1]) {
    const kept = await withStore("readonly", (store) => store.get(`compare${n}`));
    if (Array.isArray(kept?.files) && !sides[n]) { loadSide(n, kept.files, kept.source, kept.at || true); }
  }
  /* arriving from the annotator: the start page, with the packages ready */
  if (askedForHome()) { keepPlace(null); }
  let place = null;
  try { place = JSON.parse(localStorage.getItem(`${KEPT}place`)); } catch { /* start page */ }
  if (place && sides[0] && sides[1] && document.body.classList.contains("is-home")) { startCompare(place); }
}

/* The tests wait on this before they drive the page. */
const ready = init();
