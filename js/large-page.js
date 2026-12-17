// Large-forest page: worker pool, grid of boards, canvas viewer with level of detail, overview map, reports.

const LF = {
  G: null,                 // graph (lfBuildGraph)
  boards: [], boardOf: null, localOf: null,
  S: null, run: 0, rootId: -1,
  pool: [], local: false, localBusy: false, engineLoaded: false,
  queued: 0, routing: 0, done: 0,
  cols: 1, rows: 1, colX: null, rowY: null, colW: null, rowH: null, totalW: 0, totalH: 0, gap: 72,
  est: { ppv: 9, aspect: 1.6, wsum: 0, ppvSum: 0, aspSum: 0 },
  view: { s: 1, x: 0, y: 0 },
  userMoved: false, gridDirty: false, drawQueued: false,
  hover: null, focus: null, focusPending: -1,
  agg: null, t0: 0, reportTimer: null,
  pathCache: new Map(), thumbs: 0,
  source: null,            // where the current forest came from: {kind: "gen", key} | {kind: "list", text} | {kind: "file"}
  solo: -1, soloSaved: null, soloBtns: []   // individual view of one board, the view to go back to, open-buttons on screen
};
const LF_GENDER_RING = { M: "#1f7fd1", F: "#e0186a" };
const LF_THEMES = {
  blue:  { board: "#1b4f97", grid: "#3567ad", outline: "#123d78", trace: "#3e8ee0", shine: "#86c3ff", text: "#d6e7ff" },
  green: { board: "#159447", grid: "#2bb862", outline: "#0b6a31", trace: "#36c96a", shine: "#7fe3a2", text: "#d8f5df" }
};
const $ = id => document.getElementById(id);

function lfSetStatus(text, kind) {
  const s = $("status");
  s.textContent = text;
  s.className = kind || "";
}
function lfFmt(n) { return Number(n).toLocaleString("en-US"); }
// ---------------------------------------------------------------- input checks
// Every number field is kept inside its own range: fractions in [0, 1], counts and sizes positive integers, no
// negative values, and the generator's large-tree minimum never above its maximum. A field that is out of range,
// empty or not a number is corrected in place (to the nearest allowed value, or to its default), so the value shown
// is always the value used.
function lfFixNumber(el) {
  if (!el || el.type !== "number") return;
  const min = el.min !== "" ? parseFloat(el.min) : -Infinity;
  const max = el.max !== "" ? parseFloat(el.max) : Infinity;
  const step = parseFloat(el.step);
  let v = parseFloat(el.value);
  if (!isFinite(v)) v = parseFloat(el.defaultValue);
  if (!isFinite(v)) { if (el.value !== "") el.value = ""; return; }      // optional field (e.g. a board number)
  if (isFinite(step) && step >= 1 && Number.isInteger(step)) v = Math.round(v);
  v = Math.min(max, Math.max(min, v));
  if (parseFloat(el.value) !== v || String(v) !== el.value.trim()) el.value = String(v);
}

function lfFixRelations(changed) {
  const lo = document.getElementById("genLmin"), hi = document.getElementById("genLmax");
  if (lo && hi && parseFloat(lo.value) > parseFloat(hi.value)) {
    // keep the field that was just edited and move the other one
    if (changed === hi) lo.value = hi.value; else hi.value = lo.value;
  }
}

function lfValidateAll(changed) {
  document.querySelectorAll('input[type="number"]').forEach(lfFixNumber);
  lfFixRelations(changed || null);
}

// runs in the capture phase, before the field's own change handler
document.addEventListener("change", e => {
  if (e.target && e.target.matches && e.target.matches('input[type="number"]')) {
    lfFixNumber(e.target);
    lfFixRelations(e.target);
  }
}, true);

function lfNum(id, def, min, max) {
  let v = parseFloat($(id).value);
  if (!isFinite(v)) v = def;
  return Math.min(max, Math.max(min, v));
}

function lfSettings() {
  lfValidateAll();
  return {
    pitch: lfNum("gridPitch", 18, 12, 40),
    maxSeg: Math.round(lfNum("maxSegment", 6, 2, 12)),
    clearance: Math.round(lfNum("padClearance", 2, 2, 3)),
    compact: lfNum("compactness", 1.5, 0, 6),
    aspect: lfNum("boardAspect", 1.6, 0.3, 4),
    doglegs: $("allowDoglegs").checked,
    order: $("placementOrder").value,
    bus: lfNum("busBundling", 0.5, 0, 1.5),
    squeeze: $("squeezeBoard").checked,
    squeezeMs: lfNum("squeezeMs", 150, 0, 10000),
    chooseMs: 0,
    outward: 0,
    roomPerVertex: 1.5,
    roomWeight: 1.0,
    roomMaxRadius: 2,
    showGrid: $("showGrid").checked,
    theme: LF_THEMES[$("boardTheme").value] ? $("boardTheme").value : "blue",
    wantedRoot: ""
  };
}

// ---------------------------------------------------------------- workers
// the engine's source text (see js/large-engine.js): the body of lfEngineSource, exactly as written there
function lfEngineText() {
  const s = lfEngineSource.toString();
  return s.slice(s.indexOf("{") + 1, s.lastIndexOf("}"));
}

const LF_WORKER_SHIM = `
self.onmessage = function (e) {
  const m = e.data;
  let r;
  try { r = ebRunBoard(m); }
  catch (err) { self.postMessage({ type: "error", id: m.id, run: m.run, message: String((err && err.message) || err) }); return; }
  self.postMessage(r, [r.x.buffer, r.y.buffer, r.pu.buffer, r.pv.buffer, r.pOff.buffer, r.pts.buffer, r.bends.buffer, r.roots.buffer, r.marks.buffer]);
};`;

function lfStopPool() {
  LF.pool.forEach(w => { try { w.worker.terminate(); } catch (e) { /* already gone */ } });
  LF.pool = [];
}

function lfStartPool() {
  lfStopPool();
  LF.local = false;
  let n = parseInt($("workerCount").value, 10);
  if (!(n > 0)) n = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
  let url = null;
  try {
    url = URL.createObjectURL(new Blob([lfEngineText() + LF_WORKER_SHIM], { type: "text/javascript" }));
    for (let i = 0; i < n; i++) {
      const w = { worker: new Worker(url), busy: false, board: -1 };
      w.worker.onmessage = e => lfOnResult(w, e.data);
      w.worker.onerror = e => {
        e.preventDefault();
        lfOnResult(w, { type: "error", id: w.board, run: LF.run, message: e.message || "worker error" });
      };
      LF.pool.push(w);
    }
  } catch (e) {
    lfStopPool();
    LF.local = true;
  }
  if (LF.local && !LF.engineLoaded) {
    const s = document.createElement("script");
    s.textContent = lfEngineText();
    document.head.appendChild(s);
    LF.engineLoaded = true;
  }
}

function lfJobFor(B) {
  const job = lfBuildJob(LF.G, B, LF.localOf);
  const S = Object.assign({}, LF.S);
  S.wantedRoot = (LF.rootId >= 0 && LF.boardOf[LF.rootId] === B.id) ? LF.G.names[LF.rootId] : "";
  return { type: "layout", id: B.id, run: LF.run, names: job.names, male: job.male, eu: job.eu, ev: job.ev, S };
}

// queued board nearest to the centre of the view (ring search over the board grid)
function lfNextBoard() {
  if (LF.queued <= 0) return null;
  const cv = $("boardCanvas");
  const wx = LF.view.x + cv.clientWidth / 2 / LF.view.s, wy = LF.view.y + cv.clientHeight / 2 / LF.view.s;
  const c0 = Math.min(LF.cols - 1, Math.max(0, lfIndexAt(LF.colX, LF.cols, wx)));
  const r0 = Math.min(LF.rows - 1, Math.max(0, lfIndexAt(LF.rowY, LF.rows, wy)));
  const R = Math.max(LF.cols, LF.rows);
  for (let rad = 0; rad <= R; rad++) {
    let best = null, bd = Infinity;
    for (let r = r0 - rad; r <= r0 + rad; r++) {
      if (r < 0 || r >= LF.rows) continue;
      const edgeRow = (r === r0 - rad || r === r0 + rad);
      for (let c = c0 - rad; c <= c0 + rad; c++) {
        if (c < 0 || c >= LF.cols) continue;
        if (!edgeRow && c !== c0 - rad && c !== c0 + rad) continue;
        const i = r * LF.cols + c;
        if (i >= LF.boards.length || LF.boards[i].state !== 0) continue;
        const d = (r - r0) * (r - r0) + (c - c0) * (c - c0);
        if (d < bd) { bd = d; best = LF.boards[i]; }
      }
    }
    if (best) return best;
  }
  return null;
}

function lfPump() {
  if (!LF.G) return;
  if (LF.local) {
    if (LF.localBusy) return;
    const B = lfNextBoard();
    if (!B) return;
    LF.localBusy = true;
    B.state = 1; LF.queued--; LF.routing++;
    const run = LF.run;
    setTimeout(() => {
      if (run !== LF.run) return;
      let r;
      try { r = ebRunBoard(lfJobFor(B)); } catch (e) { r = { type: "error", id: B.id, run, message: String(e && e.message || e) }; }
      LF.localBusy = false;
      lfOnResult(null, r);
    }, 0);
    return;
  }
  for (const w of LF.pool) {
    if (w.busy) continue;
    const B = lfNextBoard();
    if (!B) break;
    B.state = 1; LF.queued--; LF.routing++;
    w.busy = true;
    w.board = B.id;
    const job = lfJobFor(B);
    w.worker.postMessage(job, [job.male.buffer, job.eu.buffer, job.ev.buffer]);
  }
}

function lfOnResult(w, r) {
  if (w) { w.busy = false; w.board = -1; }
  if (!r || r.run !== LF.run) { lfPump(); return; }
  const B = LF.boards[r.id];
  if (!B || B.state === 2) { lfPump(); return; }
  LF.routing--;
  LF.done++;
  if (r.type === "error") {
    B.state = 3;
    B.error = r.message;
    LF.agg.errors.push(`Board ${B.id + 1}: routing failed (${r.message}).`);
  } else {
    B.state = 2;
    B.res = r;
    lfAggregate(B, r);
    lfEqualizeBoards();
  }
  LF.gridDirty = true;
  lfProgress();
  lfScheduleReports();
  if (LF.focusPending >= 0 && LF.boardOf[LF.focusPending] === B.id && B.state === 2) {
    const id = LF.focusPending;
    LF.focusPending = -1;
    lfFocusVertex(id);
  } else if (!LF.userMoved && B.id === 0) {
    lfRecomputeGrid(false);
    lfFitBoard(0);
  }
  lfRequestDraw();
  lfPump();
  if (LF.done === LF.boards.length) lfFinished();
}

// ---------------------------------------------------------------- statistics and reports
function lfNewAgg() {
  return { ms: 0, length: 0, steps: 0, busSteps: 0, bends: 0, straight: 0, doglegs: 0, E: 0, area: 0, V: 0,
    nVI: 0, nTI: 0, nGI: 0, nForced: 0, nSafe: 0, vi: [], ti: [], gi: [], forced: [], safe: [], errors: [] };
}

function lfAggregate(B, r) {
  const a = LF.agg, st = r.stats;
  a.ms += r.ms;
  a.length += st.avgLen * st.E;
  a.steps += st.steps;
  a.busSteps += st.busShare * st.steps;
  a.bends += st.bends;
  a.straight += st.straight;
  a.doglegs += st.doglegs;
  a.E += st.E;
  a.V += B.V;
  a.area += (r.gridW - 2) * (r.gridH - 2);
  const pre = `Board ${B.id + 1}: `;
  const take = (list, items) => { for (const t of items) { if (list.length >= 300) break; list.push(pre + t); } };
  a.nVI += r.nVI; take(a.vi, r.vertexIssues);
  a.nTI += r.nTI; take(a.ti, r.traceIssues);
  a.nGI += r.nGI; take(a.gi, r.genderIssues);
  a.nForced += r.nForced; take(a.forced, r.forced);
  a.nSafe += r.nSafe || 0; take(a.safe, r.safe || []);
  B.issues = r.nVI + r.nTI + r.nGI;
  // the size estimate of boards that are not routed yet follows the routed ones
  const e = LF.est;
  const gw = Math.max(1, r.gridW - 2), gh = Math.max(1, r.gridH - 2);
  e.wsum += B.V;
  e.ppvSum += gw * gh;
  e.aspSum += B.V * (gw / gh);
  e.ppv = e.ppvSum / e.wsum;
  e.aspect = Math.min(4, Math.max(0.25, e.aspSum / e.wsum));
}

function lfProgress() {
  const k = LF.boards.length;
  $("progBar").style.width = (k ? (100 * LF.done / k) : 0) + "%";
  $("progText").textContent = `${lfFmt(LF.done)} / ${lfFmt(k)} boards`;
  if (LF.done < k && k && !LF.exporting) {
    const el = (performance.now() - LF.t0) / 1000;
    lfSetStatus(`Routing boards in the background: ${lfFmt(LF.done)} of ${lfFmt(k)} done (${lfFmt(LF.agg.V)} vertices) · ` +
      `${LF.local ? "on the page" : LF.pool.length + " worker thread" + (LF.pool.length === 1 ? "" : "s")} · ${el.toFixed(1)} s. ` +
      `You can move and zoom meanwhile; boards near the centre of the view go first.`, "busy");
  }
}

function lfFinished() {
  if (LF.exporting) { setTimeout(lfFinished, 500); return; }
  const a = LF.agg, k = LF.boards.length;
  const problems = a.nVI + a.nTI + a.nGI + a.errors.length;
  const wall = (performance.now() - LF.t0) / 1000;
  let text = `All ${lfFmt(k)} board${k === 1 ? "" : "s"} drawn: ${lfFmt(LF.G.N)} vertices, ${lfFmt(LF.G.E)} edges, ${lfFmt(LF.G.nComp)} trees ` +
    `in a ${LF.rows} × ${LF.cols} grid of boards, ${wall.toFixed(1)} s` +
    (problems ? `, ${lfFmt(problems)} problem${problems === 1 ? "" : "s"} found (see the lists below).` : ", no collisions.");
  if (a.nForced) text += ` ${lfFmt(a.nForced)} crowded route${a.nForced === 1 ? "" : "s"} drawn with conflicts (vertices with more than 8 neighbours).`;
  if (a.nSafe) text += ` ${lfFmt(a.nSafe)} tree${a.nSafe === 1 ? "" : "s"} the router could not draw cleanly ${a.nSafe === 1 ? "was" : "were"} drawn with the guaranteed lane layout (${a.safe.slice(0, 5).join("; ")}${a.nSafe > 5 ? "; …" : ""}).`;
  if ($("equalBoards").checked && k > 1) {
    lfEqualizeBoards();
    const sr = lfBoardSizeRange();
    if (sr) text += ` Boards padded to equal size within e = ${lfSizeMargin()}: ${sr.w0}–${sr.w1} × ${sr.h0}–${sr.h1} grid steps.`;
  }
  lfSetStatus(text, problems ? "bad" : "good");
  lfReports();
}

function lfScheduleReports() {
  if (LF.reportTimer) return;
  LF.reportTimer = setTimeout(() => { LF.reportTimer = null; lfReports(); }, 400);
}

function lfFillList(id, counterId, items, total, emptyText) {
  const ul = $(id);
  ul.innerHTML = "";
  $(counterId).textContent = lfFmt(total);
  if (!items.length) {
    const li = document.createElement("li");
    li.className = "ok";
    li.textContent = emptyText;
    ul.appendChild(li);
    return;
  }
  items.slice(0, 200).forEach(t => {
    const li = document.createElement("li");
    li.textContent = t;
    ul.appendChild(li);
  });
  if (total > Math.min(200, items.length)) {
    const li = document.createElement("li");
    li.textContent = `... and ${lfFmt(total - Math.min(200, items.length))} more.`;
    ul.appendChild(li);
  }
}

function lfReports() {
  const a = LF.agg;
  if (!a) {
    lfFillList("vertexIssueList", "n1", [], 0, "None");
    lfFillList("traceIssueList", "n2", [], 0, "None");
    lfFillList("genderIssueList", "n3", [], 0, "All arrivals follow the gender rule");
    $("statsBox").innerHTML = "<em>No drawing yet.</em>";
    return;
  }
  lfFillList("vertexIssueList", "n1", a.vi, a.nVI, "None");
  lfFillList("traceIssueList", "n2", a.errors.concat(a.ti), a.nTI + a.errors.length, "None");
  lfFillList("genderIssueList", "n3", a.gi, a.nGI, "All arrivals follow the gender rule");

  const k = LF.boards.length;
  let vmin = Infinity, vmax = 0, tmin = Infinity, tmax = 0;
  LF.boards.forEach(B => { vmin = Math.min(vmin, B.V); vmax = Math.max(vmax, B.V); tmin = Math.min(tmin, B.trees); tmax = Math.max(tmax, B.trees); });
  const pct = n => a.E ? Math.round(100 * n / a.E) + "%" : "-";
  const wall = (performance.now() - LF.t0) / 1000;
  $("statsBox").innerHTML =
    `<table class="stats">` +
    `<tr><td>Vertices / edges</td><td>${lfFmt(LF.G.N)} / ${lfFmt(LF.G.E)}</td><td>Trees</td><td>${lfFmt(LF.G.nComp)}</td></tr>` +
    `<tr><td>Boards (routed / total)</td><td>${lfFmt(LF.done)} / ${lfFmt(k)}</td><td>Board grid (rows × columns)</td><td>${LF.rows} × ${LF.cols}</td></tr>` +
    `<tr><td>Vertices per board</td><td>${lfFmt(vmin)} – ${lfFmt(vmax)}</td><td>Trees per board</td><td>${lfFmt(tmin)} – ${lfFmt(tmax)}</td></tr>` +
    `<tr><td>Largest tree</td><td>${lfFmt(LF.G.maxTree)}</td><td>Whole picture (px)</td><td>${lfFmt(Math.round(LF.totalW))} × ${lfFmt(Math.round(LF.totalH))}</td></tr>` +
    `<tr><td>Grid points per vertex</td><td>${a.V ? (a.area / a.V).toFixed(1) : "-"}${lfPaddedPpv(a)}</td><td>Avg. trace length</td><td>${a.E ? (a.length / a.E).toFixed(2) + " steps" : "-"}</td></tr>` +
    lfBoardSizeRow() +
    `<tr><td>Straight traces</td><td>${lfFmt(a.straight)} (${pct(a.straight)})</td><td>Bends (total)</td><td>${lfFmt(a.bends)}</td></tr>` +
    `<tr><td>Two-bend traces</td><td>${lfFmt(a.doglegs)} (${pct(a.doglegs)})</td><td>Trace steps in buses</td><td>${a.steps ? Math.round(100 * a.busSteps / a.steps) + "%" : "-"}</td></tr>` +
    `<tr><td>Routing time (all threads)</td><td>${(a.ms / 1000).toFixed(1)} s</td><td>Elapsed</td><td>${wall.toFixed(1)} s</td></tr>` +
    `</table>`;
}

// ---------------------------------------------------------------- equal board dimensions
// Every routed board is padded with empty rows and columns, its drawing centred, so that
//   max width <= (1 + e) min width   and   max height <= (1 + e) min height.
// A board of tight size w x h gets max(w, ceil(W*/(1+e))) x max(h, ceil(H*/(1+e))), with W*, H* the largest tight
// width and height: the least padding that meets the margin. Translating a drawing and adding empty grid keeps
// every rule (clearance, exclusive points, diagonals, genders), so the boards stay valid and planar.
function lfSizeMargin() {
  const v = parseFloat($("sizeMargin").value);
  return isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.05;
}

function lfShiftBoard(r, dx, dy) {
  if (!dx && !dy) return;
  for (let i = 0; i < r.x.length; i++) { r.x[i] += dx; r.y[i] += dy; }
  for (let i = 0; i < r.pts.length; i += 2) { r.pts[i] += dx; r.pts[i + 1] += dy; }
  for (let i = 0; i < r.marks.length; i += 2) { r.marks[i] += dx; r.marks[i + 1] += dy; }
}

function lfEqualizeBoards() {
  const on = $("equalBoards").checked, e = lfSizeMargin();
  let Wm = 0, Hm = 0, any = false;
  LF.boards.forEach(B => {
    if (B.state !== 2 || !B.res) return;
    const r = B.res;
    if (r.rawW === undefined) { r.rawW = r.gridW; r.rawH = r.gridH; r.offX = 0; r.offY = 0; }
    Wm = Math.max(Wm, r.rawW); Hm = Math.max(Hm, r.rawH);
    any = true;
  });
  if (!any) return false;
  const lowW = Math.ceil(Wm / (1 + e) - 1e-9), lowH = Math.ceil(Hm / (1 + e) - 1e-9);
  let changed = false;
  LF.boards.forEach(B => {
    if (B.state !== 2 || !B.res) return;
    const r = B.res;
    const tw = on ? Math.max(r.rawW, lowW) : r.rawW, th = on ? Math.max(r.rawH, lowH) : r.rawH;
    const ox = Math.floor((tw - r.rawW) / 2), oy = Math.floor((th - r.rawH) / 2);
    if (tw === r.gridW && th === r.gridH && ox === r.offX && oy === r.offY) return;
    lfShiftBoard(r, ox - r.offX, oy - r.offY);
    r.offX = ox; r.offY = oy; r.gridW = tw; r.gridH = th;
    B.thumb = null; B.padMap = null;
    LF.pathCache.delete(B.id);
    changed = true;
  });
  if (changed) LF.gridDirty = true;
  return changed;
}

// smallest and largest board (grid steps, without the 1-step rim), over routed boards
function lfBoardSizeRange() {
  let w0 = Infinity, w1 = 0, h0 = Infinity, h1 = 0;
  LF.boards.forEach(B => {
    if (B.state !== 2 || !B.res) return;
    const w = B.res.gridW - 2, h = B.res.gridH - 2;
    w0 = Math.min(w0, w); w1 = Math.max(w1, w); h0 = Math.min(h0, h); h1 = Math.max(h1, h);
  });
  return isFinite(w0) ? { w0, w1, h0, h1 } : null;
}

function lfPaddedPpv(a) {
  if (!$("equalBoards").checked || !a.V) return "";
  let area = 0;
  LF.boards.forEach(B => { if (B.state === 2 && B.res) area += (B.res.gridW - 2) * (B.res.gridH - 2); });
  return ` (${(area / a.V).toFixed(1)} with padding)`;
}

function lfBoardSizeRow() {
  const sr = lfBoardSizeRange();
  if (!sr) return "";
  const rw = (sr.w1 / Math.max(1, sr.w0)).toFixed(3), rh = (sr.h1 / Math.max(1, sr.h0)).toFixed(3);
  return `<tr><td>Board size (grid steps)</td><td>${sr.w0}–${sr.w1} × ${sr.h0}–${sr.h1}</td><td>Largest / smallest</td><td>${rw} wide, ${rh} high</td></tr>`;
}

// ---------------------------------------------------------------- grid of boards
function lfBoardDims(B) {
  const p = LF.S.pitch;
  if (B.res) return { w: B.res.gridW * p, h: B.res.gridH * p };
  const area = Math.max(1, B.V * LF.est.ppv);
  const gw = Math.sqrt(area * LF.est.aspect), gh = area / gw;
  return { w: (gw + 2) * p, h: (gh + 2) * p };
}

function lfIndexAt(starts, n, w) {
  // last index i with starts[i] <= w
  let lo = 0, hi = n - 1, ans = 0;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (starts[m] <= w) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans;
}

function lfRecomputeGrid(anchor) {
  const k = LF.boards.length;
  if (!k) return;
  const cv = $("boardCanvas");
  let keep = null, soloR = null;
  if (LF.solo >= 0 && LF.colX) { soloR = lfBoardRect(LF.solo); anchor = false; }
  if (anchor && LF.colX) {
    const W = cv.clientWidth, H = cv.clientHeight, s = LF.view.s;
    const wx = LF.view.x + W / 2 / s, wy = LF.view.y + H / 2 / s;
    const c = lfIndexAt(LF.colX, LF.cols, wx), r = lfIndexAt(LF.rowY, LF.rows, wy);
    keep = { c, r, fx: (wx - LF.colX[c]) / (LF.colW[c] + LF.gap), fy: (wy - LF.rowY[r]) / (LF.rowH[r] + LF.gap) };
  }
  const cols = LF.cols, rows = LF.rows, G = LF.gap;
  const colW = new Float64Array(cols), rowH = new Float64Array(rows);
  for (let i = 0; i < k; i++) {
    const d = lfBoardDims(LF.boards[i]);
    const c = i % cols, r = Math.floor(i / cols);
    if (d.w > colW[c]) colW[c] = d.w;
    if (d.h > rowH[r]) rowH[r] = d.h;
  }
  const colX = new Float64Array(cols + 1), rowY = new Float64Array(rows + 1);
  colX[0] = G; rowY[0] = G;
  for (let c = 0; c < cols; c++) colX[c + 1] = colX[c] + colW[c] + G;
  for (let r = 0; r < rows; r++) rowY[r + 1] = rowY[r] + rowH[r] + G;
  LF.colW = colW; LF.rowH = rowH; LF.colX = colX; LF.rowY = rowY;
  LF.totalW = colX[cols]; LF.totalH = rowY[rows];
  LF.gridDirty = false;
  if (soloR) {
    const R = lfBoardRect(LF.solo);
    LF.view.x += R.x - soloR.x;
    LF.view.y += R.y - soloR.y;
  }
  if (keep) {
    const W = cv.clientWidth, H = cv.clientHeight, s = LF.view.s;
    const wx = colX[keep.c] + keep.fx * (colW[keep.c] + G), wy = rowY[keep.r] + keep.fy * (rowH[keep.r] + G);
    LF.view.x = wx - W / 2 / s;
    LF.view.y = wy - H / 2 / s;
  }
}

function lfBoardRect(i) {
  const B = LF.boards[i], c = i % LF.cols, r = Math.floor(i / LF.cols);
  const d = lfBoardDims(B);
  return { x: LF.colX[c] + (LF.colW[c] - d.w) / 2, y: LF.rowY[r] + (LF.rowH[r] - d.h) / 2, w: d.w, h: d.h };
}

// ---------------------------------------------------------------- view
// the part of the world the view may show: every board, or the one board of the individual view
function lfViewBounds() {
  if (LF.solo >= 0 && LF.colX) {
    const R = lfBoardRect(LF.solo), G = LF.gap;
    return { x: R.x - G, y: R.y - G, w: R.w + 2 * G, h: R.h + 2 * G };
  }
  return { x: 0, y: 0, w: LF.totalW, h: LF.totalH };
}

function lfMinScale() {
  const cv = $("boardCanvas");
  if (!LF.totalW) return 0.05;
  const V = lfViewBounds();
  return Math.min(0.5, 0.5 * Math.min(cv.clientWidth / V.w, cv.clientHeight / V.h));
}
const LF_MAX_SCALE = 6;

function lfClampView() {
  const cv = $("boardCanvas"), s = LF.view.s;
  const vw = cv.clientWidth / s, vh = cv.clientHeight / s;
  const V = lfViewBounds(), W = Math.max(V.w, 1), H = Math.max(V.h, 1);
  LF.view.x = V.x + Math.min(W - vw * 0.25, Math.max(-vw * 0.75, LF.view.x - V.x));
  LF.view.y = V.y + Math.min(H - vh * 0.25, Math.max(-vh * 0.75, LF.view.y - V.y));
}

function lfSetZoom(ns, ax, ay) {
  const cv = $("boardCanvas");
  if (ax === undefined) { ax = cv.clientWidth / 2; ay = cv.clientHeight / 2; }
  const s = LF.view.s;
  ns = Math.min(LF_MAX_SCALE, Math.max(lfMinScale(), ns));
  const wx = LF.view.x + ax / s, wy = LF.view.y + ay / s;
  LF.view.s = ns;
  LF.view.x = wx - ax / ns;
  LF.view.y = wy - ay / ns;
  lfClampView();
  lfZoomLabel();
  lfRequestDraw();
}
function lfZoomLabel() {
  const p = LF.view.s * 100;
  $("zoomLevel").textContent = (p >= 10 ? Math.round(p) : p >= 1 ? p.toFixed(1) : p.toFixed(2)) + "%";
}

function lfCenterOn(wx, wy, s) {
  const cv = $("boardCanvas");
  LF.view.s = Math.min(LF_MAX_SCALE, Math.max(lfMinScale(), s));
  LF.view.x = wx - cv.clientWidth / 2 / LF.view.s;
  LF.view.y = wy - cv.clientHeight / 2 / LF.view.s;
  lfClampView();
  lfZoomLabel();
  lfRequestDraw();
}

function lfFitBoard(i) {
  if (!LF.boards.length) return;
  i = Math.max(0, Math.min(LF.boards.length - 1, i));
  if (LF.gridDirty) lfRecomputeGrid(false);
  const cv = $("boardCanvas"), R = lfBoardRect(i), G = LF.gap;
  const s = Math.min(cv.clientWidth / (R.w + G * 1.2), cv.clientHeight / (R.h + G * 1.2), 2);
  lfCenterOn(R.x + R.w / 2, R.y + R.h / 2 - G * 0.15, s);
}

function lfFitAll() {
  if (!LF.boards.length) return;
  if (LF.solo >= 0) { lfSoloExit(false); }
  if (LF.gridDirty) lfRecomputeGrid(false);
  const cv = $("boardCanvas");
  const s = Math.min(cv.clientWidth / LF.totalW, cv.clientHeight / LF.totalH);
  lfCenterOn(LF.totalW / 2, LF.totalH / 2, s);
}

function lfBoardAtView() {
  if (LF.solo >= 0) return LF.solo;
  const cv = $("boardCanvas"), s = LF.view.s;
  const wx = LF.view.x + cv.clientWidth / 2 / s, wy = LF.view.y + cv.clientHeight / 2 / s;
  const c = Math.min(LF.cols - 1, lfIndexAt(LF.colX, LF.cols, wx)), r = Math.min(LF.rows - 1, lfIndexAt(LF.rowY, LF.rows, wy));
  return Math.min(LF.boards.length - 1, r * LF.cols + c);
}

function lfFocusVertex(g) {
  const b = LF.boardOf[g], B = LF.boards[b];
  if (LF.solo >= 0 && LF.solo !== b) lfSoloEnter(b, false);
  LF.focus = { b, l: LF.localOf[g] };
  if (LF.gridDirty) lfRecomputeGrid(false);
  if (B.state !== 2) {
    lfFitBoard(b);
    LF.focusPending = g;
    lfSetStatus(`Vertex ${LF.G.names[g]} is on board ${b + 1}, which is being routed now.`, "busy");
    lfPump();
    return;
  }
  const R = lfBoardRect(b), l = LF.localOf[g], p = LF.S.pitch;
  lfCenterOn(R.x + B.res.x[l] * p, R.y + B.res.y[l] * p, Math.max(LF.view.s, 28 / p));
  LF.userMoved = true;
  lfSetStatus(`Vertex ${LF.G.names[g]} is on board ${b + 1} (highlighted in yellow).`, "good");
}

// ---------------------------------------------------------------- drawing
function lfRequestDraw() {
  if (LF.drawQueued) return;
  LF.drawQueued = true;
  requestAnimationFrame(() => { LF.drawQueued = false; lfDraw(); });
}

function lfResizeCanvas() {
  const cv = $("boardCanvas"), dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(cv.clientWidth * dpr)), h = Math.max(1, Math.round(cv.clientHeight * dpr));
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const mc = $("miniCanvas");
  const mw = Math.round(mc.clientWidth * dpr), mh = Math.round(mc.clientHeight * dpr);
  if (mc.width !== mw || mc.height !== mh) { mc.width = mw; mc.height = mh; }
  lfRequestDraw();
}

// Traces of a board as one Path2D in grid units (corner points only), kept in a small LRU cache
function lfTracePath(B) {
  const c = LF.pathCache;
  let p = c.get(B.id);
  if (p) { c.delete(B.id); c.set(B.id, p); return p; }
  p = new Path2D();
  const r = B.res, P = r.pu.length, pts = r.pts;
  for (let j = 0; j < P; j++) {
    const a = r.pOff[j], e = r.pOff[j + 1] - 1;
    p.moveTo(pts[2 * a], pts[2 * a + 1]);
    for (let i = a + 1; i <= e; i++) {
      if (i < e) {
        const d1x = pts[2 * i] - pts[2 * i - 2], d1y = pts[2 * i + 1] - pts[2 * i - 1];
        const d2x = pts[2 * i + 2] - pts[2 * i], d2y = pts[2 * i + 3] - pts[2 * i + 1];
        if (d1x === d2x && d1y === d2y) continue;
      }
      p.lineTo(pts[2 * i], pts[2 * i + 1]);
    }
  }
  c.set(B.id, p);
  if (c.size > 500) c.delete(c.keys().next().value);
  return p;
}

function lfSubPath(B, list) {
  const p = new Path2D(), r = B.res, pts = r.pts;
  list.forEach(j => {
    const a = r.pOff[j], e = r.pOff[j + 1] - 1;
    p.moveTo(pts[2 * a], pts[2 * a + 1]);
    for (let i = a + 1; i <= e; i++) p.lineTo(pts[2 * i], pts[2 * i + 1]);
  });
  return p;
}

// Small cached picture of a board (1 px per grid step) for the far-away view
function lfThumb(B) {
  if (B.thumb) return B.thumb;
  const r = B.res, th = LF_THEMES[LF.S.theme];
  const sc = Math.min(1.5, 320 / Math.max(r.gridW, r.gridH));
  const w = Math.max(2, Math.ceil(r.gridW * sc)), h = Math.max(2, Math.ceil(r.gridH * sc));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d");
  ctx.fillStyle = th.board;
  ctx.fillRect(0, 0, w, h);
  ctx.setTransform(sc, 0, 0, sc, 0, 0);
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  ctx.strokeStyle = th.shine;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = Math.max(0.35, 0.8 / sc);
  ctx.stroke(lfTracePath(B));
  ctx.globalAlpha = 1;
  for (const g of ["M", "F"]) {
    ctx.fillStyle = LF_GENDER_RING[g] === "#1f7fd1" ? "#7cc0ff" : "#ff7fb3";
    ctx.beginPath();
    for (let i = 0; i < r.x.length; i++) {
      if ((LF.G.male[B.verts[i]] ? "M" : "F") !== g) continue;
      ctx.rect(r.x[i] - 0.5, r.y[i] - 0.5, 1, 1);
    }
    ctx.fill();
  }
  B.thumb = c;
  LF.thumbs++;
  return c;
}

function lfRoundRect(ctx, x, y, w, h, rad) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, rad);
  else ctx.rect(x, y, w, h);
}

// Draws the content of a routed board: (sx, sy) = screen position of its top-left corner, ps = screen px per grid
// step, cull = visible grid range (or null), hov = hover state
function lfDrawBoardContent(ctx, B, sx, sy, ps, dpr, cull, hov) {
  const r = B.res, th = LF_THEMES[LF.S.theme], p = LF.S.pitch;
  const G = LF.G;
  ctx.setTransform(dpr * ps, 0, 0, dpr * ps, dpr * sx, dpr * sy);
  ctx.fillStyle = th.board;
  lfRoundRect(ctx, 0, 0, r.gridW, r.gridH, 0.5);
  ctx.fill();
  const cx0 = cull ? cull.x0 : -1, cx1 = cull ? cull.x1 : r.gridW + 1, cy0 = cull ? cull.y0 : -1, cy1 = cull ? cull.y1 : r.gridH + 1;

  if (LF.S.showGrid && ps >= 6) {
    ctx.fillStyle = th.grid;
    const d = 2 / ps;
    for (let gx = Math.max(1, Math.ceil(cx0)); gx < Math.min(r.gridW, cx1); gx++) {
      for (let gy = Math.max(1, Math.ceil(cy0)); gy < Math.min(r.gridH, cy1); gy++) ctx.fillRect(gx - d / 2, gy - d / 2, d, d);
    }
  }

  const path = lfTracePath(B);
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  const hovHere = hov && hov.b === B.id;
  if (ps < 4) {
    ctx.strokeStyle = th.trace;
    ctx.lineWidth = Math.max(0.17, 1.1 / ps);
    ctx.globalAlpha = hovHere ? 0.45 : 1;
    ctx.stroke(path);
    ctx.globalAlpha = 1;
  } else {
    ctx.strokeStyle = th.outline; ctx.lineWidth = 0.30; ctx.stroke(path);
    ctx.strokeStyle = th.trace; ctx.lineWidth = 0.17;
    ctx.globalAlpha = hovHere ? 0.35 : 1;
    ctx.stroke(path);
    ctx.globalAlpha = 1;
    if (ps >= 8) { ctx.strokeStyle = th.shine; ctx.globalAlpha = hovHere ? 0.15 : 0.45; ctx.lineWidth = 0.05; ctx.stroke(path); ctx.globalAlpha = 1; }
  }
  if (hovHere && hov.paths.length) {
    const hp = lfSubPath(B, hov.paths);
    ctx.strokeStyle = "#6b4a00"; ctx.lineWidth = Math.max(0.30, 2 / ps); ctx.stroke(hp);
    ctx.strokeStyle = "#ffd166"; ctx.lineWidth = Math.max(0.17, 1.2 / ps); ctx.stroke(hp);
    if (ps >= 8) { ctx.strokeStyle = "#fff2c4"; ctx.globalAlpha = 0.9; ctx.lineWidth = 0.05; ctx.stroke(hp); ctx.globalAlpha = 1; }
  }

  // conflict markers
  if (r.marks.length) {
    ctx.strokeStyle = "#ff2d2d";
    ctx.lineWidth = Math.max(2.5 / p, 1.5 / ps);
    ctx.beginPath();
    for (let i = 0; i < r.marks.length; i += 2) { ctx.moveTo(r.marks[i] + 0.6, r.marks[i + 1]); ctx.arc(r.marks[i], r.marks[i + 1], 0.6, 0, Math.PI * 2); }
    ctx.stroke();
  }

  // pads
  const R = 0.36, n = r.x.length;
  const vis = [];
  for (let i = 0; i < n; i++) {
    const x = r.x[i], y = r.y[i];
    if (x < cx0 - 1 || x > cx1 + 1 || y < cy0 - 1 || y > cy1 + 1) continue;
    vis.push(i);
  }
  const male = i => G.male[B.verts[i]] === 1;
  if (ps < 4) {
    for (const g of [true, false]) {
      ctx.fillStyle = g ? "#4aa3ff" : "#ff4f9a";
      ctx.beginPath();
      for (const i of vis) { if (male(i) !== g) continue; ctx.moveTo(r.x[i] + R, r.y[i]); ctx.arc(r.x[i], r.y[i], R, 0, Math.PI * 2); }
      ctx.fill();
    }
  } else {
    const rw = Math.max(1.6, p * 0.1) / p;
    const all = new Path2D();
    for (const i of vis) { all.moveTo(r.x[i] + R, r.y[i]); all.arc(r.x[i], r.y[i], R, 0, Math.PI * 2); }
    ctx.strokeStyle = "#0b1424"; ctx.globalAlpha = 0.75; ctx.lineWidth = rw + 2 / p; ctx.stroke(all); ctx.globalAlpha = 1;
    ctx.fillStyle = "#d9dde0"; ctx.fill(all);
    if (ps >= 8) {
      ctx.fillStyle = "#ffffff"; ctx.globalAlpha = 0.85;
      ctx.beginPath();
      for (const i of vis) { ctx.moveTo(r.x[i] - 0.11 + 0.13, r.y[i] - 0.12); ctx.arc(r.x[i] - 0.11, r.y[i] - 0.12, 0.13, 0, Math.PI * 2); }
      ctx.fill(); ctx.globalAlpha = 1;
    }
    for (const g of [true, false]) {
      ctx.strokeStyle = g ? LF_GENDER_RING.M : LF_GENDER_RING.F;
      ctx.lineWidth = rw;
      ctx.beginPath();
      for (const i of vis) { if (male(i) !== g) continue; ctx.moveTo(r.x[i] + R, r.y[i]); ctx.arc(r.x[i], r.y[i], R, 0, Math.PI * 2); }
      ctx.stroke();
    }
    if (ps >= 6) {
      ctx.strokeStyle = "#c9d1d6"; ctx.lineWidth = 1.2 / p;
      ctx.beginPath();
      for (let q = 0; q < r.roots.length; q++) {
        const i = r.roots[q], e = R + 0.12;
        ctx.moveTo(r.x[i] - e, r.y[i] - e); ctx.rect(r.x[i] - e, r.y[i] - e, 2 * e, 2 * e);
      }
      ctx.stroke();
    }
  }
  if (hovHere) {
    ctx.strokeStyle = "#ffd166"; ctx.lineWidth = Math.max(0.12, 1.6 / ps);
    ctx.beginPath();
    for (const i of hov.pads) { ctx.moveTo(r.x[i] + R + 0.04, r.y[i]); ctx.arc(r.x[i], r.y[i], R + 0.04, 0, Math.PI * 2); }
    ctx.stroke();
  }
  if (LF.focus && LF.focus.b === B.id && !LF.exporting) {
    const i = LF.focus.l;
    ctx.strokeStyle = "#ffe11a"; ctx.lineWidth = Math.max(0.12, 2 / ps);
    ctx.beginPath(); ctx.arc(r.x[i], r.y[i], R + 0.22, 0, Math.PI * 2); ctx.stroke();
  }

  // pad names
  if (ps >= 12) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#1c2226";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    let lastFs = -1;
    for (const i of vis) {
      const name = G.names[B.verts[i]];
      const fs = Math.min(0.5, (R * 2 * 0.95) / (0.62 * name.length)) * ps;
      if (fs < 4) continue;
      if (Math.abs(fs - lastFs) > 0.01) { ctx.font = `bold ${fs.toFixed(2)}px Arial, sans-serif`; lastFs = fs; }
      ctx.fillText(name, sx + r.x[i] * ps, sy + r.y[i] * ps + fs * 0.04);
    }
  }
}

function lfDraw() {
  const cv = $("boardCanvas"), ctx = cv.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth, H = cv.clientHeight;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!LF.boards.length) {
    ctx.fillStyle = "#3a4354";
    ctx.font = "600 15px Segoe UI, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("No boards yet", W / 2, H / 2 - 10);
    ctx.font = "12.5px Segoe UI, system-ui, sans-serif";
    ctx.fillStyle = "#646b7a";
    ctx.fillText("Load a forest (adjacency list or file) or generate a random one.", W / 2, H / 2 + 14);
    lfDrawMini();
    return;
  }
  if (LF.gridDirty) lfRecomputeGrid(true);
  const thumbsLeft = lfDrawScene(ctx, W, H, LF.view.s, LF.view.x, LF.view.y, dpr, false);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  if (thumbsLeft) lfRequestDraw();
  lfDrawMini();
}

// Draws the boards that fall inside a W x H (CSS px) window whose top-left corner is the world point (vx, vy) at
// scale s. Used for the screen (exporting = false); exporting = true draws without hover or search
// highlight and makes every far-away board picture at once.
// Returns true if some far-away board pictures still have to be made (screen only).
function lfDrawScene(ctx, W, H, s, vx, vy, dpr, exporting) {
  const G = LF.gap, p = LF.S.pitch;
  const ps = p * s;
  const hover = exporting ? null : LF.hover;
  const th = LF_THEMES[LF.S.theme];
  const c0 = lfIndexAt(LF.colX, LF.cols, vx - G), c1 = lfIndexAt(LF.colX, LF.cols, vx + W / s);
  const r0 = lfIndexAt(LF.rowY, LF.rows, vy - G), r1 = lfIndexAt(LF.rowY, LF.rows, vy + H / s);
  const thumbBudget = exporting ? Infinity : performance.now() + 30;
  let thumbsLeft = false;
  const fsLabel = Math.min(15, G * s * 0.3);
  if (!exporting) LF.soloBtns = [];

  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const i = r * LF.cols + c;
      if (i >= LF.boards.length) continue;
      if (!exporting && LF.solo >= 0 && i !== LF.solo) continue;
      const B = LF.boards[i], R = lfBoardRect(i);
      const sx = (R.x - vx) * s, sy = (R.y - vy) * s, sw = R.w * s, sh = R.h * s;
      if (sx > W || sy > H || sx + sw < -G * s || sy + sh < -G * s) continue;
      if (!exporting && LF.solo < 0 && B.state === 2 && sw >= 44 && sh >= 30) {
        const z = sw >= 120 && sh >= 80 ? 20 : 15, pad0 = Math.max(2, 0.5 * p * s);
        LF.soloBtns.push({ i, x: sx + sw + pad0 - z - 3, y: sy + sh + pad0 - z - 3, z });
      }

      // frame (the border that separates the boards)
      const pad = Math.max(2, 0.5 * p * s), lw = Math.min(4, Math.max(1, 0.2 * p * s));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#fbf9f4";
      lfRoundRect(ctx, sx - pad, sy - pad, sw + 2 * pad, sh + 2 * pad, Math.min(10, pad * 1.4));
      ctx.fill();
      ctx.lineWidth = lw;
      const hovB = hover && hover.b === i;
      if (B.state === 2) {
        ctx.setLineDash([]);
        ctx.strokeStyle = B.issues ? "#c0392b" : (hovB ? "#d99a00" : "#b45f1c");
      } else {
        ctx.setLineDash([Math.max(3, 6 * s), Math.max(3, 5 * s)]);
        ctx.strokeStyle = B.state === 1 ? "#0f8a7a" : (B.state === 3 ? "#c0392b" : "#a59c8a");
      }
      ctx.stroke();
      ctx.setLineDash([]);

      if (fsLabel >= 6.5) {
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
        ctx.font = `700 ${fsLabel.toFixed(1)}px Segoe UI, system-ui, sans-serif`;
        ctx.fillStyle = B.state === 2 ? "#8f4812" : "#646b7a";
        const tx = sx - pad, ty = sy - pad - Math.max(3, fsLabel * 0.45);
        const head = `Board ${i + 1}`;
        ctx.fillText(head, tx, ty);
        const hw = ctx.measureText(head).width;
        ctx.font = `500 ${(fsLabel * 0.85).toFixed(1)}px Segoe UI, system-ui, sans-serif`;
        ctx.fillStyle = "#646b7a";
        let info = `  ·  ${lfFmt(B.V)} vertices  ·  ${lfFmt(B.trees)} tree${B.trees === 1 ? "" : "s"}`;
        if (B.state === 0) info += "  ·  queued";
        else if (B.state === 1) info += "  ·  routing…";
        else if (B.state === 3) info += "  ·  failed";
        ctx.fillText(info, tx + hw, ty);
        if (B.state === 2 && B.issues) {
          const iw = ctx.measureText(info).width;
          ctx.fillStyle = "#c0392b";
          ctx.fillText(`  ·  ${lfFmt(B.issues)} problem${B.issues === 1 ? "" : "s"}`, tx + hw + iw, ty);
        }
      }

      if (B.state !== 2) {
        ctx.fillStyle = th.board;
        ctx.globalAlpha = 0.22;
        lfRoundRect(ctx, sx, sy, sw, sh, Math.min(8, 0.5 * ps));
        ctx.fill();
        ctx.globalAlpha = 1;
        if (sw > 90 && sh > 30) {
          ctx.fillStyle = "#2b3445"; ctx.globalAlpha = 0.75;
          ctx.textAlign = "center"; ctx.textBaseline = "middle";
          ctx.font = `600 ${Math.min(16, sh / 6).toFixed(1)}px Segoe UI, system-ui, sans-serif`;
          ctx.fillText(B.state === 1 ? "routing…" : B.state === 3 ? "routing failed" : "queued", sx + sw / 2, sy + sh / 2);
          ctx.globalAlpha = 1;
        }
        continue;
      }
      if (ps < 1.6) {
        let t = B.thumb;
        if (!t && performance.now() < thumbBudget) t = lfThumb(B);
        if (t) {
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(t, sx, sy, sw, sh);
        } else {
          thumbsLeft = true;
          ctx.fillStyle = th.board;
          ctx.fillRect(sx, sy, sw, sh);
        }
        continue;
      }
      const cull = { x0: (vx - R.x) / p - 1, x1: (vx + W / s - R.x) / p + 1, y0: (vy - R.y) / p - 1, y1: (vy + H / s - R.y) / p + 1 };
      lfDrawBoardContent(ctx, B, sx, sy, ps, dpr, cull, hover);
    }
  }
  if (!exporting) lfDrawSoloBtns(ctx, dpr);
  return thumbsLeft;
}

// the small "view this board on its own" buttons (bottom right corner of every finished board)
function lfDrawSoloBtns(ctx, dpr) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (const q of LF.soloBtns) {
    const hot = LF.soloHot === q.i;
    ctx.fillStyle = hot ? "#b45f1c" : "rgba(251, 249, 244, 0.92)";
    ctx.strokeStyle = hot ? "#8f4812" : "#3a4354";
    ctx.lineWidth = 1;
    lfRoundRect(ctx, q.x + 0.5, q.y + 0.5, q.z - 1, q.z - 1, 3);
    ctx.fill();
    ctx.stroke();
    // icon: two corner arrows (expand)
    const a = q.z * 0.26, x0 = q.x + a, y0 = q.y + a, x1 = q.x + q.z - a, y1 = q.y + q.z - a, t = q.z * 0.22;
    ctx.strokeStyle = hot ? "#fff" : "#1c2230";
    ctx.lineWidth = q.z >= 18 ? 1.6 : 1.3;
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(x0, y0 + t); ctx.lineTo(x0, y0); ctx.lineTo(x0 + t, y0);
    ctx.moveTo(x0, y0); ctx.lineTo(x0 + t * 1.3, y0 + t * 1.3);
    ctx.moveTo(x1, y1 - t); ctx.lineTo(x1, y1); ctx.lineTo(x1 - t, y1);
    ctx.moveTo(x1, y1); ctx.lineTo(x1 - t * 1.3, y1 - t * 1.3);
    ctx.stroke();
  }
}

function lfSoloBtnAt(clientX, clientY) {
  const rc = $("boardCanvas").getBoundingClientRect(), x = clientX - rc.left, y = clientY - rc.top;
  for (let k = LF.soloBtns.length - 1; k >= 0; k--) {
    const q = LF.soloBtns[k];
    if (x >= q.x - 2 && x <= q.x + q.z + 2 && y >= q.y - 2 && y <= q.y + q.z + 2) return q.i;
  }
  return -1;
}

// show board i on its own; save = remember the current view to go back to it
function lfSoloEnter(i, save) {
  if (i < 0 || i >= LF.boards.length) return;
  if (save !== false && LF.solo < 0) LF.soloSaved = { s: LF.view.s, x: LF.view.x, y: LF.view.y };
  LF.solo = i;
  LF.soloHot = -1;
  lfClearHover();
  $("soloBar").classList.add("on");
  $("soloTitle").textContent = `Board ${i + 1} of ${lfFmt(LF.boards.length)}`;
  $("saveBoardNo").value = i + 1;
  $("gotoBoard").value = i + 1;
  lfFitBoard(i);
  LF.userMoved = true;
  lfPump();
}

// back to all boards; restore = return to the view from before the individual view
function lfSoloExit(restore) {
  if (LF.solo < 0) return;
  const i = LF.solo;
  LF.solo = -1;
  $("soloBar").classList.remove("on");
  lfClearHover();
  if (restore !== false && LF.soloSaved) {
    LF.view.s = Math.min(LF_MAX_SCALE, Math.max(lfMinScale(), LF.soloSaved.s));
    LF.view.x = LF.soloSaved.x; LF.view.y = LF.soloSaved.y;
    lfClampView(); lfZoomLabel();
  } else if (restore !== false) {
    lfFitBoard(i);
  }
  LF.soloSaved = null;
  lfRequestDraw();
  lfPump();
}

function lfSoloReset() {
  LF.solo = -1; LF.soloSaved = null; LF.soloBtns = []; LF.soloHot = -1;
  const bar = $("soloBar");
  if (bar) bar.classList.remove("on");
}

function lfDrawMini() {
  const wrap = $("miniWrap"), mc = $("miniCanvas");
  if (wrap.classList.contains("hidden") || wrap.classList.contains("min")) return;
  const ctx = mc.getContext("2d"), dpr = window.devicePixelRatio || 1;
  const W = mc.clientWidth, H = mc.clientHeight;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, mc.width, mc.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!LF.boards.length || !LF.colX) { $("miniInfo").textContent = ""; return; }
  const m = Math.min(W / LF.totalW, H / LF.totalH);
  const ox = (W - LF.totalW * m) / 2, oy = (H - LF.totalH * m) / 2;
  LF.mini = { m, ox, oy };
  for (let i = 0; i < LF.boards.length; i++) {
    const B = LF.boards[i], R = lfBoardRect(i);
    ctx.fillStyle = B.state === 2 ? (B.issues ? "#c0392b" : "#b45f1c") : B.state === 1 ? "#0f8a7a" : B.state === 3 ? "#c0392b" : "#cbc1ad";
    ctx.globalAlpha = B.state === 2 ? 0.85 : 0.9;
    ctx.fillRect(ox + R.x * m, oy + R.y * m, Math.max(0.6, R.w * m), Math.max(0.6, R.h * m));
  }
  ctx.globalAlpha = 1;
  if (LF.solo >= 0) {
    const R = lfBoardRect(LF.solo);
    ctx.strokeStyle = "#d99a00"; ctx.lineWidth = 2;
    ctx.strokeRect(ox + R.x * m - 2, oy + R.y * m - 2, Math.max(0.6, R.w * m) + 4, Math.max(0.6, R.h * m) + 4);
  }
  const cv = $("boardCanvas"), s = LF.view.s;
  const vx = ox + LF.view.x * m, vy = oy + LF.view.y * m, vw = cv.clientWidth / s * m, vh = cv.clientHeight / s * m;
  ctx.strokeStyle = "#1c2230"; ctx.lineWidth = 1.5;
  ctx.strokeRect(Math.max(0.75, vx), Math.max(0.75, vy), Math.min(W - 1.5, Math.max(3, vw)), Math.min(H - 1.5, Math.max(3, vh)));
  ctx.fillStyle = "rgba(28,34,48,0.10)";
  ctx.fillRect(vx, vy, Math.max(3, vw), Math.max(3, vh));
  $("miniInfo").textContent = `${LF.rows} × ${LF.cols}`;
}

// ---------------------------------------------------------------- hover
function lfPick(clientX, clientY) {
  if (!LF.boards.length || !LF.colX) return null;
  const cv = $("boardCanvas"), rc = cv.getBoundingClientRect(), s = LF.view.s;
  const wx = LF.view.x + (clientX - rc.left) / s, wy = LF.view.y + (clientY - rc.top) / s;
  const c = lfIndexAt(LF.colX, LF.cols, wx), r = lfIndexAt(LF.rowY, LF.rows, wy);
  if (c >= LF.cols || r >= LF.rows) return null;
  const i = r * LF.cols + c;
  if (i >= LF.boards.length) return null;
  if (LF.solo >= 0 && i !== LF.solo) return null;
  const B = LF.boards[i], R = lfBoardRect(i);
  if (wx < R.x || wx > R.x + R.w || wy < R.y || wy > R.y + R.h) return { b: i, l: -1 };
  if (B.state !== 2 || LF.S.pitch * s < 1.6) return { b: i, l: -1 };
  const p = LF.S.pitch, gx = (wx - R.x) / p, gy = (wy - R.y) / p;
  const ix = Math.round(gx), iy = Math.round(gy);
  if ((gx - ix) ** 2 + (gy - iy) ** 2 > 0.45 * 0.45) return { b: i, l: -1 };
  if (!B.padMap) {
    B.padMap = new Map();
    for (let q = 0; q < B.res.x.length; q++) B.padMap.set(B.res.x[q] * 131072 + B.res.y[q], q);
  }
  const l = B.padMap.get(ix * 131072 + iy);
  return { b: i, l: l === undefined ? -1 : l };
}

function lfHover(e) {
  const tip = $("tip");
  const hit = lfPick(e.clientX, e.clientY);
  const prev = LF.hover;
  if (!hit || hit.l < 0) {
    if (prev && prev.l >= 0) { tip.classList.remove("on"); }
    const nb = hit ? hit.b : -1;
    if (!prev || prev.l >= 0 || prev.b !== nb) { LF.hover = hit ? { b: hit.b, l: -1, paths: [], pads: [] } : null; lfRequestDraw(); }
    return;
  }
  if (!prev || prev.b !== hit.b || prev.l !== hit.l) {
    const B = LF.boards[hit.b], r = B.res, l = hit.l;
    const paths = [], pads = [l];
    let parent = -1;
    for (let j = 0; j < r.pu.length; j++) {
      if (r.pu[j] === l) { paths.push(j); pads.push(r.pv[j]); }
      else if (r.pv[j] === l) { paths.push(j); pads.push(r.pu[j]); parent = r.pu[j]; }
    }
    LF.hover = { b: hit.b, l, paths, pads };
    const G = LF.G, name = i => G.names[B.verts[i]];
    const male = G.male[B.verts[l]] === 1;
    const nbrs = pads.slice(1).map(name).sort();
    const kids = nbrs.length - (parent >= 0 ? 1 : 0);
    let isRoot = false;
    for (let q = 0; q < r.roots.length; q++) if (r.roots[q] === l) isRoot = true;
    const shown = nbrs.length > 14 ? nbrs.slice(0, 14).join(", ") + ", …" : nbrs.join(", ");
    tip.innerHTML =
      `<b>${name(l)}</b> <span style="color:${male ? "#4aa3ff" : "#ff4f9a"}">${male ? "male" : "female"}</span>` +
      (isRoot ? ` <span class="k">· root</span>` : "") +
      `<div class="k">board ${hit.b + 1}${parent >= 0 ? ` · parent <b style="font-size:12.5px;color:#e6ecf8">${name(parent)}</b>` : ""} · ${kids} child${kids === 1 ? "" : "ren"}</div>` +
      (nbrs.length ? `<div class="k">connected to ${shown}</div>` : "");
    tip.classList.add("on");
    lfRequestDraw();
  }
  const pad = 14, rr = tip.getBoundingClientRect();
  let x = e.clientX + pad, y = e.clientY + pad;
  if (x + rr.width > window.innerWidth - 8) x = e.clientX - rr.width - pad;
  if (y + rr.height > window.innerHeight - 8) y = e.clientY - rr.height - pad;
  tip.style.left = x + "px"; tip.style.top = y + "px";
}

function lfClearHover() {
  $("tip").classList.remove("on");
  if (LF.hover) { LF.hover = null; lfRequestDraw(); }
}

// ---------------------------------------------------------------- run
function lfChooseCols(k) {
  const want = Math.round(lfNum("boardsPerRow", 0, 0, 2000));
  if (want > 0) return Math.min(want, k);
  const cv = $("boardCanvas");
  const winAspect = Math.max(0.3, Math.min(4, cv.clientWidth / Math.max(1, cv.clientHeight)));
  return Math.max(1, Math.min(k, Math.round(Math.sqrt(k * winAspect / LF.est.aspect))));
}

function lfStart(message) {
  LF.run++;
  lfStopPool();
  LF.pathCache.clear();
  LF.hover = null; LF.focus = null; LF.focusPending = -1;
  LF.userMoved = false;
  lfSoloReset();
  if (!LF.G || !LF.G.N) {
    LF.boards = []; LF.colX = null; LF.agg = null; LF.totalW = LF.totalH = 0;
    $("progBar").style.width = "0%"; $("progText").textContent = "0 / 0 boards";
    lfReports();
    lfRequestDraw();
    lfSetStatus(message || "Load a forest (adjacency list or file) or generate a random one.");
    return;
  }
  LF.S = lfSettings();
  LF.gap = Math.max(4 * LF.S.pitch, 64);
  const rootName = $("rootNode").value.trim().toUpperCase();
  LF.rootId = -1;
  if (rootName) {
    lfEnsureNameMap();
    const id = LF.G.nameMap.get(rootName);
    if (id === undefined) { $("rootNode").value = ""; } else LF.rootId = id;
  }
  const part = lfPartition(LF.G, { perBoard: Math.round(lfNum("perBoard", 400, 10, 20000)), mode: $("balanceBy").value, seed: lfNum("partSeed", 1, 0, 1e9) });
  LF.boards = part.boards;
  LF.boardOf = part.boardOf;
  LF.localOf = part.localOf;
  LF.boards.forEach(B => { B.state = 0; B.res = null; B.thumb = null; B.padMap = null; B.issues = 0; });
  LF.queued = LF.boards.length; LF.routing = 0; LF.done = 0;
  LF.est = { ppv: LF.S.clearance === 3 ? 16 : 9, aspect: LF.S.aspect, wsum: 0, ppvSum: 0, aspSum: 0 };
  LF.cols = lfChooseCols(LF.boards.length);
  LF.rows = Math.ceil(LF.boards.length / LF.cols);
  LF.agg = lfNewAgg();
  LF.t0 = performance.now();
  lfRecomputeGrid(false);
  lfFitBoard(0);
  lfStartPool();
  lfProgress();
  lfReports();
  let note = "";
  if (LF.G.maxTree > 5000) note = ` The largest tree has ${lfFmt(LF.G.maxTree)} vertices and is routed on one board on its own; that board takes long.`;
  if (LF.G.maxDeg > 8) note += ` Some vertex has ${LF.G.maxDeg} edges; a pad has only 8 directions, so conflicts are reported there.`;
  if (message) lfSetStatus(message + ` Divided into ${lfFmt(LF.boards.length)} sub-forests; routing starts…` + note, "busy");
  lfPump();
}

function lfEnsureNameMap() {
  if (LF.G.nameMap) return;
  const m = new Map();
  for (let i = 0; i < LF.G.N; i++) m.set(LF.G.names[i], i);
  LF.G.nameMap = m;
}

function lfLoad(parsed, source, src) {
  if (parsed.errors.length) {
    const shown = parsed.errors.slice(0, 12).map(e => " • " + e).join("\n");
    const total = parsed.errors.length + (parsed.extra || 0);
    const more = total > 12 ? `\n ... and ${total - 12} more.` : "";
    alert(`${source} rejected (${total} problem${total === 1 ? "" : "s"}):\n${shown}${more}\n\nThe current graph was not changed.`);
    lfSetStatus(`${source} rejected: ${parsed.errors[0]}${total > 1 ? ` (+${total - 1} more)` : ""}`, "bad");
    return;
  }
  const G = lfBuildGraph(parsed.names, parsed.male, parsed.eu, parsed.ev);
  if (parsed.nameMap) G.nameMap = parsed.nameMap;
  LF.G = G;
  LF.source = src || null;
  let males = 0;
  for (let i = 0; i < G.N; i++) males += G.male[i];
  lfStart(`Forest loaded from ${source}: ${lfFmt(G.N)} vertices, ${lfFmt(G.E)} edges, ${lfFmt(G.nComp)} tree${G.nComp === 1 ? "" : "s"} ` +
    `(${lfFmt(males)} male, ${lfFmt(G.N - males)} female).`);
}

function lfLater(text, fn) {
  lfSetStatus(text, "busy");
  setTimeout(fn, 30);
}

function lfFromText(text, source, src) {
  lfLater(`Reading ${source}…`, () => {
    const t0 = performance.now();
    const parsed = lfParseList(text);
    if (!parsed.errors.length) {
      parsed.nameMap = null;
    }
    lfLoad(parsed, source, src || { kind: "list", text });
    console.log(`parsed ${source} in ${Math.round(performance.now() - t0)} ms`);
  });
}

function lfGenOptions() {
  // at most 8 children; the generator gives 8 only to the root of a tree and at most 7 to every other vertex, which
  // also has its parent, so no vertex gets more than 8 neighbours (a pad has 8 directions)
  lfValidateAll();
  const maxKids = Math.floor(lfNum("genKids", 4, 1, 8));
  return {
    N: lfNum("genN", 100000, 1, 1000000), maleShare: lfNum("genMale", 0.5, 0, 1),
    lmin: Math.min(lfNum("genLmin", 9, 1, 100000), lfNum("genLmax", 60, 1, 100000)), lmax: lfNum("genLmax", 60, 1, 100000),
    smallShare: lfNum("genSmall", 0.25, 0, 1), maxKids, seed: lfNum("genSeed", 7, 0, 1e9)
  };
}

function lfGenerateNow() {
  const o = lfGenOptions();
  lfLater(`Generating a random forest of ${lfFmt(o.N)} vertices…`, () => lfLoad(lfGenerate(o), "the random generator", { kind: "gen", key: JSON.stringify(o) }));
}

// "Run layout" uses every section: if the forest described by the open input section (the generator settings, or the
// text in the adjacency-list box) differs from the forest on screen, that forest is made first; the division into
// boards and the layout settings are always read again by lfStart.
function lfRunLayout() {
  const on = $("modeSeg").querySelector("button.on");
  const mode = on ? on.dataset.mode : "list";
  if (mode === "gen") {
    const key = JSON.stringify(lfGenOptions());
    if (!LF.G || !LF.source || LF.source.kind !== "gen" || LF.source.key !== key) { lfGenerateNow(); return; }
  } else {
    const text = $("listInput").value;
    if (text.trim() && (!LF.G || !LF.source || LF.source.kind !== "list" || LF.source.text !== text)) { lfFromText(text, "adjacency list"); return; }
  }
  if (!LF.G) { lfSetStatus("Nothing to lay out: load a forest (adjacency list or file) or generate a random one.", "bad"); return; }
  lfStart("Layout recomputed with the current settings.");
}

function lfRandomizeGenders() {
  if (!LF.G) { alert("Nothing to randomize: load or generate a forest first."); return; }
  let m = 0;
  for (let i = 0; i < LF.G.N; i++) { LF.G.male[i] = Math.random() < 0.5 ? 1 : 0; m += LF.G.male[i]; }
  lfStart(`Randomized genders: ${lfFmt(m)} male, ${lfFmt(LF.G.N - m)} female.`);
}

function lfExportList() {
  const G = LF.G;
  if (!G) { alert("Nothing to export yet."); return; }
  const mark = i => (G.male[i] ? "*" : "") + G.names[i];
  const chunks = [];
  let buf = [];
  for (let i = 0; i < G.N; i++) {
    const nb = [];
    for (let a = G.adjOff[i]; a < G.adjOff[i + 1]; a++) nb.push(mark(G.adj[a]));
    buf.push(mark(i) + ":" + nb.join(","));
    if (buf.length === 20000) { chunks.push(buf.join("\n") + "\n"); buf = []; }
  }
  if (buf.length) chunks.push(buf.join("\n") + "\n");
  const url = URL.createObjectURL(new Blob(chunks, { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url; a.download = "forest_list.txt";
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function lfDownloadCanvas(c, name) {
  const a = document.createElement("a");
  a.download = name;
  a.href = c.toDataURL("image/jpeg", 0.95);
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
}

function lfSaveBoard() {
  const i = Math.round(lfNum("saveBoardNo", 1, 1, Math.max(1, LF.boards.length))) - 1;
  const B = LF.boards[i];
  if (!B) { alert("Nothing to save yet."); return; }
  if (B.state !== 2) { alert(`Board ${i + 1} is not routed yet.`); return; }
  const r = B.res, p = LF.S.pitch;
  const ps = Math.min(2 * p, 12000 / Math.max(r.gridW, r.gridH));
  const m = Math.round(ps * 1.2), top = Math.round(Math.max(24, ps * 1.6));
  const c = document.createElement("canvas");
  c.width = Math.ceil(r.gridW * ps) + 2 * m;
  c.height = Math.ceil(r.gridH * ps) + m + top;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f3efe6";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = "#b45f1c";
  ctx.lineWidth = Math.max(2, ps * 0.2);
  ctx.strokeRect(m * 0.5, top - m * 0.5, c.width - m, c.height - top);
  ctx.fillStyle = "#8f4812";
  ctx.font = `700 ${Math.round(top * 0.45)}px Segoe UI, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.fillText(`Board ${i + 1} · ${lfFmt(B.V)} vertices · ${lfFmt(B.trees)} trees`, m * 0.5, (top - m * 0.5) / 2);
  lfDrawBoardContent(ctx, B, m, top, ps, 1, null, null);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  lfDownloadCanvas(c, `electric_map_board_${i + 1}.jpg`);
}

// ---------------------------------------------------------------- page set-up
function lfInit() {
  const wc = $("workerCount");
  const auto = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));
  wc.innerHTML = `<option value="0">Auto (${auto})</option>` + [1, 2, 3, 4, 6, 8, 12, 16].map(n => `<option value="${n}">${n}</option>`).join("");

  // mode switch
  $("modeSeg").addEventListener("click", e => {
    const b = e.target.closest("button[data-mode]");
    if (!b) return;
    $("modeSeg").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    $("listMode").style.display = b.dataset.mode === "list" ? "block" : "none";
    $("genMode").style.display = b.dataset.mode === "gen" ? "block" : "none";
  });

  $("showListGraphBtn").onclick = () => lfFromText($("listInput").value, "adjacency list");
  $("importListBtn").onclick = () => $("importListFile").click();
  $("importListFile").onchange = () => {
    const f = $("importListFile").files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = e => {
      const text = e.target.result;
      if (text.length <= 200000) $("listInput").value = text;
      else $("listInput").value = "";
      $("importListFile").value = "";
      lfFromText(text, `file ${f.name} (${(f.size / 1048576).toFixed(1)} MB)`, text.length <= 200000 ? { kind: "list", text } : { kind: "file" });
    };
    lfSetStatus(`Reading file ${f.name}…`, "busy");
    rd.readAsText(f);
  };
  $("generateBtn").onclick = lfGenerateNow;
  $("exportListBtn").onclick = lfExportList;
  $("clearBtn").onclick = () => { LF.G = null; LF.source = null; $("listInput").value = ""; $("rootNode").value = ""; lfStart("Graph cleared."); };
  $("runLayoutBtn").onclick = lfRunLayout;
  $("randomizeGendersBtn").onclick = lfRandomizeGenders;
  $("saveBoardBtn").onclick = lfSaveBoard;

  // display-only settings
  $("showGrid").onchange = () => { if (LF.S) { LF.S.showGrid = $("showGrid").checked; lfRequestDraw(); } };
  $("boardTheme").onchange = () => {
    if (LF.S) { LF.S.theme = $("boardTheme").value; LF.boards.forEach(B => { B.thumb = null; }); lfRequestDraw(); }
  };
  const reEqualize = () => {
    if (!LF.boards.length) return;
    lfEqualizeBoards();
    lfRecomputeGrid(true);
    lfRequestDraw();
    lfReports();
    if (LF.done === LF.boards.length) lfFinished();
  };
  $("equalBoards").onchange = reEqualize;
  $("sizeMargin").onchange = reEqualize;
  $("showMini").onchange = () => { $("miniWrap").classList.toggle("hidden", !$("showMini").checked); lfResizeCanvas(); };

  // toolbar
  $("zoomInBtn").onclick = () => { LF.userMoved = true; lfSetZoom(LF.view.s * 1.25); };
  $("zoomOutBtn").onclick = () => { LF.userMoved = true; lfSetZoom(LF.view.s / 1.25); };
  $("zoomResetBtn").onclick = () => { LF.userMoved = true; lfSetZoom(1); };
  $("fitFirstBtn").onclick = () => { LF.userMoved = true; if (LF.boards.length) lfFitBoard(lfBoardAtView()); };
  $("fitAllBtn").onclick = () => { LF.userMoved = true; lfFitAll(); };
  const gotoBoard = () => {
    if (!LF.boards.length) return;
    const n = Math.round(lfNum("gotoBoard", 1, 1, LF.boards.length));
    $("gotoBoard").value = n;
    LF.userMoved = true;
    if (LF.solo >= 0) { lfSoloEnter(n - 1, false); return; }
    lfFitBoard(n - 1);
    lfPump();
  };
  $("gotoBoardBtn").onclick = gotoBoard;
  $("gotoBoard").onkeydown = e => { if (e.key === "Enter") gotoBoard(); };
  const findVertex = () => {
    if (!LF.G) return;
    const name = $("findVertex").value.trim().replace(/^\*/, "").toUpperCase();
    if (!name) return;
    lfEnsureNameMap();
    const id = LF.G.nameMap.get(name);
    if (id === undefined) { lfSetStatus(`There is no vertex named ${name}.`, "bad"); return; }
    lfFocusVertex(id);
  };
  $("findVertexBtn").onclick = findVertex;
  $("findVertex").onkeydown = e => { if (e.key === "Enter") findVertex(); };

  // canvas interaction: drag to move, wheel to scroll, ctrl + wheel / pinch to zoom
  const win = $("boardWindow"), cv = $("boardCanvas");
  const ptrs = new Map();
  let drag = null, pinch = null, moved = 0;
  const local = e => { const rc = cv.getBoundingClientRect(); return { x: e.clientX - rc.left, y: e.clientY - rc.top }; };
  let btnDown = -1;
  cv.addEventListener("pointerdown", e => {
    btnDown = ptrs.size === 0 ? lfSoloBtnAt(e.clientX, e.clientY) : -1;
    cv.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, local(e));
    if (ptrs.size === 1) { drag = { x: e.clientX, y: e.clientY, vx: LF.view.x, vy: LF.view.y }; moved = 0; win.classList.add("dragging"); }
    if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s: LF.view.s };
      drag = null;
    }
  });
  cv.addEventListener("pointermove", e => {
    if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, local(e));
    if (pinch && ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      LF.userMoved = true;
      lfSetZoom(pinch.s * d / Math.max(1, pinch.d), (a.x + b.x) / 2, (a.y + b.y) / 2);
      return;
    }
    if (drag) {
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      moved = Math.max(moved, Math.abs(dx) + Math.abs(dy));
      if (moved > 2) {
        LF.userMoved = true;
        LF.view.x = drag.vx - dx / LF.view.s;
        LF.view.y = drag.vy - dy / LF.view.s;
        lfClampView();
        lfClearHover();
        lfRequestDraw();
      }
      return;
    }
    const hot = lfSoloBtnAt(e.clientX, e.clientY);
    if (hot !== (LF.soloHot === undefined ? -1 : LF.soloHot)) { LF.soloHot = hot; lfRequestDraw(); }
    cv.style.cursor = hot >= 0 ? "pointer" : "";
    if (hot >= 0) { lfClearHover(); return; }
    lfHover(e);
  });
  const up = e => {
    ptrs.delete(e.pointerId);
    if (cv.hasPointerCapture(e.pointerId)) cv.releasePointerCapture(e.pointerId);
    if (ptrs.size < 2) pinch = null;
    if (ptrs.size === 0) {
      if (drag && moved > 2) lfPump();
      else if (btnDown >= 0 && lfSoloBtnAt(e.clientX, e.clientY) === btnDown) lfSoloEnter(btnDown, true);
      btnDown = -1;
      drag = null;
      win.classList.remove("dragging");
    }
  };
  cv.addEventListener("pointerup", up);
  cv.addEventListener("pointercancel", up);
  cv.addEventListener("pointerleave", () => { if (!drag) lfClearHover(); });
  cv.addEventListener("wheel", e => {
    e.preventDefault();
    let dx = e.deltaX, dy = e.deltaY;
    if (e.deltaMode === 1) { dx *= 16; dy *= 16; } else if (e.deltaMode === 2) { dx *= 400; dy *= 400; }
    LF.userMoved = true;
    if (e.ctrlKey || e.metaKey) {
      const a = local(e);
      lfSetZoom(LF.view.s * Math.exp(-Math.max(-50, Math.min(50, dy)) * 0.01), a.x, a.y);
    } else {
      if (e.shiftKey && dx === 0) { dx = dy; dy = 0; }
      LF.view.x += dx / LF.view.s;
      LF.view.y += dy / LF.view.s;
      lfClampView();
      lfRequestDraw();
    }
    lfClearHover();
    clearTimeout(LF.wheelTimer);
    LF.wheelTimer = setTimeout(lfPump, 150);
  }, { passive: false });
  let g0 = 1;
  cv.addEventListener("gesturestart", e => { e.preventDefault(); g0 = LF.view.s; });
  cv.addEventListener("gesturechange", e => { e.preventDefault(); const a = local(e); LF.userMoved = true; lfSetZoom(g0 * e.scale, a.x, a.y); });
  cv.addEventListener("gestureend", e => e.preventDefault());
  cv.addEventListener("dblclick", e => {
    if (lfSoloBtnAt(e.clientX, e.clientY) >= 0) return;
    const a = local(e); LF.userMoved = true; lfSetZoom(LF.view.s * 2, a.x, a.y);
  });
  // individual view: back to all boards (button or Escape)
  $("soloBackBtn").onclick = () => lfSoloExit(true);
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape" || LF.solo < 0) return;
    const t = e.target && e.target.tagName;
    if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT") return;
    lfSoloExit(true);
  });

  // overview map: click or drag to jump
  const mc = $("miniCanvas");
  let miniDrag = false;
  const miniJump = e => {
    if (!LF.mini || !LF.boards.length) return;
    const rc = mc.getBoundingClientRect();
    const wx = (e.clientX - rc.left - LF.mini.ox) / LF.mini.m, wy = (e.clientY - rc.top - LF.mini.oy) / LF.mini.m;
    LF.userMoved = true;
    if (LF.solo >= 0) lfSoloExit(false);
    lfCenterOn(wx, wy, LF.view.s);
  };
  mc.addEventListener("pointerdown", e => { e.stopPropagation(); miniDrag = true; mc.setPointerCapture(e.pointerId); miniJump(e); });
  mc.addEventListener("pointermove", e => { if (miniDrag) miniJump(e); });
  mc.addEventListener("pointerup", e => { miniDrag = false; if (mc.hasPointerCapture(e.pointerId)) mc.releasePointerCapture(e.pointerId); lfPump(); });
  $("miniWrap").addEventListener("wheel", e => e.stopPropagation());
  // minimize / restore the overview (only its caption bar stays visible)
  $("miniMinBtn").onclick = e => {
    e.stopPropagation();
    const wrap = $("miniWrap");
    const min = !wrap.classList.contains("min");
    wrap.classList.toggle("min", min);
    $("miniMinBtn").title = min ? "Show the overview" : "Minimize the overview";
    $("miniMinBtn").setAttribute("aria-label", $("miniMinBtn").title);
    if (!min) lfResizeCanvas();
  };

  // resize handle and window size
  const handle = $("boardResizeHandle");
  let hy = 0, hh = 0, hd = false;
  handle.addEventListener("pointerdown", e => { hd = true; hy = e.clientY; hh = win.offsetHeight; handle.setPointerCapture(e.pointerId); e.preventDefault(); });
  handle.addEventListener("pointermove", e => { if (hd) win.style.height = Math.max(200, hh + e.clientY - hy) + "px"; });
  const hstop = e => { hd = false; if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId); };
  handle.addEventListener("pointerup", hstop);
  handle.addEventListener("pointercancel", hstop);
  handle.addEventListener("dblclick", () => { win.style.height = Math.max(320, window.innerHeight - 160) + "px"; });
  win.style.height = Math.max(420, Math.min(760, window.innerHeight - 220)) + "px";
  if (window.ResizeObserver) new ResizeObserver(lfResizeCanvas).observe(win);
  window.addEventListener("resize", lfResizeCanvas);
  lfResizeCanvas();

  // start with a generated example so the page opens with boards to look at
  $("genN").value = 20000;
  lfGenerateNow();
  $("genN").value = 100000;
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", lfInit);
else lfInit();
