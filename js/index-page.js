// ---------------------------------------------------------------- input checks
// Every number field is kept inside its own range: fractions in [0, 1], counts and sizes positive integers, no
// negative values, and the generator's large-tree minimum never above its maximum. A field that is out of range,
// empty or not a number is corrected in place (to the nearest allowed value, or to its default), so the value shown
// is always the value used.
function ebFixNumber(el) {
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

function ebFixRelations(changed) {
  const lo = document.getElementById("genLmin"), hi = document.getElementById("genLmax");
  if (lo && hi && parseFloat(lo.value) > parseFloat(hi.value)) {
    // keep the field that was just edited and move the other one
    if (changed === hi) lo.value = hi.value; else hi.value = lo.value;
  }
}

function ebValidateAll(changed) {
  document.querySelectorAll('input[type="number"]').forEach(ebFixNumber);
  ebFixRelations(changed || null);
}

// runs in the capture phase, before the field's own change handler
document.addEventListener("change", e => {
  if (e.target && e.target.matches && e.target.matches('input[type="number"]')) {
    ebFixNumber(e.target);
    ebFixRelations(e.target);
  }
}, true);

// Page behaviour: segmented mode switch, fit-to-window, hover highlight with tooltip, and a non-blocking relayout
function ebInitPage() {
  const $ = id => document.getElementById(id);

  // --- segmented control drives the (hidden) mode select ---
  const seg = $("modeSeg"), modeSel = $("mode");
  seg.addEventListener("click", e => {
    const b = e.target.closest("button[data-mode]");
    if (!b) return;
    seg.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    modeSel.value = b.dataset.mode;
    modeSel.dispatchEvent(new Event("change"));
  });

  // --- fit the whole board into the window (the window may grow up to the screen height first) ---
  function fitBoard(maxScale) {
    const L = window.ebView.layout, win = $("boardWindow");
    if (!L) return;
    const { w, h } = ebBoardSize(L);
    const rot = window.ebView.rotated;
    const cap = Math.max(320, window.innerHeight - 140);
    const s = Math.min((win.clientWidth - 40) / (rot ? h : w), (cap - 40) / (rot ? w : h), maxScale || 5);
    ebSetZoom(s);
    ebFitWindowHeight();
    win.scrollLeft = 0; win.scrollTop = 0;
  }
  $("fitBtn").onclick = () => fitBoard();

  // --- relayout without freezing the page: show "Routing…" first, then compute (latest request wins);
  //     every new layout is zoomed to fit the window ---
  const syncRelayout = window.ebRelayout;
  let pending = null;
  window.ebRelayout = function (message) {
    ebSetStatus("Routing the board…", "busy");
    if (pending) clearTimeout(pending);
    pending = setTimeout(() => { pending = null; syncRelayout(message); fitBoard(3); }, 30);
  };

  // --- hover: light up the traces of a pad and show a tooltip ---
  const svg = $("board"), tip = $("tip");
  let current = null;
  function clearHover() {
    if (!current) return;
    svg.classList.remove("hovering");
    svg.querySelectorAll(".hl").forEach(e => e.classList.remove("hl"));
    tip.classList.remove("on");
    current = null;
  }
  svg.addEventListener("mouseover", e => {
    const g = e.target.closest ? e.target.closest(".pad") : null;
    if (!g) { clearHover(); return; }
    const n = g.dataset.name;
    if (n === current) return;
    clearHover();
    current = n;
    const L = window.ebView.layout;
    if (!L || !ebGraph[n]) return;
    svg.classList.add("hovering");
    svg.querySelectorAll(`path[data-u="${n}"], path[data-v="${n}"]`).forEach(p => p.classList.add("hl"));
    const nbrs = ebGraph[n].slice().sort(ebCompareLabels);
    nbrs.forEach(m => { const q = svg.querySelector(`.pad[data-name="${m}"]`); if (q) q.classList.add("hl"); });
    let parent = null;
    Object.keys(L.paths).forEach(k => { if (L.paths[k].v === n) parent = L.paths[k].u; });
    const male = ebGender[n] === "M";
    tip.innerHTML =
      `<b>${n}</b> <span style="color:${male ? "#4aa3ff" : "#ff4f9a"}">${male ? "male" : "female"}</span>` +
      (L.roots.includes(n) ? ` <span class="k">· root</span>` : "") +
      `<div class="k">${parent ? `parent <b style="font-size:12.5px;color:#e6ecf8">${parent}</b> · ` : ""}` +
      `${nbrs.length - (parent ? 1 : 0)} child${nbrs.length - (parent ? 1 : 0) === 1 ? "" : "ren"}</div>` +
      (nbrs.length ? `<div class="k">connected to ${nbrs.join(", ")}</div>` : "");
    tip.classList.add("on");
  });
  svg.addEventListener("mousemove", e => {
    if (!current) return;
    const pad = 14, r = tip.getBoundingClientRect();
    let x = e.clientX + pad, y = e.clientY + pad;
    if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - pad;
    if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - pad;
    tip.style.left = x + "px"; tip.style.top = y + "px";
  });
  svg.addEventListener("mouseleave", clearHover);

  // a sample forest so the page opens with a board to look at
  const box = $("listInput");
  if (box && !box.value) {
    box.value = "*A:B,*C,D\nB:*A,*E,F,G\n*C:*A,H,*I\nD:*A,*J\n*E:B,K,*L\nF:B\nG:B,*M\nH:*C\n*I:*C,N,*O\n*J:D\nK:*E\n*L:*E\n*M:G\nN:*I\n*O:*I\nP:*Q,R,*S\n*Q:P\nR:P,*T\n*S:P\n*T:R\nU:";
    ebBuildFromList();
  }
}

// runs after the start-up code of the two scripts above (their listeners were registered first)
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ebInitPage);
else ebInitPage();
