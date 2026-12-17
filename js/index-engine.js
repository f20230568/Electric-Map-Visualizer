// Electric Board Map: a compact, circuit-board-like drawing of a gendered FOREST,
// built on the Family Metro Map rules (Korst, Pronk & van Wijk 2020).
//
// ALGORITHM (overview)
//  1. Grid. Every vertex is a pad on an integer grid point; every edge is a trace made of unit grid steps in one of
//     the 8 octilinear directions k = 0..7 (k * 45 deg), exactly like copper traces on a printed circuit board.
//  2. Gender rule (from the metro map): the LAST segment of the trace that arrives at a child v is
//       orthogonal (k even) if v is female, diagonal (k odd) if v is male.
//     A trace may bend with UNEQUAL segment lengths. Shapes:
//       straight (a), one 45-deg bend (a, b),
//       dogleg / jog (a, c, b: two 45-deg bends back to the first direction - the PCB "offset"),
//       chamfered corner (a, c, b: two 45-deg bends in the SAME sense, i.e. a 90-deg turn with a 45-deg chamfer,
//       the way real boards turn a corner - no sharp 90-deg corners).
//  3. Generation-by-generation routing (like the metro map's breadth-first order) from a root in each tree
//     (the tree's centre, or the Root Node given by the user). Children are routed largest sub-tree first.
//     For every child all candidate traces up to a maximum segment length are enumerated and the cheapest legal one
//     is taken. A candidate is legal when it
//       - never passes through a pad or another trace (traces may run on ADJACENT grid lines) and never crosses a
//         diagonal of another trace,
//       - ends on a free grid point at least the pad clearance (Chebyshev distance) away from every other pad,
//       - arrives with the direction its gender demands.
//     Cost = trace length + bend penalty + compactness x growth of the bounding box (half perimeter)
//            - BUS BONUS for every step that runs parallel to an existing trace on the neighbouring grid line
//              (so traces bundle into dense parallel buses that turn together, as on a real board)
//            - bonus for continuing the parent's line (metro line continuation)
//            + look-ahead penalties when the new pad has fewer free directions than children, or too little free
//              room around it for its sub-tree.
//     If nothing is legal the search length is increased, then a maze router (45-deg turns preferred), then
//     rip-up and reroute; as a last resort a trace with conflicts is drawn and reported.
//  4. Forest packing by FOOTPRINT. Each tree is laid out separately; then the trees are placed one by one (largest
//     first) at the position that keeps the board smallest for the chosen aspect ratio, using their real occupied
//     grid points (not bounding boxes), so small trees nest into the gaps of bigger ones. The same rules as inside a
//     tree hold between trees (no shared points, no crossing diagonals, pad clearance).
//  5. Verification. The final drawing is checked independently of the construction: pads on the same point or too
//     close, traces through pads, overlapping or crossing traces, and the gender rule for every arrival.
//  Coordinates on the grid are exact, so all checks are exact.

const EB_DX = [1, 1, 0, -1, -1, -1, 0, 1];
const EB_DY = [0, 1, 1, 1, 0, -1, -1, -1];
const EB_OFF = 20000;
const EB_SPAN = 40000;
const ebKey = (x, y) => (x + EB_OFF) * EB_SPAN + (y + EB_OFF);
const EB_JOG_MAX = 3;                         // longest middle segment of a dogleg / chamfered corner
// neighbouring parallel grid lines of a step with orientation o = k & 3 (0: -, 1: \, 2: |, 3: /)
const EB_SIDE = [[[0, 1], [0, -1]], [[1, 0], [-1, 0]], [[1, 0], [-1, 0]], [[1, 0], [-1, 0]]];
// true if a trace visits no grid point twice and does not cross itself diagonally
function ebSimplePath(xs, ys) {
  const seen = new Set(), sq = new Set();
  for (let i = 0; i < xs.length; i++) {
    const k = ebKey(xs[i], ys[i]);
    if (seen.has(k)) return false;
    seen.add(k);
    if (i > 0 && xs[i] !== xs[i - 1] && ys[i] !== ys[i - 1]) {
      const base = ebKey(Math.min(xs[i], xs[i - 1]), Math.min(ys[i], ys[i - 1])) * 2;
      const type = (xs[i] - xs[i - 1]) * (ys[i] - ys[i - 1]) > 0 ? 0 : 1;
      if (sq.has(base + 1 - type)) return false;
      sq.add(base + type);
    }
  }
  return true;
}

function ebDirOf(dx, dy) {
  for (let k = 0; k < 8; k++) if (EB_DX[k] === dx && EB_DY[k] === dy) return k;
  return -1;
}

const EB_THEMES = {
  blue:  { board: "#1b4f97", grid: "#3567ad", outline: "#123d78", trace: "#3e8ee0", shine: "#86c3ff", text: "#d6e7ff" },
  green: { board: "#159447", grid: "#2bb862", outline: "#0b6a31", trace: "#36c96a", shine: "#7fe3a2", text: "#d8f5df" }
};

window.ebView = { scale: 1, rotated: false, layout: null, check: null, heightBeforeRotation: null };

function ebNum(id, def, min, max) {
  const el = document.getElementById(id);
  if (el && typeof ebFixNumber === "function") ebFixNumber(el);
  let v = el ? parseFloat(el.value) : NaN;
  if (!isFinite(v)) v = def;
  return Math.min(max, Math.max(min, v));
}

function ebSettings() {
  const dog = document.getElementById("allowDoglegs");
  const ord = document.getElementById("placementOrder");
  const grid = document.getElementById("showGrid");
  const theme = document.getElementById("boardTheme");
  const sq = document.getElementById("squeezeBoard");
  return {
    pitch: ebNum("gridPitch", 18, 12, 40),
    maxSeg: Math.round(ebNum("maxSegment", 6, 2, 12)),
    clearance: Math.round(ebNum("padClearance", 2, 2, 3)),
    compact: ebNum("compactness", 1.5, 0, 6),
    aspect: ebNum("boardAspect", 1.6, 0.3, 4),
    doglegs: dog ? dog.checked : true,
    order: ord ? ord.value : "bfs",
    bus: ebNum("busBundling", 0.5, 0, 1.5),   // bonus per step that runs parallel to a neighbouring trace
    squeeze: sq ? sq.checked : true,          // rip-up compaction of every tree
    squeezeMs: ebNum("squeezeMs", 800, 0, 10000),  // time budget of the squeeze pass (shared by all trees)
    chooseMs: 0,                              // extra attempts for a smaller board: off (with small trees in the forest
                                              // the board size is set by the packing; retries still run while routes
                                              // conflict)
    outward: 0,             // reward per grid step away from the root (0 = off)
    roomPerVertex: 1.5,     // free grid points wanted around a new pad per vertex of its sub-tree
    roomWeight: 1.0,
    roomMaxRadius: 2,       // radius (grid steps) of the free-room look-ahead
    showGrid: grid ? grid.checked : false,
    theme: theme && EB_THEMES[theme.value] ? theme.value : "blue"
  };
}

// --- Tree helpers ---
function ebTreeCentre(comp) {
  if (comp.length <= 2) return comp[0];
  const inComp = new Set(comp);
  const bfs = start => {
    const dist = { [start]: 0 }, par = { [start]: null };
    const q = [start];
    let last = start;
    for (let i = 0; i < q.length; i++) {
      const u = q[i];
      last = u;
      ebGraph[u].forEach(v => {
        if (inComp.has(v) && !(v in dist)) { dist[v] = dist[u] + 1; par[v] = u; q.push(v); }
      });
    }
    return { last, par };
  };
  const a = bfs(comp[0]).last;
  const r = bfs(a);
  const path = [];
  for (let x = r.last; x !== null; x = r.par[x]) path.push(x);
  return path[Math.floor(path.length / 2)];
}

// --- 1-3. Layout of one tree on the grid ---
function ebLayoutTree(comp, root, S) {
  const pads = new Map();     // key -> vertex
  const trace = new Map();    // key -> edge key (intermediate trace points)
  const diag = new Map();     // square key * 2 + type -> edge key (type 0 = "\", 1 = "/")
  const ori = new Map();      // key -> [n0, n1, n2, n3]: number of trace steps of each orientation touching the point
  const pos = {}, inDir = {}, paths = {}, forced = [];
  const bb = { minX: 0, maxX: 0, minY: 0, maxY: 0 };

  // Rooted tree
  const parent = { [root]: null }, children = {}, bfsOrder = [root];
  for (let i = 0; i < bfsOrder.length; i++) {
    const u = bfsOrder[i];
    children[u] = [];
    ebGraph[u].forEach(v => {
      if (!(v in parent)) { parent[v] = u; children[u].push(v); bfsOrder.push(v); }
    });
  }
  const size = {};
  for (let i = bfsOrder.length - 1; i >= 0; i--) {
    const u = bfsOrder[i];
    size[u] = 1 + children[u].reduce((s, c) => s + size[c], 0);
  }
  Object.keys(children).forEach(u => {
    children[u].sort((a, b) => (size[b] - size[a]) || ebCompareLabels(a, b));
  });
  let order = bfsOrder;
  if (S.order === "dfs") {
    order = [];
    const stack = [root];
    while (stack.length) {
      const u = stack.pop();
      order.push(u);
      for (let i = children[u].length - 1; i >= 0; i--) stack.push(children[u][i]);
    }
  }

  pos[root] = { x: 0, y: 0 };
  pads.set(ebKey(0, 0), root);
  const pending = { [root]: children[root].length };   // children of a placed pad that still need a trace

  const C = S.clearance;
  let limit = null;   // optional box the routing must stay inside (used by the squeeze pass)
  const inLimit = (x, y) => !limit || (x >= limit.minX && x <= limit.maxX && y >= limit.minY && y <= limit.maxY);
  const diagSlot = (x1, y1, x2, y2) => {
    const sx = Math.min(x1, x2), sy = Math.min(y1, y2);
    const type = ((x2 - x1) * (y2 - y1) > 0) ? 0 : 1;
    return { mine: ebKey(sx, sy) * 2 + type, other: ebKey(sx, sy) * 2 + (1 - type) };
  };
  // the slots alone, without creating an object (used in the hot loops)
  const diagMine = (x1, y1, x2, y2) => ebKey(Math.min(x1, x2), Math.min(y1, y2)) * 2 + (((x2 - x1) * (y2 - y1) > 0) ? 0 : 1);
  const diagOther = (x1, y1, x2, y2) => ebKey(Math.min(x1, x2), Math.min(y1, y2)) * 2 + (((x2 - x1) * (y2 - y1) > 0) ? 1 : 0);

  // Orientation bookkeeping of committed traces (used by the bus bonus)
  function addOri(xs, ys, delta) {
    for (let i = 1; i < xs.length; i++) {
      const o = ebDirOf(xs[i] - xs[i - 1], ys[i] - ys[i - 1]) & 3;
      for (const j of [i - 1, i]) {
        const key = ebKey(xs[j], ys[j]);
        let a = ori.get(key);
        if (!a) { a = [0, 0, 0, 0]; ori.set(key, a); }
        a[o] += delta;
        if (a[0] + a[1] + a[2] + a[3] <= 0) ori.delete(key);
      }
    }
  }

  // Bus bonus of the step (ax, ay) -> (bx, by) in direction k: an existing trace runs parallel to it on a
  // neighbouring grid line (both neighbouring points carry a step of the same orientation)
  function busGain(ax, ay, bx, by, k) {
    if (S.bus <= 0) return 0;
    const o = k & 3;
    for (const [ox, oy] of EB_SIDE[o]) {
      const pa = ori.get(ebKey(ax + ox, ay + oy));
      if (!pa || pa[o] <= 0) continue;
      const pb = ori.get(ebKey(bx + ox, by + oy));
      if (pb && pb[o] > 0) return S.bus;
    }
    return 0;
  }

  // Free directions around a placed pad (neighbour point free and no crossing diagonal)
  function freeDirsAt(x, y) {
    let f = 0;
    for (let k = 0; k < 8; k++) {
      const qx = x + EB_DX[k], qy = y + EB_DY[k];
      const qk = ebKey(qx, qy);
      if (pads.has(qk) || trace.has(qk)) continue;
      if ((k & 1) && diag.has(diagOther(x, y, qx, qy))) continue;
      f++;
    }
    return f;
  }

  // Free landing points two steps away from a pad (where the pads of its children can go)
  function landingPointsAt(x, y) {
    let f = 0;
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
        const qx = x + dx, qy = y + dy;
        const qk = ebKey(qx, qy);
        if (pads.has(qk) || trace.has(qk) || padTooClose(qx, qy, ebKey(x, y))) continue;
        f++;
      }
    }
    return f;
  }

  function padTooClose(x, y, ignoreKey) {
    for (let dx = -(C - 1); dx <= C - 1; dx++) {
      for (let dy = -(C - 1); dy <= C - 1; dy++) {
        const k = ebKey(x + dx, y + dy);
        if (k !== ignoreKey && pads.has(k)) return true;
      }
    }
    return false;
  }

  // Finds a trace for child v of u (null if none fits and conflicts are not allowed)
  function findRoute(u, v, allowConflicts) {
    const P = pos[u];
    const wantEven = ebGender[v] !== "M";
    const kids = children[v].length;
    const want = size[v] - 1;
    const roomRadius = Math.min(S.roomMaxRadius, Math.max(2, Math.ceil(Math.sqrt(size[v]) * 0.9)));
    const roomWant = Math.min(want * S.roomPerVertex, ((2 * roomRadius + 1) ** 2 - 1) * 0.85);
    let best = null;

    // Reservation: a trace may not take the last free directions of a pad whose children are still waiting
    const freeCache = new Map();
    const landCache = new Map();
    const hits = new Map();
    const landHits = new Map();
    const needOf = w => (w === u ? pending[u] - 1 : (pending[w] || 0));
    const freeOf = w => {
      if (!freeCache.has(w)) freeCache.set(w, freeDirsAt(pos[w].x, pos[w].y));
      return freeCache.get(w);
    };
    const landOf = w => {
      if (!landCache.has(w)) landCache.set(w, landingPointsAt(pos[w].x, pos[w].y));
      return landCache.get(w);
    };
    // For every grid point, the pads with waiting children at Chebyshev distance 1 (near) and 2 (ring, without u),
    // built once per call: each step then costs one lookup instead of a 5 x 5 scan (same result).
    const waitNear = new Map(), waitRing = new Map();
    Object.keys(pending).forEach(w => {
      if (!pos[w] || needOf(w) <= 0) return;
      for (let dx = -2; dx <= 2; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
          if (dx === 0 && dy === 0) continue;
          const ring = Math.max(Math.abs(dx), Math.abs(dy)) === 2;
          if (ring && w === u) continue;
          const m = ring ? waitRing : waitNear, k = ebKey(pos[w].x + dx, pos[w].y + dy);
          if (!m.has(k)) m.set(k, []);
          m.get(k).push(w);
        }
      }
    });
    // per end point caches of the look-ahead (they depend only on the committed drawing)
    const endCache = new Map();

    const xs = [], ys = [];          // current candidate path (grid points, starting at P)
    const corners = [];              // indices of bend points
    const gains = [];                // bus bonus of every step of the candidate
    let len = 0, collisions = 0, gain = 0;

    function free(x, y, k, forcedMode) {
      // returns -1 = blocked, 0 = free, 1 = free only by colliding (forced mode)
      if (!inLimit(x, y)) return -1;
      const key = ebKey(x, y);
      if (pads.has(key)) return -1;
      let hit = 0;
      if (trace.has(key)) hit++;
      if (k & 1) {
        const px = x - EB_DX[k], py = y - EB_DY[k];
        if (diag.has(diagOther(px, py, x, y)) || diag.has(diagMine(px, py, x, y))) hit++;
      }
      for (let i = 0; i < xs.length; i++) if (xs[i] === x && ys[i] === y) return -1;
      if (hit === 0) return 0;
      return forcedMode ? hit : -1;
    }

    function evaluate(finalDir, d1, bends) {
      const n = xs.length - 1;
      const ex = xs[n], ey = ys[n];
      const ekey = ebKey(ex, ey);
      // end point legal? (cached; null = not legal)
      let ec = endCache.get(ekey);
      if (ec === undefined) {
        ec = (trace.has(ekey) || padTooClose(ex, ey)) ? null : { nb: null, room: 0 };
        endCache.set(ekey, ec);
      }
      if (ec === null) return;

      // bounding-box growth (corner points of the trace are enough: segments are straight between them)
      let minX = bb.minX, maxX = bb.maxX, minY = bb.minY, maxY = bb.maxY;
      const consider = i => {
        if (xs[i] < minX) minX = xs[i];
        if (xs[i] > maxX) maxX = xs[i];
        if (ys[i] < minY) minY = ys[i];
        if (ys[i] > maxY) maxY = ys[i];
      };
      corners.forEach(consider);
      consider(n);
      const growth = (maxX - minX + maxY - minY) - (bb.maxX - bb.minX + bb.maxY - bb.minY);

      // exact lower bound of the score (look-ahead penalties are >= 0, continuation bonus <= 1): skip the
      // expensive look-ahead when this candidate cannot beat the best one found so far
      if (best) {
        const outwardMax = S.outward * (Math.max(Math.abs(ex), Math.abs(ey)) - Math.max(Math.abs(P.x), Math.abs(P.y)));
        const lb = len - gain + 0.7 * bends + S.compact * growth - 1.0 - outwardMax + collisions * 400;
        if (lb >= best.score - 1e-9) return;
      }

      // committed-state look-ahead data of this end point (computed once, only for candidates that pass the bound)
      if (ec.nb === null) {
        const nb = [];
          for (let k = 0; k < 8; k++) {
            const qx = ex + EB_DX[k], qy = ey + EB_DY[k];
            const qk = ebKey(qx, qy);
            if (pads.has(qk) || trace.has(qk)) continue;
            if ((k & 1) && diag.has(diagOther(ex, ey, qx, qy))) continue;
            nb.push(qx, qy);
          }
          let room = 0;
          if (want > 0) {
            const R = roomRadius;
            for (let dx = -R; dx <= R; dx++) {
              for (let dy = -R; dy <= R; dy++) {
                if (dx === 0 && dy === 0) continue;
                const qk = ebKey(ex + dx, ey + dy);
                if (!pads.has(qk) && !trace.has(qk)) room++;
              }
            }
          }
          ec.nb = nb;
          ec.room = room;
      }
      // look-ahead: free directions at the new pad for its own children (minus the candidate's own points), and
      // free room for its sub-tree (over a radius that grows with the size of the sub-tree)
      let freeDirs = 0;
      for (let q = 0; q < ec.nb.length; q += 2) {
        const qx = ec.nb[q], qy = ec.nb[q + 1];
        let onPath = false;
        for (let i = 0; i < n; i++) if (xs[i] === qx && ys[i] === qy) { onPath = true; break; }
        if (!onPath) freeDirs++;
      }
      let roomPen = 0;
      if (want > 0) roomPen = S.roomWeight * Math.max(0, roomWant - ec.room);
      // radial growth (metro map): reward moving away from the root of the tree
      const outward = S.outward * (Math.max(Math.abs(ex), Math.abs(ey)) - Math.max(Math.abs(P.x), Math.abs(P.y)));
      const lookPen = Math.max(0, kids - freeDirs) * 60;
      const cont = (inDir[u] !== undefined && d1 === inDir[u]) ? 1.0 : 0;
      const score = len - gain + 0.7 * bends + S.compact * growth + lookPen + roomPen - cont - outward + collisions * 400;

      if (!best || score < best.score - 1e-9) {
        best = { score, xs: xs.slice(), ys: ys.slice(), finalDir, bends, collisions };
      }
    }

    // pads with waiting children next to point (x, y); returns false if taking the point would starve one of them
    // (the ring test skips u itself: the current trace usually lands next to u)
    function reserveHit(x, y, apply) {
      const key = ebKey(x, y);
      const near = waitNear.get(key), ring = waitRing.get(key);
      if (!near && !ring) return true;
      if (apply === 0) {
        if (near) for (const w of near) {
          if (freeOf(w) - ((hits.get(w) || 0) + 1) < needOf(w)) return false;
        }
        if (ring) for (const w of ring) {
          if (landOf(w) - ((landHits.get(w) || 0) + 1) < needOf(w)) return false;
        }
        return true;
      }
      if (near) for (const w of near) hits.set(w, (hits.get(w) || 0) + apply);
      if (ring) for (const w of ring) landHits.set(w, (landHits.get(w) || 0) + apply);
      return true;
    }

    function stepTo(k, forcedMode) {
      const n = xs.length - 1;
      const x = xs[n] + EB_DX[k], y = ys[n] + EB_DY[k];
      const f = free(x, y, k, forcedMode);
      if (f < 0) return false;
      if (!forcedMode) {
        if (!reserveHit(x, y, 0)) return false;
        reserveHit(x, y, 1);
      }
      const g = forcedMode ? 0 : busGain(xs[n], ys[n], x, y, k);
      xs.push(x); ys.push(y);
      gains.push(g);
      gain += g;
      len += (k & 1) ? Math.SQRT2 : 1;
      collisions += f;
      return true;
    }
    function unstep(k, f, forcedMode) {
      if (!forcedMode) reserveHit(xs[xs.length - 1], ys[ys.length - 1], -1);
      xs.pop(); ys.pop();
      gain -= gains.pop();
      len -= (k & 1) ? Math.SQRT2 : 1;
      collisions -= f;
    }
    // Branch and bound: when every further step adds a non-negative cost (bus bonus <= 1, no radial reward), a
    // partial trace whose lower bound already reaches the best score cannot be extended into a better candidate,
    // so the walk stops there (exact: the same best candidate is found, only faster).
    const canPrune = S.bus <= 1 && S.outward === 0;
    function partialBound() {
      const n = xs.length - 1;
      let minX = bb.minX, maxX = bb.maxX, minY = bb.minY, maxY = bb.maxY;
      for (let c = 0; c <= corners.length; c++) {
        const i = c < corners.length ? corners[c] : n;
        if (xs[i] < minX) minX = xs[i];
        if (xs[i] > maxX) maxX = xs[i];
        if (ys[i] < minY) minY = ys[i];
        if (ys[i] > maxY) maxY = ys[i];
      }
      const growth = (maxX - minX + maxY - minY) - (bb.maxX - bb.minX + bb.maxY - bb.minY);
      return len - gain + 0.7 * corners.length + S.compact * growth - 1.0 + collisions * 400;
    }
    // walk with bookkeeping of collision counts so steps can be undone
    function walk(k, forcedMode, maxLen, onEach) {
      const hist = [];
      for (let i = 1; i <= maxLen; i++) {
        const before = collisions;
        if (!stepTo(k, forcedMode)) break;
        hist.push(collisions - before);
        if (canPrune && best && partialBound() >= best.score - 1e-9) break;
        onEach(i);
      }
      for (let i = hist.length - 1; i >= 0; i--) unstep(k, hist[i], forcedMode);
    }

    function search(L, jog, forcedMode) {
      xs.length = 0; ys.length = 0; corners.length = 0; gains.length = 0; hits.clear(); landHits.clear();
      xs.push(P.x); ys.push(P.y);
      len = 0; collisions = 0; gain = 0;
      for (let d1 = 0; d1 < 8; d1++) {
        walk(d1, forcedMode, L, () => {
          if (((d1 & 1) === 0) === wantEven) evaluate(d1, d1, 0);
          for (const s of [1, -1]) {
            const d2 = (d1 + s + 8) % 8;
            corners.push(xs.length - 1);
            walk(d2, forcedMode, L, c => {
              if (((d2 & 1) === 0) === wantEven) evaluate(d2, d1, 1);
              // two-bend shapes: the last segment has the parity of d1
              if (jog && c <= EB_JOG_MAX && ((d1 & 1) === 0) === wantEven) {
                corners.push(xs.length - 1);
                walk(d1, forcedMode, L, () => evaluate(d1, d1, 2));            // dogleg: back to d1
                const d3 = (d2 + s + 8) % 8;
                walk(d3, forcedMode, L, () => evaluate(d3, d1, 2));            // chamfered 90-deg corner
                corners.pop();
              }
            });
            corners.pop();
          }
        });
      }
    }

    // Maze router (Lee / Dijkstra on the grid, as used for PCB routing): any number of 45-degree turns; 90-degree
    // turns are allowed but expensive (a real board chamfers its corners).
    // Used when no straight / one-bend / dogleg trace fits. The state is (grid point, direction of arrival).
    function mazeRoute(strictLookahead) {
      const MAX_EXPANSIONS = 60000;
      const heap = [];
      const push = (c, s) => {
        heap.push({ c, s });
        let i = heap.length - 1;
        while (i > 0) {
          const pi = (i - 1) >> 1;
          if (heap[pi].c <= heap[i].c) break;
          [heap[pi], heap[i]] = [heap[i], heap[pi]];
          i = pi;
        }
      };
      const pop = () => {
        const top = heap[0];
        const last = heap.pop();
        if (heap.length) {
          heap[0] = last;
          let i = 0;
          for (;;) {
            const l = 2 * i + 1, r = l + 1;
            let m = i;
            if (l < heap.length && heap[l].c < heap[m].c) m = l;
            if (r < heap.length && heap[r].c < heap[m].c) m = r;
            if (m === i) break;
            [heap[m], heap[i]] = [heap[i], heap[m]];
            i = m;
          }
        }
        return top;
      };
      const dist = new Map(), prev = new Map(), info = new Map();
      const stateKey = (x, y, d) => ebKey(x, y) * 8 + d;

      const stepOk = (fx, fy, d) => {
        const x = fx + EB_DX[d], y = fy + EB_DY[d];
        if (!inLimit(x, y)) return null;
        const k = ebKey(x, y);
        if (pads.has(k) || trace.has(k)) return null;
        if ((d & 1) && (diag.has(diagOther(fx, fy, x, y)) || diag.has(diagMine(fx, fy, x, y)))) return null;
        let extra = 0;
        const near = waitNear.get(k), ring = waitRing.get(k);
        if (near) for (const w of near) {
          if (freeOf(w) - 1 < needOf(w)) return null;   // would starve a pad that still has children to route
          extra += 2;
        }
        if (ring) for (const w of ring) {
          if (landOf(w) - 1 < needOf(w)) return null;
          extra += 1;
        }
        const stepLen = (d & 1) ? Math.SQRT2 : 1;
        const g = Math.min(busGain(fx, fy, x, y, d), stepLen - 0.2);   // keeps every step cost positive
        return { x, y, extra: extra - g };
      };

      for (let d = 0; d < 8; d++) {
        const s = stepOk(P.x, P.y, d);
        if (!s) continue;
        const sk = stateKey(s.x, s.y, d);
        const c = ((d & 1) ? Math.SQRT2 : 1) + s.extra;
        dist.set(sk, c);
        prev.set(sk, -1);
        info.set(sk, { x: s.x, y: s.y, d });
        push(c, sk);
      }

      let expansions = 0;
      while (heap.length && expansions < MAX_EXPANSIONS) {
        const { c, s } = pop();
        if (c > dist.get(s)) continue;
        expansions++;
        const st = info.get(s);
        // goal test: valid pad position, arrival direction obeys the gender rule
        if (((st.d & 1) === 0) === wantEven && !padTooClose(st.x, st.y) &&
            (!strictLookahead || freeDirsAt(st.x, st.y) >= kids)) {
          const pxs = [], pys = [];
          let bends = 0, lastD = st.d;
          for (let cur = s; cur !== -1; cur = prev.get(cur)) {
            const ci = info.get(cur);
            pxs.push(ci.x); pys.push(ci.y);
            if (ci.d !== lastD) { bends++; lastD = ci.d; }
          }
          pxs.push(P.x); pys.push(P.y);
          pxs.reverse(); pys.reverse();
          // The search runs on (point, direction) states, so the cheapest path may visit a grid point twice
          // (typically through the goal point with the wrong parity and back). Such a path is not a valid trace:
          // it is skipped and the search continues.
          if (ebSimplePath(pxs, pys)) return { score: c, xs: pxs, ys: pys, finalDir: st.d, bends, collisions: 0 };
        }
        for (const turn of [0, 1, -1, 2, -2]) {
          const nd = (st.d + turn + 8) % 8;
          const nx = stepOk(st.x, st.y, nd);
          if (!nx) continue;
          const nc = c + ((nd & 1) ? Math.SQRT2 : 1) + (turn === 0 ? 0 : (Math.abs(turn) === 1 ? 0.7 : 3.0)) + nx.extra;
          const nk = stateKey(nx.x, nx.y, nd);
          if (!dist.has(nk) || nc < dist.get(nk) - 1e-9) {
            dist.set(nk, nc);
            prev.set(nk, s);
            info.set(nk, { x: nx.x, y: nx.y, d: nd });
            push(nc, nk);
          }
        }
      }
      return null;
    }

    const lengths = [S.maxSeg, S.maxSeg * 2];
    for (const L of lengths) {
      search(L, S.doglegs && L === S.maxSeg, false);
      if (best) break;
    }
    if (!best) best = mazeRoute(true) || mazeRoute(false);
    if (best || !allowConflicts) return best;

    search(Math.max(S.maxSeg * 2, (bb.maxX - bb.minX) + (bb.maxY - bb.minY) + 4), false, true);
    if (!best) {
      // last resort: a new pad just outside the tree, joined by a straight trace (reported as a conflict)
      const x = bb.maxX + C + 1;
      const xs2 = [P.x], ys2 = [P.y];
      for (let cx = P.x + 1; cx <= x; cx++) { xs2.push(cx); ys2.push(P.y); }
      best = { score: 0, xs: xs2, ys: ys2, finalDir: 0, bends: 0, collisions: 1 };
    }
    return best;
  }

  function commit(u, v, best) {
    const ek = [u, v].sort().join("-");
    const n = best.xs.length - 1;
    pos[v] = { x: best.xs[n], y: best.ys[n] };
    pads.set(ebKey(pos[v].x, pos[v].y), v);
    for (let i = 1; i <= n; i++) {
      const x = best.xs[i], y = best.ys[i];
      if (i < n) trace.set(ebKey(x, y), ek);
      const px = best.xs[i - 1], py = best.ys[i - 1];
      if (x !== px && y !== py) diag.set(diagSlot(px, py, x, y).mine, ek);
      if (x < bb.minX) bb.minX = x;
      if (x > bb.maxX) bb.maxX = x;
      if (y < bb.minY) bb.minY = y;
      if (y > bb.maxY) bb.maxY = y;
    }
    addOri(best.xs, best.ys, 1);
    inDir[v] = best.finalDir;
    pending[u] = Math.max(0, (pending[u] || 0) - 1);
    pending[v] = children[v].length;
    paths[ek] = { u, v, xs: best.xs, ys: best.ys, bends: best.bends };
    if (best.collisions > 0) forced.push(`${u} → ${v}`);
  }

  // --- Rip-up and reroute (as in PCB routers) ---
  // A trace to a vertex whose own children are not placed yet can be removed and drawn again elsewhere.
  function ripUp(ek) {
    const p = paths[ek];
    const n = p.xs.length - 1;
    for (let i = 1; i <= n; i++) {
      if (i < n) trace.delete(ebKey(p.xs[i], p.ys[i]));
      const px = p.xs[i - 1], py = p.ys[i - 1];
      if (p.xs[i] !== px && p.ys[i] !== py) diag.delete(diagSlot(px, py, p.xs[i], p.ys[i]).mine);
    }
    addOri(p.xs, p.ys, -1);
    pads.delete(ebKey(pos[p.v].x, pos[p.v].y));
    delete pos[p.v];
    delete inDir[p.v];
    delete pending[p.v];
    delete paths[ek];
    pending[p.u] = (pending[p.u] || 0) + 1;
  }

  function snapshot() {
    return {
      pads: new Map(pads), trace: new Map(trace), diag: new Map(diag),
      ori: new Map(Array.from(ori, ([k, a]) => [k, a.slice()])),
      pos: Object.assign({}, pos), inDir: Object.assign({}, inDir), paths: Object.assign({}, paths),
      pending: Object.assign({}, pending), bb: Object.assign({}, bb), forced: forced.length
    };
  }

  function restore(s) {
    const refill = (m, src) => { m.clear(); src.forEach((val, key) => m.set(key, val)); };
    refill(pads, s.pads); refill(trace, s.trace); refill(diag, s.diag);
    ori.clear(); s.ori.forEach((a, k) => ori.set(k, a.slice()));
    const reobj = (o, src) => { Object.keys(o).forEach(k => delete o[k]); Object.assign(o, src); };
    reobj(pos, s.pos); reobj(inDir, s.inDir); reobj(paths, s.paths); reobj(pending, s.pending);
    Object.assign(bb, s.bb);
    forced.length = s.forced;
  }

  // Routes v from u; when it does not fit, nearby movable traces are ripped up and rerouted after v
  function route(u, v) {
    const direct = findRoute(u, v, false);
    if (direct) { commit(u, v, direct); return true; }

    const P = pos[u];
    const movable = Object.keys(paths)
      .map(ek => paths[ek])
      .filter(p => p.v !== u && children[p.v].every(c => !(c in pos)))
      .map(p => {
        let d = Infinity;
        for (let i = 1; i < p.xs.length; i++) d = Math.min(d, Math.max(Math.abs(p.xs[i] - P.x), Math.abs(p.ys[i] - P.y)));
        return { ek: [p.u, p.v].sort().join("-"), u: p.u, v: p.v, d };
      })
      .filter(m => m.d <= 4)
      .sort((a, b) => a.d - b.d);

    for (let m = 1; m <= Math.min(6, movable.length); m++) {
      const saved = snapshot();
      const ripped = movable.slice(0, m);
      ripped.forEach(r => ripUp(r.ek));
      const r0 = findRoute(u, v, false);
      if (r0) {
        commit(u, v, r0);
        let ok = true;
        for (const r of ripped) {
          const rr = findRoute(r.u, r.v, false);
          if (!rr) { ok = false; break; }
          commit(r.u, r.v, rr);
        }
        if (ok) return true;
      }
      restore(saved);
    }

    commit(u, v, findRoute(u, v, true));
    return true;
  }

  for (const u of order) {
    for (const v of children[u]) {
      route(u, v);
    }
  }

  // --- Squeeze (rip-up compaction, as in VLSI / PCB layout compaction) ---
  // Repeatedly takes one side of the bounding box, rips up every sub-tree that touches that side and routes it
  // again inside the box shrunk by one grid step. A shrink is kept only if everything routes without conflicts.
  function recomputeBB() {
    bb.minX = bb.maxX = pos[root].x;
    bb.minY = bb.maxY = pos[root].y;
    Object.keys(paths).forEach(ek => {
      const p = paths[ek];
      for (let i = 0; i < p.xs.length; i++) {
        if (p.xs[i] < bb.minX) bb.minX = p.xs[i];
        if (p.xs[i] > bb.maxX) bb.maxX = p.xs[i];
        if (p.ys[i] < bb.minY) bb.minY = p.ys[i];
        if (p.ys[i] > bb.maxY) bb.maxY = p.ys[i];
      }
    });
  }
  function squeeze(budget) {
    const t0 = performance.now();
    let lastDur = 0;
    const maxRip = Math.max(12, Math.ceil(bfsOrder.length * 0.3));
    const subtree = v => { const out = [v]; for (let i = 0; i < out.length; i++) out.push(...children[out[i]]); return out; };
    let fails = 0, side = 0, shrinks = 0;
    while (fails < 4) {
      const stepStart = performance.now();
      if (stepStart - t0 + lastDur > budget) break;   // start a step only if it should finish within the budget
      const sd = side;
      side = (side + 1) % 4;
      recomputeBB();
      const horizontal = sd < 2;
      if ((horizontal ? bb.maxX - bb.minX : bb.maxY - bb.minY) < 2) { fails++; continue; }
      const line = [bb.maxX, bb.minX, bb.maxY, bb.minY][sd];
      const onLine = (x, y) => (horizontal ? x : y) === line;
      const lim = Object.assign({}, bb);
      if (sd === 0) lim.maxX--; else if (sd === 1) lim.minX++; else if (sd === 2) lim.maxY--; else lim.minY++;

      const touch = new Set();
      Object.keys(pos).forEach(v => { if (onLine(pos[v].x, pos[v].y)) touch.add(v); });
      Object.keys(paths).forEach(ek => {
        const p = paths[ek];
        for (let i = 0; i < p.xs.length; i++) if (onLine(p.xs[i], p.ys[i])) { touch.add(p.v); break; }
      });
      if (touch.has(root)) { fails++; continue; }
      const R = new Set();
      touch.forEach(v => subtree(v).forEach(w => R.add(w)));
      if (R.size > maxRip) { fails++; continue; }

      const saved = snapshot();
      const forcedBefore = forced.length;
      order.filter(v => R.has(v)).reverse().forEach(v => ripUp([parent[v], v].sort().join("-")));
      recomputeBB();
      limit = lim;
      for (const v of order) if (R.has(v)) route(parent[v], v);
      limit = null;
      if (forced.length > forcedBefore) { restore(saved); fails++; }
      else { fails = 0; shrinks++; }
      lastDur = performance.now() - stepStart;
    }
    recomputeBB();
    return shrinks;
  }
  const result = { pos, paths, bb, forced, root, shrinks: 0 };
  // the squeeze works on the internal state, so it can also be run later on a chosen attempt (no re-layout)
  result.squeeze = budget => {
    if (bfsOrder.length < 4) return 0;
    const k = squeeze(budget);
    result.shrinks += k;
    return k;
  };
  if (S.squeeze) result.squeeze(S.squeezeMs);
  return result;
}

// A tree whose routing needed conflicting traces is laid out again: with the user's settings plus a radial
// (outward-growing, less compact) variant, from alternative roots (if the user did not fix the root: the
// highest-degree vertex, the first vertex, neighbours of the centre), then with further setting variants.
// The result with the fewest conflicts (then the smallest board at the chosen aspect ratio) is kept; retries stop
// after a time budget.
function ebLayoutTreeBest(comp, root, S, rootFixed) {
  const other = S.order === "bfs" ? "dfs" : "bfs";
  const radial = Object.assign({}, S, { compact: S.compact * 0.5, outward: 0.6 });
  const roomy = Object.assign({}, S, { compact: S.compact * 0.5, roomPerVertex: 3, roomMaxRadius: 4 });
  const later = [
    Object.assign({}, S, { bus: 0 }),
    Object.assign({}, S, { compact: S.compact * 0.5 }),
    Object.assign({}, S, { compact: 0.25 }),
    Object.assign({}, S, { maxSeg: Math.min(12, S.maxSeg + 3), compact: S.compact * 0.5 }),
    Object.assign({}, S, { order: other })
  ];
  const roots = [root];
  if (!rootFixed && comp.length > 2) {
    const byDegree = comp.slice().sort((a, b) => (ebGraph[b].length - ebGraph[a].length) || ebCompareLabels(a, b));
    [byDegree[0], comp[0]].concat(ebGraph[root]).forEach(r => { if (!roots.includes(r)) roots.push(r); });
  }
  const attempts = [];
  roots.forEach(r => { attempts.push([r, S], [r, radial]); });
  roots.forEach(r => { attempts.push([r, roomy]); });
  later.forEach(v => roots.forEach(r => attempts.push([r, v])));

  // Attempts run without the squeeze pass. Until one is conflict-free, the time budget is BUDGET_MS; after that
  // further attempts are tried only while they should fit in CHOOSE_MS, to find a smaller conflict-free board.
  // An extra attempt for a smaller board is started only if it should finish within CHOOSE_MS (judged by the
  // previous attempt).
  // The squeeze pass then runs on the chosen attempt itself.
  let best = null, okSince = null, lastDur = 0;
  const t0 = performance.now();
  const BUDGET_MS = 4000, CHOOSE_MS = S.chooseMs;
  const plain = v => Object.assign({}, v, { squeeze: false });
  for (const [r, v] of attempts) {
    const now = performance.now();
    if (best && now - t0 > BUDGET_MS) break;                      // as before: retries while routes conflict
    if (okSince !== null && now - okSince + lastDur > CHOOSE_MS) break;
    const t = ebLayoutTree(comp, r, plain(v));
    lastDur = performance.now() - now;
    // board size at the wanted aspect ratio: area of the smallest w/h = aspect box around the tree
    const bw = t.bb.maxX - t.bb.minX + 1, bh = t.bb.maxY - t.bb.minY + 1;
    const side = Math.max(bw, bh * S.aspect);
    const area = side * side / S.aspect;
    if (!best || t.forced.length < best.t.forced.length ||
        (t.forced.length === best.t.forced.length && area < best.area)) {
      best = { t, area, r, v };
    }
    if (best.t.forced.length === 0 && okSince === null) okSince = performance.now();
  }
  if (S.squeeze) best.t.squeeze(S.squeezeMs);
  return best.t;
}

// --- 4. Forest packing ---
// The forest is expected to consist of LARGE trees (>= 9 vertices) and SMALL trees (<= 3 vertices); medium trees
// (4..8) are rare. Large and medium trees are routed (section 3). Small trees are never routed: their drawings are
// built directly from STRAIGHT traces (a tree of two vertices is always one straight trace, never a bend), and every
// small tree gets a list of shape variants. Packing then works on one flat board grid:
//   1. large trees, biggest first, each in the best of its 8 rotations / reflections, keeping the board smallest for
//      the chosen aspect ratio;
//   2. medium trees, then small trees (3, 2, 1 vertices), nestled into the gaps: among the positions that keep the
//      board smallest, the one with the most occupied points around its pads (closest to the big trees) wins.
// The rules between trees are the same as inside a tree: no shared grid point, no crossing diagonals, pads at least
// the clearance apart.
const EB_LARGE_MIN = 9, EB_SMALL_MAX = 3;

// Rotations by 90 degrees and reflections keep orthogonal steps orthogonal and diagonal steps diagonal, so every
// transformed drawing is still valid and still obeys the gender rule.
const EB_D8 = [
  (x, y) => [x, y], (x, y) => [-y, x], (x, y) => [-x, -y], (x, y) => [y, -x],
  (x, y) => [-x, y], (x, y) => [y, x], (x, y) => [x, -y], (x, y) => [-y, -x]
];

// A drawing of one tree in its own coordinates with its bounding box and footprint
function ebMakeVariant(pos, paths, root, rank) {
  const pads = [], pts = [], diags = [];
  const seen = new Set();
  const bb = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  const addPt = (x, y) => {
    const k = ebKey(x, y);
    if (seen.has(k)) return;
    seen.add(k);
    pts.push(x, y);
    if (x < bb.minX) bb.minX = x;
    if (x > bb.maxX) bb.maxX = x;
    if (y < bb.minY) bb.minY = y;
    if (y > bb.maxY) bb.maxY = y;
  };
  Object.keys(pos).forEach(n => { pads.push(pos[n].x, pos[n].y); addPt(pos[n].x, pos[n].y); });
  Object.keys(paths).forEach(k => {
    const p = paths[k];
    for (let i = 0; i < p.xs.length; i++) {
      addPt(p.xs[i], p.ys[i]);
      if (i > 0 && p.xs[i] !== p.xs[i - 1] && p.ys[i] !== p.ys[i - 1]) {
        const dx = p.xs[i] - p.xs[i - 1], dy = p.ys[i] - p.ys[i - 1];
        diags.push(Math.min(p.xs[i], p.xs[i - 1]), Math.min(p.ys[i], p.ys[i - 1]), dx * dy > 0 ? 0 : 1);
      }
    }
  });
  return { pos, paths, root, rank, bb, fp: { pads, pts, diags } };
}

// Geometry key of a variant (labels ignored), used to drop duplicate variants
function ebGeomKey(v) {
  const p = [], t = [];
  for (let i = 0; i < v.fp.pads.length; i += 2) p.push((v.fp.pads[i] - v.bb.minX) + "," + (v.fp.pads[i + 1] - v.bb.minY));
  for (let i = 0; i < v.fp.pts.length; i += 2) t.push((v.fp.pts[i] - v.bb.minX) + "," + (v.fp.pts[i + 1] - v.bb.minY));
  return p.sort().join(";") + "|" + t.sort().join(";");
}

function ebTransformed(v, k) {
  const f = EB_D8[k];
  const pos = {}, paths = {};
  Object.keys(v.pos).forEach(n => { const [x, y] = f(v.pos[n].x, v.pos[n].y); pos[n] = { x, y }; });
  Object.keys(v.paths).forEach(e => {
    const p = v.paths[e], xs = [], ys = [];
    for (let i = 0; i < p.xs.length; i++) { const [x, y] = f(p.xs[i], p.ys[i]); xs.push(x); ys.push(y); }
    paths[e] = { u: p.u, v: p.v, bends: p.bends, xs, ys };
  });
  return ebMakeVariant(pos, paths, v.root, v.rank);
}

// The 8 rotations / reflections of a routed tree, duplicates removed
function ebDihedralVariants(v) {
  const out = [], keys = new Set();
  for (let k = 0; k < 8; k++) {
    const t = k === 0 ? v : ebTransformed(v, k);
    const key = ebGeomKey(t);
    if (!keys.has(key)) { keys.add(key); out.push(t); }
  }
  return out;
}

// Checks a small drawing (pad clearance, exclusive trace points, no crossing diagonals)
function ebSmallValid(pos, paths, C) {
  const names = Object.keys(pos);
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = pos[names[i]], b = pos[names[j]];
      if (Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) < C) return false;
    }
  }
  const padSet = new Set(names.map(n => ebKey(pos[n].x, pos[n].y)));
  const used = new Set(), dg = new Set();
  for (const e of Object.keys(paths)) {
    const p = paths[e];
    for (let i = 1; i < p.xs.length; i++) {
      if (i < p.xs.length - 1) {
        const k = ebKey(p.xs[i], p.ys[i]);
        if (padSet.has(k) || used.has(k)) return false;
        used.add(k);
      }
      const dx = p.xs[i] - p.xs[i - 1], dy = p.ys[i] - p.ys[i - 1];
      if (dx !== 0 && dy !== 0) {
        const sq = ebKey(Math.min(p.xs[i], p.xs[i - 1]), Math.min(p.ys[i], p.ys[i - 1])) * 2;
        const ty = dx * dy > 0 ? 0 : 1;
        if (dg.has(sq + 1 - ty)) return false;
        dg.add(sq + ty);
      }
    }
  }
  return true;
}

// All drawings of a tree with 1..3 vertices that use only straight traces. Directions follow the gender rule
// (orthogonal into a female child, diagonal into a male child); lengths are the clearance C (and C + 1 for two vertices); any vertex
// may be the root (or only the Root Node, if it lies in this tree). Rank = extra trace length (shorter wins ties).
function ebSmallVariants(comp, C, wantedRoot) {
  if (comp.length === 1) return [ebMakeVariant({ [comp[0]]: { x: 0, y: 0 } }, {}, comp[0], 0)];
  const roots = (wantedRoot && comp.includes(wantedRoot)) ? [wantedRoot] : comp.slice();
  const dirsInto = v => (ebGender[v] === "M" ? [1, 3, 5, 7] : [0, 2, 4, 6]);
  const lens = comp.length === 2 ? [C, C + 1] : [C];      // 3 vertices: shortest traces only (4x fewer variants)
  const ray = (P, k, len) => {
    const xs = [P.x], ys = [P.y];
    for (let i = 1; i <= len; i++) { xs.push(P.x + EB_DX[k] * i); ys.push(P.y + EB_DY[k] * i); }
    return { xs, ys };
  };
  const ek = (a, b) => [a, b].sort().join("-");
  const out = [];
  const add = (pos, paths, root, rank) => { if (ebSmallValid(pos, paths, C)) out.push(ebMakeVariant(pos, paths, root, rank)); };

  if (comp.length === 2) {
    for (const r of roots) {
      const s = comp[0] === r ? comp[1] : comp[0];
      for (const k of dirsInto(s)) {
        for (const len of lens) {
          const t = ray({ x: 0, y: 0 }, k, len);
          add({ [r]: { x: 0, y: 0 }, [s]: { x: t.xs[len], y: t.ys[len] } },
            { [ek(r, s)]: { u: r, v: s, bends: 0, xs: t.xs, ys: t.ys } }, r, len - C);
        }
      }
    }
  } else {
    const mid = comp.find(v => ebGraph[v].length === 2);
    const ends = comp.filter(v => v !== mid);
    for (const r of roots) {
      for (const k1 of (r === mid ? dirsInto(ends[0]) : dirsInto(mid))) {
        for (const k2 of (r === mid ? dirsInto(ends[1]) : dirsInto(r === ends[0] ? ends[1] : ends[0]))) {
          for (const l1 of lens) {
            for (const l2 of lens) {
              const O = { x: 0, y: 0 };
              const pos = { [r]: O }, paths = {};
              const a = ray(O, k1, l1);
              if (r === mid) {
                const b = ray(O, k2, l2);
                pos[ends[0]] = { x: a.xs[l1], y: a.ys[l1] };
                pos[ends[1]] = { x: b.xs[l2], y: b.ys[l2] };
                paths[ek(mid, ends[0])] = { u: mid, v: ends[0], bends: 0, xs: a.xs, ys: a.ys };
                paths[ek(mid, ends[1])] = { u: mid, v: ends[1], bends: 0, xs: b.xs, ys: b.ys };
              } else {
                const z = r === ends[0] ? ends[1] : ends[0];
                const Y = { x: a.xs[l1], y: a.ys[l1] };
                const b = ray(Y, k2, l2);
                pos[mid] = Y;
                pos[z] = { x: b.xs[l2], y: b.ys[l2] };
                paths[ek(r, mid)] = { u: r, v: mid, bends: 0, xs: a.xs, ys: a.ys };
                paths[ek(mid, z)] = { u: mid, v: z, bends: 0, xs: b.xs, ys: b.ys };
              }
              add(pos, paths, r, (l1 - C) + (l2 - C));
            }
          }
        }
      }
    }
  }
  out.sort((a, b) => a.rank - b.rank);
  const keys = new Set();
  return out.filter(v => { const k = ebGeomKey(v); if (keys.has(k)) return false; keys.add(k); return true; });
}

// The board as flat typed arrays (grows on demand): occupied points, pad zones, diagonal slots and a "near" count
// (occupied points within Chebyshev distance 2), so every test during packing is a single array lookup.
function EbBoard(C) {
  this.C = C;
  this.x0 = -48; this.y0 = -48; this.w = 96; this.h = 96;
  this.occ = new Uint8Array(this.w * this.h);
  this.pz = new Uint8Array(this.w * this.h);
  this.dg = new Uint8Array(this.w * this.h);
  this.near = new Uint16Array(this.w * this.h);
  this.bb = null;
}
EbBoard.prototype.grow = function (minX, minY, maxX, maxY) {
  if (minX >= this.x0 && minY >= this.y0 && maxX < this.x0 + this.w && maxY < this.y0 + this.h) return;
  const nx0 = Math.min(this.x0, minX - 32), ny0 = Math.min(this.y0, minY - 32);
  const nx1 = Math.max(this.x0 + this.w, maxX + 33), ny1 = Math.max(this.y0 + this.h, maxY + 33);
  const nw = nx1 - nx0, nh = ny1 - ny0;
  const copy = (src, T) => {
    const dst = new T(nw * nh);
    for (let y = 0; y < this.h; y++) {
      dst.set(src.subarray(y * this.w, (y + 1) * this.w), (y + this.y0 - ny0) * nw + (this.x0 - nx0));
    }
    return dst;
  };
  this.occ = copy(this.occ, Uint8Array); this.pz = copy(this.pz, Uint8Array);
  this.dg = copy(this.dg, Uint8Array); this.near = copy(this.near, Uint16Array);
  this.x0 = nx0; this.y0 = ny0; this.w = nw; this.h = nh;
};
// cells outside the allocated area are empty
EbBoard.prototype.idx = function (x, y) {
  const cx = x - this.x0, cy = y - this.y0;
  return (cx < 0 || cy < 0 || cx >= this.w || cy >= this.h) ? -1 : cy * this.w + cx;
};
EbBoard.prototype.legal = function (fp, ox, oy) {
  const P = fp.pads, T = fp.pts, D = fp.diags;
  for (let i = 0; i < P.length; i += 2) { const j = this.idx(P[i] + ox, P[i + 1] + oy); if (j >= 0 && this.pz[j]) return false; }
  for (let i = 0; i < T.length; i += 2) { const j = this.idx(T[i] + ox, T[i + 1] + oy); if (j >= 0 && this.occ[j]) return false; }
  for (let i = 0; i < D.length; i += 3) {
    const j = this.idx(D[i] + ox, D[i + 1] + oy);
    if (j >= 0 && (this.dg[j] & (D[i + 2] ? 1 : 2))) return false;
  }
  return true;
};
EbBoard.prototype.contact = function (fp, ox, oy) {
  let c = 0;
  const T = fp.pts;
  for (let i = 0; i < T.length; i += 2) { const j = this.idx(T[i] + ox, T[i + 1] + oy); if (j >= 0) c += Math.min(this.near[j], 4); }
  return c;
};
EbBoard.prototype.place = function (v, ox, oy) {
  const C = this.C, fp = v.fp;
  this.grow(v.bb.minX + ox - C - 2, v.bb.minY + oy - C - 2, v.bb.maxX + ox + C + 2, v.bb.maxY + oy + C + 2);
  const P = fp.pads, T = fp.pts, D = fp.diags;
  for (let i = 0; i < P.length; i += 2) {
    for (let dx = -(C - 1); dx <= C - 1; dx++) {
      for (let dy = -(C - 1); dy <= C - 1; dy++) this.pz[this.idx(P[i] + ox + dx, P[i + 1] + oy + dy)] = 1;
    }
  }
  for (let i = 0; i < T.length; i += 2) {
    const x = T[i] + ox, y = T[i + 1] + oy;
    this.occ[this.idx(x, y)] = 1;
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) this.near[this.idx(x + dx, y + dy)]++;
  }
  for (let i = 0; i < D.length; i += 3) this.dg[this.idx(D[i] + ox, D[i + 1] + oy)] |= (D[i + 2] ? 2 : 1);
  const b = { minX: v.bb.minX + ox, maxX: v.bb.maxX + ox, minY: v.bb.minY + oy, maxY: v.bb.maxY + oy };
  if (!this.bb) this.bb = b;
  else {
    this.bb.minX = Math.min(this.bb.minX, b.minX); this.bb.maxX = Math.max(this.bb.maxX, b.maxX);
    this.bb.minY = Math.min(this.bb.minY, b.minY); this.bb.maxY = Math.max(this.bb.maxY, b.maxY);
  }
};

// Best position over all variants. Score, smaller first: board size max(W, H * aspect), board area, then
// (nestle only) the variant rank (shortest traces) and the most contact with what is already drawn; ties keep the
// scan order.
// A candidate is tested for legality only if it could beat the best one found so far.
function ebBestPlacement(board, variants, S, nestle) {
  const C = S.clearance, B = board.bb, eps = 1e-9;
  if (nestle) {
    // A variant can only go where its first pad lands on a free pad cell, so the free cells are listed once and
    // every variant is tried only there: O(free cells x variants) instead of O(board area x variants).
    // Pass 1: positions completely inside the board (the board does not grow); the shortest traces (lowest rank)
    // win, then the most contact with what is already drawn.
    const W0 = B.maxX - B.minX, H0 = B.maxY - B.minY;
    const inside = [];
    for (let y = B.minY; y <= B.maxY; y++) {
      for (let x = B.minX; x <= B.maxX; x++) {
        const j = board.idx(x, y);
        if (!board.pz[j] && !board.occ[j]) inside.push(x, y);
      }
    }
    let best = null;
    for (const v of variants) {
      const p0x = v.fp.pads[0], p0y = v.fp.pads[1];
      for (let i = 0; i < inside.length; i += 2) {
        const ox = inside[i] - p0x, oy = inside[i + 1] - p0y;
        if (v.bb.minX + ox < B.minX || v.bb.maxX + ox > B.maxX || v.bb.minY + oy < B.minY || v.bb.maxY + oy > B.maxY) continue;
        if (!board.legal(v.fp, ox, oy)) continue;
        const contact = board.contact(v.fp, ox, oy);
        if (best && (v.rank > best.v.rank || (v.rank === best.v.rank && contact <= best.contact))) continue;
        best = { f: Math.max(W0, H0 * S.aspect), area: (W0 + 1) * (H0 + 1), contact, v, ox, oy };
      }
    }
    if (best) return best;

    // Pass 2: the board has to grow. The grown boxes (one side pushed out by k = 1, 2, ... steps) are tried in order
    // of the board size they give; in each box only positions that reach into the new strip are tested (the rest
    // failed in pass 1). The first box with a legal position decides; in it the shortest traces, then the most contact win.
    let ext = 1;
    variants.forEach(v => { ext = Math.max(ext, v.bb.maxX - v.bb.minX, v.bb.maxY - v.bb.minY); });
    const boxes = [];
    for (let k = 1; k <= ext + C + 1; k++) {
      boxes.push({ minX: B.minX, maxX: B.maxX + k, minY: B.minY, maxY: B.maxY });
      boxes.push({ minX: B.minX - k, maxX: B.maxX, minY: B.minY, maxY: B.maxY });
      boxes.push({ minX: B.minX, maxX: B.maxX, minY: B.minY, maxY: B.maxY + k });
      boxes.push({ minX: B.minX, maxX: B.maxX, minY: B.minY - k, maxY: B.maxY });
    }
    boxes.forEach(b => {
      const W = b.maxX - b.minX, H = b.maxY - b.minY;
      b.f = Math.max(W, H * S.aspect); b.area = (W + 1) * (H + 1);
    });
    boxes.sort((a, b) => (Math.abs(a.f - b.f) > eps ? a.f - b.f : a.area - b.area));
    for (const b of boxes) {
      if (best && (b.f > best.f + eps || b.area > best.area)) break;
      // free cells of the box near the new strip (within the largest variant extent of it)
      const sx0 = Math.max(b.minX, (b.minX < B.minX ? b.minX : (b.maxX > B.maxX ? B.maxX - ext : b.minX)));
      const sx1 = Math.min(b.maxX, (b.maxX > B.maxX ? b.maxX : (b.minX < B.minX ? B.minX + ext : b.maxX)));
      const sy0 = Math.max(b.minY, (b.minY < B.minY ? b.minY : (b.maxY > B.maxY ? B.maxY - ext : b.minY)));
      const sy1 = Math.min(b.maxY, (b.maxY > B.maxY ? b.maxY : (b.minY < B.minY ? B.minY + ext : b.maxY)));
      for (const v of variants) {
        for (let pi = 0; pi < v.fp.pads.length; pi += 2) {
          if (pi > 0) break;                                   // anchor on the first pad
          const p0x = v.fp.pads[pi], p0y = v.fp.pads[pi + 1];
          for (let y = sy0; y <= sy1; y++) {
            for (let x = sx0; x <= sx1; x++) {
              const j = board.idx(x, y);
              if (j >= 0 && (board.pz[j] || board.occ[j])) continue;
              const ox = x - p0x, oy = y - p0y;
              if (v.bb.minX + ox < b.minX || v.bb.maxX + ox > b.maxX || v.bb.minY + oy < b.minY || v.bb.maxY + oy > b.maxY) continue;
              if (v.bb.minX + ox >= B.minX && v.bb.maxX + ox <= B.maxX && v.bb.minY + oy >= B.minY && v.bb.maxY + oy <= B.maxY) continue;
              if (!board.legal(v.fp, ox, oy)) continue;
              const contact = board.contact(v.fp, ox, oy);
              if (best && b.f > best.f - eps && b.area === best.area &&
                  (v.rank > best.v.rank || (v.rank === best.v.rank && contact <= best.contact))) continue;
              best = { f: b.f, area: b.area, contact, v, ox, oy };
            }
          }
        }
      }
    }
    return best;
  }
  let best = null;
  for (const v of variants) {
    const oxMin = B.minX - v.bb.maxX - C, oxMax = B.maxX - v.bb.minX + C;
    const oyMin = B.minY - v.bb.maxY - C, oyMax = B.maxY - v.bb.minY + C;
    for (let oy = oyMin; oy <= oyMax; oy++) {
      const H = Math.max(B.maxY, v.bb.maxY + oy) - Math.min(B.minY, v.bb.minY + oy);
      for (let ox = oxMin; ox <= oxMax; ox++) {
        const W = Math.max(B.maxX, v.bb.maxX + ox) - Math.min(B.minX, v.bb.minX + ox);
        const f = Math.max(W, H * S.aspect), area = (W + 1) * (H + 1);
        if (best) {
          if (f > best.f + eps) continue;
          if (f > best.f - eps) {
            if (area > best.area) continue;
            if (area === best.area && !nestle && v.rank >= best.v.rank) continue;
          }
        }
        if (!board.legal(v.fp, ox, oy)) continue;
        const contact = nestle ? board.contact(v.fp, ox, oy) : 0;
        if (best && f > best.f - eps && area === best.area) {
          if (contact < best.contact || (contact === best.contact && v.rank >= best.v.rank)) continue;
        }
        best = { f, area, contact, v, ox, oy };
      }
    }
  }
  return best;
}

// --- Guaranteed layout for a tree whose routing left conflicts ---
// Every tree of maximum degree 8 has a drawing without conflicts. When the router fails on a tree (a forced route,
// or any problem found by the check of that tree alone), the tree is drawn instead by this lane layout, which is
// valid by construction:
//   * vertices of depth d sit on column 5d, each in its own band of three rows (the drawing is reflected in the
//     diagonal at the end, so the generations go down); the subtree of a vertex occupies a
//     block of rows: the blocks of its upper children, its band, the blocks of its lower children;
//   * a vertex uses the free neighbours of its pad clockwise, starting after the one taken by the trace from its
//     parent; upper children get the exits W, NW, N, NE, E (outermost first), lower children E, SE, S, SW, W
//     (innermost first), so the lanes are nested and never cross;
//   * every trace leaves through its exit, runs vertically in its own lane (columns x-2 .. x+2 of the parent) up or
//     down to the child's band, then horizontally to the child; a female child is entered horizontally, a male child
//     by a final diagonal from the row above (upper children) or below (lower children).
// Pads of one depth are at least three rows apart and depths five columns apart, lanes of a parent and the side
// lanes of its children never meet, and diagonal steps only occur in the four unit squares around a pad, one per
// square. Returns null if a vertex has more than eight neighbours (then no drawing without conflicts exists).
const EB_SAFE_VEC = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];   // N NE E SE S SW W NW
const EB_SAFE_UP = [true, true, true, false, false, false, true, true];
const EB_SAFE_LOW = [false, false, true, true, true, true, true, false];
function ebSafeLayout(comp, root) {
  for (const v of comp) if (ebGraph[v].length > 8) return null;
  const K = 5, N_ = 0, SW = 5, W = 6, NW = 7;
  const male = v => ebGender[v] === "M";
  const children = {}, order = [root], seen = new Set([root]);
  for (let i = 0; i < order.length; i++) {
    const u = order[i];
    children[u] = [];
    ebGraph[u].forEach(w => { if (!seen.has(w)) { seen.add(w); children[u].push(w); order.push(w); } });
  }
  const res = { [root]: -1 }, upper = {}, lower = {};
  order.forEach(v => {
    const r = res[v];
    const seq = r < 0 ? [6, 7, 0, 1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 7].map(i => (r + i) % 8);
    const k = children[v].length;
    let P = 0, Q = 0;
    while (P < seq.length && EB_SAFE_UP[seq[P]]) P++;
    while (Q < seq.length && EB_SAFE_LOW[seq[seq.length - 1 - Q]]) Q++;
    let u = Math.min(P, Math.ceil(k / 2));
    if (k - u > Q) u = k - Q;
    upper[v] = []; lower[v] = [];
    children[v].forEach((c, i) => {
      if (i < u) { upper[v].push([c, seq[i]]); res[c] = male(c) ? NW : W; }
      else { lower[v].push([c, seq[seq.length - (k - i)]]); res[c] = male(c) ? SW : W; }
    });
  });
  const H = {};
  for (let i = order.length - 1; i >= 0; i--) {
    const v = order[i];
    H[v] = 3 + children[v].reduce((s, c) => s + H[c], 0);
  }
  const pos = {}, top = { [root]: 0 }, depth = { [root]: 0 };
  order.forEach(v => {
    let r = top[v];
    upper[v].forEach(([c]) => { top[c] = r; r += H[c]; });
    pos[v] = { x: K * depth[v], y: r + 1 };
    r += 3;
    lower[v].forEach(([c]) => { top[c] = r; r += H[c]; });
    children[v].forEach(c => { depth[c] = depth[v] + 1; });
  });
  const paths = {};
  const bb = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
  order.forEach(v => {
    const X = pos[v].x, Y = pos[v].y;
    upper[v].concat(lower[v]).forEach(([c, e]) => {
      const xs = [X], ys = [Y];
      if (e === 2 || e === W) {                         // E or W: two orthogonal steps to the lane
        const s = e === 2 ? 1 : -1;
        xs.push(X + s, X + 2 * s); ys.push(Y, Y);
      } else { xs.push(X + EB_SAFE_VEC[e][0]); ys.push(Y + EB_SAFE_VEC[e][1]); }
      const Xc = pos[c].x, Yc = pos[c].y;
      const run = !male(c) ? Yc : (res[c] === NW ? Yc - 1 : Yc + 1);
      let x = xs[xs.length - 1], y = ys[ys.length - 1];
      const dy = run > y ? 1 : -1;
      while (y !== run) { y += dy; xs.push(x); ys.push(y); }
      while (x < Xc - 1) { x++; xs.push(x); ys.push(y); }
      xs.push(Xc); ys.push(Yc);
      let bends = 0;
      for (let i = 2; i < xs.length; i++) {
        if (xs[i] - xs[i - 1] !== xs[i - 1] - xs[i - 2] || ys[i] - ys[i - 1] !== ys[i - 1] - ys[i - 2]) bends++;
      }
      for (let i = 0; i < xs.length; i++) {
        if (xs[i] < bb.minX) bb.minX = xs[i];
        if (xs[i] > bb.maxX) bb.maxX = xs[i];
        if (ys[i] < bb.minY) bb.minY = ys[i];
        if (ys[i] > bb.maxY) bb.maxY = ys[i];
      }
      paths[[v, c].sort().join("-")] = { u: v, v: c, xs, ys, bends };
    });
  });
  if (!isFinite(bb.minX)) { bb.minX = bb.maxX = pos[root].x; bb.minY = bb.maxY = pos[root].y; }
  // The layout is tall (three rows per vertex, five columns per generation). Reflected in the diagonal (a symmetry
  // of the grid, so the drawing stays valid and keeps the gender rule) it becomes wide, with the generations going
  // down like a family tree, which suits the board aspect better.
  Object.keys(pos).forEach(v => { pos[v] = { x: pos[v].y, y: pos[v].x }; });
  Object.keys(paths).forEach(k => { const p = paths[k]; const t = p.xs; p.xs = p.ys; p.ys = t; });
  const tb = { minX: bb.minY, maxX: bb.maxY, minY: bb.minX, maxY: bb.maxX };
  return { pos, paths, bb: tb, forced: [], root, safe: true, shrinks: 0, squeeze: () => 0 };
}

// Number of problems in the drawing of one tree on its own: forced routes plus everything the check reports
function ebTreeProblems(t, C) {
  const chk = ebVerify({ pos: t.pos, paths: t.paths, clearance: C });
  return t.forced.length + chk.vertexIssues.length + chk.traceIssues.length + chk.genderIssues.length;
}

function ebLayoutForest(S) {
  const t0 = performance.now();
  const comps = ebComponents();
  const rootInp = document.getElementById("rootNode");
  const wantedRoot = rootInp && rootInp.value ? rootInp.value.trim().toUpperCase() : "";
  const C = S.clearance;

  // routed trees (>= 4 vertices) share the time budgets in proportion to their size; small trees cost nothing
  const routedTotal = comps.reduce((s, c) => s + (c.length > EB_SMALL_MAX ? c.length : 0), 0);
  const items = comps.map(comp => {
    if (comp.length <= EB_SMALL_MAX) {
      return { size: comp.length, kind: "small", variants: ebSmallVariants(comp, C, wantedRoot), forced: [] };
    }
    const fixed = !!(wantedRoot && comp.includes(wantedRoot));
    const root = fixed ? wantedRoot : ebTreeCentre(comp);
    const share = comp.length / routedTotal;
    const St = Object.assign({}, S, { squeezeMs: S.squeezeMs * share, chooseMs: S.chooseMs * share });
    let t = ebLayoutTreeBest(comp, root, St, fixed);
    let safe = false;
    if (ebTreeProblems(t, C) > 0) {                 // the router left conflicts: use the guaranteed layout
      const s = ebSafeLayout(comp, t.root);
      if (s && ebTreeProblems(s, C) === 0) { t = s; safe = true; }
    }
    const v = ebMakeVariant(t.pos, t.paths, t.root, 0);
    return { size: comp.length, kind: comp.length >= EB_LARGE_MIN ? "large" : "medium", variants: ebDihedralVariants(v), forced: t.forced, safe };
  });

  // large first (biggest footprint first), then medium, then small (3, 2, 1 vertices)
  const kindOrder = { large: 0, medium: 1, small: 2 };
  const fpSize = it => it.variants[0].fp.pts.length;
  const order = items.map((it, i) => i).sort((a, b) =>
    (kindOrder[items[a].kind] - kindOrder[items[b].kind]) || (fpSize(items[b]) - fpSize(items[a])) ||
    (items[b].size - items[a].size) || (a - b));

  const board = new EbBoard(C);
  const chosen = {};
  order.forEach(i => {
    const it = items[i];
    if (!board.bb) {
      const v = it.variants[0];
      board.place(v, 0, 0);
      chosen[i] = { v, ox: 0, oy: 0 };
      return;
    }
    let best = ebBestPlacement(board, it.variants, S, it.kind !== "large");
    if (!best) {   // cannot happen (the ring outside the board is free), kept as a safe fallback
      const v = it.variants[0];
      best = { v, ox: board.bb.maxX - v.bb.minX + C + 1, oy: board.bb.minY - v.bb.minY };
    }
    board.place(best.v, best.ox, best.oy);
    chosen[i] = best;
  });

  const margin = 1, B = board.bb;
  const pos = {}, paths = {}, forced = [], roots = [], safe = [];
  items.forEach((it, i) => {
    const { v } = chosen[i];
    const ox = chosen[i].ox - B.minX + margin, oy = chosen[i].oy - B.minY + margin;
    Object.keys(v.pos).forEach(n => { pos[n] = { x: v.pos[n].x + ox, y: v.pos[n].y + oy }; });
    Object.keys(v.paths).forEach(k => {
      const p = v.paths[k];
      paths[k] = { u: p.u, v: p.v, bends: p.bends, xs: p.xs.map(x => x + ox), ys: p.ys.map(y => y + oy) };
    });
    forced.push(...it.forced);
    roots.push(v.root);
    if (it.safe) safe.push(`tree of ${v.root} (${it.size} vertices)`);
  });

  return {
    pos, paths, forced, roots, safe,
    trees: items.length,
    gridW: (B.maxX - B.minX) + 2 * margin,
    gridH: (B.maxY - B.minY) + 2 * margin,
    pitch: S.pitch,
    clearance: S.clearance,
    showGrid: S.showGrid,
    theme: S.theme,
    ms: performance.now() - t0
  };
}

// --- 5. Independent verification of the drawing ---
function ebVerify(L) {
  const vertexIssues = [], traceIssues = [], genderIssues = [], marks = [];
  const padAt = new Map();
  Object.keys(L.pos).forEach(n => {
    const k = ebKey(L.pos[n].x, L.pos[n].y);
    if (padAt.has(k)) {
      vertexIssues.push(`Pads ${padAt.get(k)} and ${n} are on the same point (${L.pos[n].x}, ${L.pos[n].y}).`);
      marks.push(L.pos[n]);
    } else padAt.set(k, n);
  });
  const names = Object.keys(L.pos);
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const a = L.pos[names[i]], b = L.pos[names[j]];
      const d = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
      if (d > 0 && d < L.clearance) {
        vertexIssues.push(`Pads ${names[i]} and ${names[j]} are closer than the pad clearance (${d} < ${L.clearance} grid steps).`);
        marks.push(a, b);
      }
    }
  }

  const tracePt = new Map(), diagUse = new Map();
  const reported = new Set();
  Object.keys(L.paths).forEach(ek => {
    const p = L.paths[ek];
    const n = p.xs.length - 1;
    const sx = p.xs[0], sy = p.ys[0], tx = p.xs[n], ty = p.ys[n];
    if (!ebSimplePath(p.xs, p.ys)) {
      traceIssues.push(`Trace ${ek} runs over itself.`);
      marks.push({ x: sx, y: sy });
    }
    if (sx !== L.pos[p.u].x || sy !== L.pos[p.u].y || tx !== L.pos[p.v].x || ty !== L.pos[p.v].y) {
      traceIssues.push(`Trace ${ek} does not connect the pads of ${p.u} and ${p.v}.`);
    }
    for (let i = 1; i <= n; i++) {
      const dx = p.xs[i] - p.xs[i - 1], dy = p.ys[i] - p.ys[i - 1];
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || (dx === 0 && dy === 0)) {
        traceIssues.push(`Trace ${ek} has a step that is not a unit octilinear step.`);
        continue;
      }
      if (i < n) {
        const k = ebKey(p.xs[i], p.ys[i]);
        if (padAt.has(k)) {
          traceIssues.push(`Trace ${ek} passes through pad ${padAt.get(k)}.`);
          marks.push({ x: p.xs[i], y: p.ys[i] });
        }
        if (tracePt.has(k) && tracePt.get(k) !== ek) {
          const pair = [tracePt.get(k), ek].sort().join(" & ");
          if (!reported.has(pair)) {
            reported.add(pair);
            traceIssues.push(`Traces ${pair} overlap at (${p.xs[i]}, ${p.ys[i]}).`);
            marks.push({ x: p.xs[i], y: p.ys[i] });
          }
        } else tracePt.set(k, ek);
      }
      if (dx !== 0 && dy !== 0) {
        const qx = Math.min(p.xs[i], p.xs[i - 1]), qy = Math.min(p.ys[i], p.ys[i - 1]);
        const type = dx * dy > 0 ? 0 : 1;
        const base = ebKey(qx, qy) * 2;
        const other = diagUse.get(base + 1 - type);
        if (other && other !== ek) {
          const pair = [other, ek].sort().join(" & ");
          if (!reported.has("x" + pair)) {
            reported.add("x" + pair);
            traceIssues.push(`Traces ${pair} cross at (${qx + 0.5}, ${qy + 0.5}).`);
            marks.push({ x: qx + 0.5, y: qy + 0.5 });
          }
        }
        diagUse.set(base + type, ek);
      }
    }
    // gender rule on arrival at the child
    const ax = p.xs[n] - p.xs[n - 1], ay = p.ys[n] - p.ys[n - 1];
    const diagonal = ax !== 0 && ay !== 0;
    if (diagonal !== (ebGender[p.v] === "M")) {
      genderIssues.push(`${p.v} (${ebGender[p.v] === "M" ? "male" : "female"}) is reached by a ${diagonal ? "diagonal" : "horizontal/vertical"} segment.`);
    }
  });
  return { vertexIssues, traceIssues, genderIssues, marks };
}

// --- Drawing (SVG) ---
function ebPathD(p, pitch) {
  // keep only the corner points of the trace
  const pts = [];
  const n = p.xs.length - 1;
  for (let i = 0; i <= n; i++) {
    if (i > 0 && i < n) {
      const d1x = p.xs[i] - p.xs[i - 1], d1y = p.ys[i] - p.ys[i - 1];
      const d2x = p.xs[i + 1] - p.xs[i], d2y = p.ys[i + 1] - p.ys[i];
      if (d1x === d2x && d1y === d2y) continue;
    }
    pts.push(`${p.xs[i] * pitch} ${p.ys[i] * pitch}`);
  }
  return "M " + pts.join(" L ");
}

function ebBoardSize(L) {
  return { w: L.gridW * L.pitch, h: L.gridH * L.pitch };
}

function ebRender() {
  const svg = document.getElementById("board");
  if (!svg) return;
  const L = window.ebView.layout;
  const rot = window.ebView.rotated;
  const s = window.ebView.scale;

  if (!L || Object.keys(L.pos).length === 0) {
    svg.setAttribute("width", 600);
    svg.setAttribute("height", 160);
    svg.setAttribute("viewBox", "0 0 600 160");
    const th0 = EB_THEMES[ebSettings().theme];
    svg.innerHTML = `<rect x="0.5" y="0.5" width="599" height="159" rx="12" fill="${th0.board}" fill-opacity="0.92" stroke="${th0.trace}" stroke-opacity="0.6" stroke-dasharray="6 6"/>` +
      `<text x="300" y="76" text-anchor="middle" font-family="Segoe UI, system-ui, sans-serif" font-size="15" font-weight="600" fill="${th0.text}">No board yet</text>` +
      `<text x="300" y="100" text-anchor="middle" font-family="Segoe UI, system-ui, sans-serif" font-size="12.5" fill="${th0.text}" fill-opacity="0.75">` +
      `Load a forest (adjacency list / matrix) or add vertices in the visual builder.</text>`;
    return;
  }

  const p = L.pitch;
  const th = EB_THEMES[L.theme] || EB_THEMES.blue;
  const { w, h } = ebBoardSize(L);
  const vw = rot ? h : w, vh = rot ? w : h;
  svg.setAttribute("viewBox", `0 0 ${vw} ${vh}`);
  svg.setAttribute("width", Math.ceil(vw * s));
  svg.setAttribute("height", Math.ceil(vh * s));

  const out = [];
  out.push(`<defs>
    <radialGradient id="ebSilver" cx="38%" cy="35%" r="70%">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="45%" stop-color="#d9dde0"/>
      <stop offset="100%" stop-color="#8d969c"/>
    </radialGradient>
  </defs>`);
  out.push(`<g transform="${rot ? `translate(${h},0) rotate(90)` : ""}">`);
  out.push(`<rect x="0" y="0" width="${w}" height="${h}" rx="${p * 0.5}" fill="${th.board}"/>`);

  if (L.showGrid) {
    const dots = [];
    for (let gx = 1; gx < L.gridW; gx++) {
      for (let gy = 1; gy < L.gridH; gy++) dots.push(`M${gx * p} ${gy * p}h0.01`);
    }
    out.push(`<path d="${dots.join("")}" stroke="${th.grid}" stroke-width="2" stroke-linecap="round"/>`);
  }

  // traces: thin copper under solder mask - dark edge, lighter top and a faint highlight, so parallel buses
  // on neighbouring grid lines stay clearly separated
  // every path carries the two end vertices (data-u, data-v) so a hovered pad can light up its traces;
  // pathLength="1" lets the draw-in animation use a dash of length 1
  const ds = Object.keys(L.paths).map(k => ({ d: ebPathD(L.paths[k], p), u: L.paths[k].u, v: L.paths[k].v }));
  const attrs = t => `d="${t.d}" data-u="${t.u}" data-v="${t.v}" pathLength="1"`;
  out.push(`<g fill="none" stroke-linecap="round" stroke-linejoin="round">`);
  ds.forEach(t => out.push(`<path class="tr-out" ${attrs(t)} stroke="${th.outline}" stroke-width="${(p * 0.30).toFixed(2)}"/>`));
  ds.forEach(t => out.push(`<path class="tr-top" ${attrs(t)} stroke="${th.trace}" stroke-width="${(p * 0.17).toFixed(2)}"/>`));
  ds.forEach(t => out.push(`<path class="tr-shine" ${attrs(t)} stroke="${th.shine}" stroke-opacity="0.45" stroke-width="${(p * 0.05).toFixed(2)}"/>`));
  out.push(`</g>`);

  // conflict markers
  if (window.ebView.check) {
    window.ebView.check.marks.forEach(m => {
      out.push(`<circle cx="${m.x * p}" cy="${m.y * p}" r="${p * 0.6}" fill="none" stroke="#ff2d2d" stroke-width="2.5"/>`);
    });
  }

  // pads
  const r = p * 0.36;
  Object.keys(L.pos).sort(ebCompareLabels).forEach(n => {
    const cx = L.pos[n].x * p, cy = L.pos[n].y * p;
    const male = ebGender[n] === "M";
    const ring = male ? "#1f7fd1" : "#e0186a";
    const sel = (typeof ebSelected !== "undefined" && ebSelected === n);
    const isRoot = L.roots.includes(n);
    const fs = Math.min(p * 0.5, (r * 2 * 0.95) / (0.62 * n.length));
    out.push(`<g class="pad" data-name="${n}" style="cursor:pointer">`);
    if (sel) out.push(`<circle cx="${cx}" cy="${cy}" r="${r + p * 0.22}" fill="none" stroke="#ffe11a" stroke-width="${Math.max(2, p * 0.12)}"/>`);
    if (isRoot) out.push(`<rect x="${cx - r - p * 0.12}" y="${cy - r - p * 0.12}" width="${2 * r + p * 0.24}" height="${2 * r + p * 0.24}" rx="${p * 0.12}" fill="none" stroke="#c9d1d6" stroke-width="1.2"/>`);
    const rw = Math.max(1.6, p * 0.1);
    out.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#0b1424" stroke-opacity="0.75" stroke-width="${(rw + 2).toFixed(2)}"/>`);
    out.push(`<circle class="body" cx="${cx}" cy="${cy}" r="${r}" fill="url(#ebSilver)" stroke="${ring}" stroke-width="${rw.toFixed(2)}"/>`);
    out.push(`<text x="${cx}" y="${cy}" ${rot ? `transform="rotate(-90 ${cx} ${cy})"` : ""} text-anchor="middle" dominant-baseline="central" ` +
      `font-family="Arial, sans-serif" font-weight="bold" font-size="${fs.toFixed(2)}" fill="#1c2226">${n}</text>`);
    out.push(`</g>`);
  });
  out.push(`</g>`);
  svg.innerHTML = out.join("");

  // draw-in animation after a new layout (not on zoom, rotation or theme changes)
  const anim = document.getElementById("animateTraces");
  svg.classList.remove("animate", "hovering");
  if (window.ebView.animateNext && (!anim || anim.checked)) {
    void svg.getBoundingClientRect();     // restart the CSS animation
    svg.classList.add("animate");
    clearTimeout(window.ebView.animTimer);
    window.ebView.animTimer = setTimeout(() => svg.classList.remove("animate"), 1100);
  }
  window.ebView.animateNext = false;
}

// --- Reports ---
function ebFillList(id, items, emptyText) {
  const ul = document.getElementById(id);
  if (!ul) return;
  ul.innerHTML = "";
  const counter = document.getElementById({ vertexIssueList: "n1", traceIssueList: "n2", genderIssueList: "n3" }[id]);
  if (counter) counter.textContent = items.length;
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
  if (items.length > 200) {
    const li = document.createElement("li");
    li.textContent = `... and ${items.length - 200} more.`;
    ul.appendChild(li);
  }
}

function ebComputeStats(L) {
  let length = 0, bends = 0, straight = 0, doglegs = 0, steps = 0, busSteps = 0;
  const keys = Object.keys(L.paths);
  // orientations of the steps touching every grid point, per trace (for the bus statistic)
  const at = new Map();
  keys.forEach(k => {
    const p = L.paths[k];
    for (let i = 1; i < p.xs.length; i++) {
      const o = ebDirOf(p.xs[i] - p.xs[i - 1], p.ys[i] - p.ys[i - 1]) & 3;
      for (const j of [i - 1, i]) {
        const key = ebKey(p.xs[j], p.ys[j]);
        if (!at.has(key)) at.set(key, []);
        at.get(key).push(k + "#" + o);
      }
    }
  });
  const hasOther = (x, y, k, o) => {
    const a = at.get(ebKey(x, y));
    return !!a && a.some(e => e.endsWith("#" + o) && e !== k + "#" + o);
  };
  keys.forEach(k => {
    const p = L.paths[k];
    for (let i = 1; i < p.xs.length; i++) {
      const diagStep = p.xs[i] !== p.xs[i - 1] && p.ys[i] !== p.ys[i - 1];
      length += diagStep ? Math.SQRT2 : 1;
      steps++;
      const o = ebDirOf(p.xs[i] - p.xs[i - 1], p.ys[i] - p.ys[i - 1]) & 3;
      if (EB_SIDE[o].some(([ox, oy]) => hasOther(p.xs[i - 1] + ox, p.ys[i - 1] + oy, k, o) && hasOther(p.xs[i] + ox, p.ys[i] + oy, k, o))) busSteps++;
    }
    bends += p.bends;
    if (p.bends === 0) straight++;
    if (p.bends === 2) doglegs++;
  });
  const V = Object.keys(L.pos).length;
  const pts = (L.gridW - 1) * (L.gridH - 1);
  return {
    V, E: keys.length, trees: L.trees,
    grid: `${L.gridW - 2} × ${L.gridH - 2}`,
    px: `${Math.round(L.gridW * L.pitch)} × ${Math.round(L.gridH * L.pitch)} px`,
    density: V ? (V / pts) : 0,
    pointsPerVertex: V ? (pts / V) : 0,
    avgLen: keys.length ? length / keys.length : 0,
    busShare: steps ? busSteps / steps : 0,
    bends, straight, doglegs
  };
}

function ebShowStats(L) {
  const el = document.getElementById("statsBox");
  if (!el) return;
  if (!L || !Object.keys(L.pos).length) { el.innerHTML = "<em>No drawing yet.</em>"; return; }
  const st = ebComputeStats(L);
  const pct = n => st.E ? Math.round(100 * n / st.E) + "%" : "-";
  el.innerHTML =
    `<table class="stats">` +
    `<tr><td>Trees</td><td>${st.trees}</td><td>Vertices / edges</td><td>${st.V} / ${st.E}</td></tr>` +
    `<tr><td>Board (grid steps)</td><td>${st.grid}</td><td>Board (pixels)</td><td>${st.px}</td></tr>` +
    `<tr><td>Grid points per vertex</td><td>${st.pointsPerVertex.toFixed(1)}</td><td>Avg. trace length</td><td>${st.avgLen.toFixed(2)} steps</td></tr>` +
    `<tr><td>Straight traces</td><td>${st.straight} (${pct(st.straight)})</td><td>Bends (total)</td><td>${st.bends}</td></tr>` +
    `<tr><td>Two-bend traces</td><td>${st.doglegs} (${pct(st.doglegs)})</td><td>Trace steps in buses</td><td>${Math.round(100 * st.busShare)}%</td></tr>` +
    `<tr><td>Layout time</td><td>${Math.round(L.ms)} ms</td><td></td><td></td></tr>` +
    `</table>`;
}

// --- Main entry: recompute layout, verify, draw ---
function ebRelayout(message) {
  const S = ebSettings();
  const empty = !ebOrder || ebOrder.length === 0;
  window.ebView.layout = empty ? null : ebLayoutForest(S);
  window.ebView.check = empty ? null : ebVerify(window.ebView.layout);
  window.ebView.animateNext = !empty;
  ebRender();
  ebFitWindowHeight();

  const chk = window.ebView.check;
  ebFillList("vertexIssueList", chk ? chk.vertexIssues : [], "None");
  ebFillList("traceIssueList", chk ? chk.traceIssues : [], "None");
  ebFillList("genderIssueList", chk ? chk.genderIssues : [], "All arrivals follow the gender rule");
  ebShowStats(window.ebView.layout);

  let text = message || "";
  if (!empty) {
    const L = window.ebView.layout;
    const problems = chk.vertexIssues.length + chk.traceIssues.length + chk.genderIssues.length;
    text += (text ? " " : "") + `Board drawn: ${L.trees} tree${L.trees === 1 ? "" : "s"} on a ${L.gridW - 2} × ${L.gridH - 2} grid in ${Math.round(L.ms)} ms` +
      (problems ? `, ${problems} problem${problems === 1 ? "" : "s"} found (see the lists below).` : ", no collisions.");
    if (L.forced.length) text += ` Crowded routes drawn with conflicts (vertices with more than 8 neighbours): ${L.forced.join(", ")}.`;
    if (L.safe.length) text += ` Drawn with the guaranteed lane layout because the router left conflicts: ${L.safe.join("; ")}.`;
    ebSetStatus(text, problems ? "bad" : "good");
    return;
  }
  ebSetStatus(text || "Load a forest or add vertices in the visual builder.");
}
window.ebRelayout = ebRelayout;

function ebRandomizeGenders() {
  if (!ebOrder.length) { alert("Nothing to randomize: load or add vertices first."); return; }
  let m = 0;
  ebOrder.forEach(n => { ebGender[n] = Math.random() < 0.5 ? "M" : "F"; if (ebGender[n] === "M") m++; });
  ebUpdateLists();
  ebRelayout(`Randomized genders: ${m} male, ${ebOrder.length - m} female.`);
}

// --- Zoom, rotation and window size ---
const EB_ZOOM_MIN = 0.2, EB_ZOOM_MAX = 5;

function ebApplyZoomSize() {
  const svg = document.getElementById("board");
  const L = window.ebView.layout;
  if (!svg || !L) return;
  const { w, h } = ebBoardSize(L);
  const rot = window.ebView.rotated, s = window.ebView.scale;
  svg.setAttribute("width", Math.ceil((rot ? h : w) * s));
  svg.setAttribute("height", Math.ceil((rot ? w : h) * s));
}

function ebSetZoom(newScale, ax, ay) {
  const canvas = document.getElementById("boardWindow");
  if (!canvas) return;
  const old = window.ebView.scale;
  const s = Math.min(EB_ZOOM_MAX, Math.max(EB_ZOOM_MIN, newScale));
  if (ax === undefined) { ax = canvas.clientWidth / 2; ay = canvas.clientHeight / 2; }
  const cx = (canvas.scrollLeft + ax) / old, cy = (canvas.scrollTop + ay) / old;
  window.ebView.scale = s;
  ebApplyZoomSize();
  canvas.scrollLeft = cx * s - ax;
  canvas.scrollTop = cy * s - ay;
  const lbl = document.getElementById("zoomLevel");
  if (lbl) lbl.textContent = Math.round(s * 100) + "%";
}

function ebZoomBy(f, ax, ay) { ebSetZoom(window.ebView.scale * f, ax, ay); }

// Grows or shrinks the window to show the whole board (within the browser window); called after a new layout
function ebFitWindowHeight() {
  const canvas = document.getElementById("boardWindow");
  const svg = document.getElementById("board");
  if (!canvas || !svg) return;
  const needed = (parseFloat(svg.getAttribute("height")) || 160) + 40;   // + the board's margin
  const cap = Math.max(320, window.innerHeight - 140);
  canvas.style.height = Math.round(Math.min(Math.max(needed, 220), cap)) + "px";
}

function ebToggleRotation() {
  const canvas = document.getElementById("boardWindow");
  window.ebView.rotated = !window.ebView.rotated;
  if (canvas) {
    if (window.ebView.rotated) {
      window.ebView.heightBeforeRotation = canvas.offsetHeight;
    }
  }
  ebRender();
  if (canvas) {
    if (window.ebView.rotated) {
      const svg = document.getElementById("board");
      const needed = (parseFloat(svg.getAttribute("height")) || 160) + 40;
      const cap = Math.max(320, window.innerHeight - 140);
      const h = Math.max(canvas.offsetHeight, Math.min(needed, cap));
      canvas.style.height = Math.round(h) + "px";
    } else if (window.ebView.heightBeforeRotation !== null) {
      canvas.style.height = window.ebView.heightBeforeRotation + "px";
      window.ebView.heightBeforeRotation = null;
    }
    canvas.scrollLeft = 0;
    canvas.scrollTop = 0;
  }
  const btn = document.getElementById("rotateViewBtn");
  if (btn) btn.textContent = window.ebView.rotated ? "⟲ Rotate Back" : "⟳ Rotate 90°";
}

// --- Save as JPG (as displayed: current orientation, at 2x resolution) ---
function ebSaveJPG() {
  const svg = document.getElementById("board");
  const L = window.ebView.layout;
  if (!svg || !L) { alert("Nothing to save yet."); return; }
  const vb = svg.getAttribute("viewBox").split(" ").map(Number);
  const scale = 2;
  const clone = svg.cloneNode(true);
  clone.removeAttribute("class");
  clone.querySelectorAll(".hl").forEach(e => e.classList.remove("hl"));
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", vb[2] * scale);
  clone.setAttribute("height", vb[3] * scale);
  const data = new XMLSerializer().serializeToString(clone);
  const url = URL.createObjectURL(new Blob([data], { type: "image/svg+xml;charset=utf-8" }));
  const img = new Image();
  img.onload = () => {
    const c = document.createElement("canvas");
    c.width = vb[2] * scale;
    c.height = vb[3] * scale;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0);
    URL.revokeObjectURL(url);
    const a = document.createElement("a");
    a.download = `electric_map_${Date.now()}.jpg`;
    a.href = c.toDataURL("image/jpeg", 0.95);
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };
  img.src = url;
}

function ebInitBoard() {
  const svg = document.getElementById("board");
  const canvas = document.getElementById("boardWindow");
  const handle = document.getElementById("boardResizeHandle");

  if (svg) {
    svg.addEventListener("click", e => {
      const g = e.target.closest ? e.target.closest(".pad") : null;
      if (g && g.dataset.name) ebPadClicked(g.dataset.name);
    });
  }

  if (canvas) {
    const anchor = e => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left - canvas.clientLeft, y: e.clientY - r.top - canvas.clientTop };
    };
    canvas.addEventListener("wheel", e => {
      if (!e.ctrlKey) return;      // two-finger pinch on a touchpad arrives as ctrl + wheel
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16; else if (e.deltaMode === 2) dy *= 400;
      dy = Math.max(-50, Math.min(50, dy));
      const a = anchor(e);
      ebZoomBy(Math.exp(-dy * 0.01), a.x, a.y);
    }, { passive: false });
    let g0 = 1;
    canvas.addEventListener("gesturestart", e => { e.preventDefault(); g0 = window.ebView.scale; });
    canvas.addEventListener("gesturechange", e => { e.preventDefault(); const a = anchor(e); ebSetZoom(g0 * e.scale, a.x, a.y); });
    canvas.addEventListener("gestureend", e => e.preventDefault());
  }

  if (handle && canvas) {
    let startY = 0, startH = 0, drag = false;
    handle.addEventListener("pointerdown", e => {
      drag = true; startY = e.clientY; startH = canvas.offsetHeight;
      handle.setPointerCapture(e.pointerId); e.preventDefault();
    });
    handle.addEventListener("pointermove", e => {
      if (drag) canvas.style.height = Math.max(160, startH + e.clientY - startY) + "px";
    });
    const stop = e => { drag = false; if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId); };
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
    handle.addEventListener("dblclick", () => ebFitWindowHeight());
  }

  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; };
  on("runLayoutBtn", () => ebRelayout("Layout recomputed with the current settings."));
  on("randomizeGendersBtn", ebRandomizeGenders);
  on("saveDrawingBtn", ebSaveJPG);
  on("zoomInBtn", () => ebZoomBy(1.2));
  on("zoomOutBtn", () => ebZoomBy(1 / 1.2));
  on("zoomResetBtn", () => ebSetZoom(1));
  on("rotateViewBtn", ebToggleRotation);
  const sg = document.getElementById("showGrid");
  if (sg) sg.onchange = () => { if (window.ebView.layout) { window.ebView.layout.showGrid = sg.checked; ebRender(); } };
  const bt = document.getElementById("boardTheme");
  if (bt) bt.onchange = () => { if (window.ebView.layout) window.ebView.layout.theme = bt.value; ebRender(); };

  ebRelayout("");
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ebInitBoard);
else ebInitBoard();
