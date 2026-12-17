// Large-forest core (no page access): parsing, random forests, the graph in typed arrays, and the random division
// into sub-forests of near-equal size.

const LF_MAX_V = 1000000;
const LF_MAX_ERRORS = 40;

function lfVertexLabel(i) {
  return String.fromCharCode(65 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : "");
}

// Small, fast seeded random generator (mulberry32)
function lfRng(seed) {
  let a = (Math.floor(Number(seed) || 0) ^ 0x9e3779b9) >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- Adjacency list parser (same format and checks as the single-board page, written for a million lines) ---
function lfParseList(text) {
  const errors = [];
  let extra = 0;
  const err = msg => { if (errors.length < LF_MAX_ERRORS) errors.push(msg); else extra++; };
  const map = new Map();
  const names = [], maleA = [], firstLine = [], headLine = [];
  const mismatch = new Set();
  let fr = new Int32Array(4096), to = new Int32Array(4096), dn = 0;
  let tooMany = false;
  const nameRe = /^[A-Z0-9_]+$/;

  const pushDir = (a, b) => {
    if (dn === fr.length) {
      const f2 = new Int32Array(fr.length * 2), t2 = new Int32Array(fr.length * 2);
      f2.set(fr); t2.set(to); fr = f2; to = t2;
    }
    fr[dn] = a; to[dn] = b; dn++;
  };
  const tok = (raw, lineNo) => {
    let t = raw.trim();
    if (t === "") { err(`Line ${lineNo}: empty vertex name (check for a stray or doubled comma).`); return -1; }
    let male = false;
    if (t.charCodeAt(0) === 42) {
      male = true;
      t = t.slice(1).trim();
      if (t === "") { err(`Line ${lineNo}: "${raw.trim()}" has a * but no vertex name.`); return -1; }
    }
    if (t.indexOf("*") !== -1) { err(`Line ${lineNo}: "${raw.trim()}": * may appear only once, at the start of a vertex name.`); return -1; }
    const name = t.toUpperCase();
    if (!nameRe.test(name)) { err(`Line ${lineNo}: "${raw.trim()}": vertex names may contain only letters, digits and _.`); return -1; }
    let id = map.get(name);
    if (id === undefined) {
      if (names.length >= LF_MAX_V) { tooMany = true; return -1; }
      id = names.length;
      map.set(name, id);
      names.push(name);
      maleA.push(male ? 1 : 0);
      firstLine.push(lineNo);
      headLine.push(0);
    } else if (maleA[id] !== (male ? 1 : 0) && !mismatch.has(id)) {
      mismatch.add(id);
      err(`Vertex ${name} is ${maleA[id] ? `marked male (*${name})` : "unmarked (female)"} on line ${firstLine[id]} ` +
        `but ${male ? `marked male (*${name})` : "unmarked (female)"} on line ${lineNo}. Mark a male vertex with * wherever it appears.`);
    }
    return id;
  };

  const L = text.length;
  let lineNo = 0;
  for (let pos = 0; pos < L && !tooMany;) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = L;
    const line = text.slice(pos, nl).trim();
    pos = nl + 1;
    lineNo++;
    if (line === "") continue;
    const c = line.indexOf(":");
    if (c < 0 || line.indexOf(":", c + 1) >= 0) {
      err(`Line ${lineNo} ("${line.length > 60 ? line.slice(0, 60) + "…" : line}"): expected exactly one ":" in the form Vertex:Neighbour,Neighbour,... (use "D:" for an isolated vertex).`);
      continue;
    }
    const head = tok(line.slice(0, c), lineNo);
    if (head < 0) continue;
    if (headLine[head]) {
      err(`Line ${lineNo}: vertex ${names[head]} already has its own line (line ${headLine[head]}); list all its neighbours on one line.`);
      continue;
    }
    headLine[head] = lineNo;
    const rest = line.slice(c + 1);
    if (rest.trim() === "") continue;
    const parts = rest.split(",");
    for (let i = 0; i < parts.length; i++) {
      const nb = tok(parts[i], lineNo);
      if (nb < 0) continue;
      if (nb === head) { err(`Line ${lineNo}: self-loop ${names[head]}-${names[head]} is not allowed in a forest.`); continue; }
      pushDir(head, nb);
    }
  }
  if (tooMany) {
    return { names: [], male: new Uint8Array(0), eu: new Int32Array(0), ev: new Int32Array(0), components: 0,
      errors: [`The input has more than ${LF_MAX_V.toLocaleString()} vertices; at most ${LF_MAX_V.toLocaleString()} can be drawn.`], extra: 0 };
  }
  const N = names.length;
  if (N === 0) err("The input contains no vertices.");

  // directed neighbour entries as sorted keys u * N + v: duplicates and missing reverse entries in one pass
  const keys = new Float64Array(dn);
  for (let i = 0; i < dn; i++) keys[i] = fr[i] * N + to[i];
  keys.sort();
  const has = k => {
    let lo = 0, hi = keys.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] === k) return true;
      if (keys[mid] < k) lo = mid + 1; else hi = mid - 1;
    }
    return false;
  };
  let eu = new Int32Array(Math.max(1, dn)), ev = new Int32Array(Math.max(1, dn)), en = 0;
  for (let i = 0; i < dn; i++) {
    const k = keys[i];
    const u = Math.floor(k / N), v = k - u * N;
    if (i > 0 && keys[i - 1] === k) {
      err(`Line ${headLine[u]}: neighbour ${names[v]} of ${names[u]} is listed twice.`);
      continue;
    }
    if (headLine[v]) {
      if (!has(v * N + u)) {
        err(`Line ${headLine[u]} lists ${names[v]} as a neighbour of ${names[u]}, but the line of ${names[v]} (line ${headLine[v]}) does not list ${names[u]}.`);
        continue;
      }
      if (u > v) continue;          // taken once, from the smaller end
    }
    eu[en] = u; ev[en] = v; en++;
  }
  eu = eu.slice(0, en);
  ev = ev.slice(0, en);

  let components = 0;
  if (errors.length === 0 && extra === 0) {
    const r = lfForestCheck(N, eu, ev, names);
    r.errors.forEach(err);
    components = r.components;
  }
  return { names, male: Uint8Array.from(maleA), eu, ev, errors, extra, components };
}

// No cycles (union-find)
function lfForestCheck(N, eu, ev, names) {
  const errors = [];
  const parent = new Int32Array(N);
  for (let i = 0; i < N; i++) parent[i] = i;
  const find = x => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  let components = N;
  for (let j = 0; j < eu.length; j++) {
    const ru = find(eu[j]), rv = find(ev[j]);
    if (ru === rv) {
      if (errors.length < LF_MAX_ERRORS) errors.push(`Not a forest: edge ${names[eu[j]]}-${names[ev[j]]} closes a cycle (${names[eu[j]]} and ${names[ev[j]]} are already connected).`);
    } else {
      parent[ru] = rv;
      components--;
    }
  }
  return { errors, components };
}

// --- Random gendered forest: large trees (family trees, bounded number of children) and small trees of 1..3 ---
function lfGenerate(o) {
  const N = Math.max(1, Math.min(LF_MAX_V, Math.floor(o.N)));
  const rng = lfRng(o.seed);
  const lmin = Math.max(1, Math.floor(o.lmin)), lmax = Math.max(lmin, Math.floor(o.lmax));
  const f = Math.min(1, Math.max(0, o.smallShare));
  const maleShare = Math.min(1, Math.max(0, o.maleShare));
  const A = (lmin + lmax) / 2;
  // probability that the next tree is small, so that about a share f of the vertices lies in small trees
  const qSmall = f >= 1 ? 1 : (f <= 0 ? 0 : (f * A) / (2 * (1 - f) + f * A));
  // children per vertex: at most 8 for the root of a tree, at most 7 for every other vertex (it also has a parent),
  // so no vertex has more than 8 neighbours
  const maxKids = Math.max(1, Math.min(8, Math.floor(o.maxKids)));
  const capOf = c => (c === 0 ? maxKids : Math.min(maxKids, 7));
  const names = new Array(N);
  const male = new Uint8Array(N);
  const eu = new Int32Array(N), ev = new Int32Array(N);
  let en = 0, v = 0, trees = 0;
  const kids = new Uint16Array(Math.max(lmax, 3) + 1);
  while (v < N) {
    const rest = N - v;
    let small = rng() < qSmall;
    if (!small && rest < lmin) small = true;   // a large tree of at least lmin vertices no longer fits: fill up with small trees
    let size = small ? 1 + Math.floor(rng() * 3) : lmin + Math.floor(rng() * (lmax - lmin + 1));
    size = Math.min(size, rest);
    kids.fill(0, 0, size);
    for (let j = 1; j < size; j++) {
      let p = -1;
      for (let t = 0; t < 24; t++) {
        const c = Math.floor(rng() * j);
        if (kids[c] < capOf(c)) { p = c; break; }
      }
      if (p < 0) p = j - 1;          // the newest vertex has no children yet
      kids[p]++;
      eu[en] = v + p; ev[en] = v + j; en++;
    }
    v += size;
    trees++;
  }
  for (let i = 0; i < N; i++) { names[i] = lfVertexLabel(i); male[i] = rng() < maleShare ? 1 : 0; }
  return { names, male, eu: eu.slice(0, en), ev: ev.slice(0, en), components: trees, errors: [], extra: 0 };
}

// --- The graph in typed arrays (CSR) with its trees ---
function lfBuildGraph(names, male, eu, ev) {
  const N = names.length, E = eu.length;
  const deg = new Int32Array(N + 1);
  for (let j = 0; j < E; j++) { deg[eu[j]]++; deg[ev[j]]++; }
  const adjOff = new Int32Array(N + 1);
  for (let i = 0; i < N; i++) adjOff[i + 1] = adjOff[i] + deg[i];
  const fill = adjOff.slice(0, N);
  const adj = new Int32Array(2 * E);
  for (let j = 0; j < E; j++) { adj[fill[eu[j]]++] = ev[j]; adj[fill[ev[j]]++] = eu[j]; }
  // trees in insertion order, vertices of a tree in breadth-first order
  const seen = new Uint8Array(N);
  const compVerts = new Int32Array(N);
  const offs = [0];
  let q = 0;
  for (let s = 0; s < N; s++) {
    if (seen[s]) continue;
    seen[s] = 1;
    const start = q;
    compVerts[q++] = s;
    for (let i = start; i < q; i++) {
      const u = compVerts[i];
      for (let a = adjOff[u]; a < adjOff[u + 1]; a++) {
        const w = adj[a];
        if (!seen[w]) { seen[w] = 1; compVerts[q++] = w; }
      }
    }
    offs.push(q);
  }
  let maxDeg = 0, maxTree = 0;
  for (let i = 0; i < N; i++) if (deg[i] > maxDeg) maxDeg = deg[i];
  for (let c = 0; c + 1 < offs.length; c++) maxTree = Math.max(maxTree, offs[c + 1] - offs[c]);
  return { N, E, names, male, adjOff, adj, compVerts, compOff: Int32Array.from(offs), nComp: offs.length - 1, maxDeg, maxTree, nameMap: null };
}

// --- Random division into k sub-forests of near-equal size ---
//   by "nodes": shuffled trees, largest first (ties stay in random order), each to the board with the fewest vertices
//   by "trees": shuffled trees dealt round-robin (tree counts differ by at most one)
function lfPartition(G, o) {
  const rng = lfRng(o.seed);
  const T = G.nComp;
  const size = t => G.compOff[t + 1] - G.compOff[t];
  const order = new Int32Array(T);
  for (let i = 0; i < T; i++) order[i] = i;
  for (let i = T - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = order[i]; order[i] = order[j]; order[j] = t;
  }
  const k = Math.max(1, Math.min(T, Math.ceil(G.N / Math.max(1, o.perBoard))));
  const binOf = new Int32Array(T);
  if (o.mode === "trees") {
    for (let i = 0; i < T; i++) binOf[order[i]] = i % k;
  } else {
    const byDesc = Array.from(order).sort((a, b) => size(b) - size(a));   // stable sort keeps the random tie order
    // min-heap of boards by (vertices so far, board index)
    const hl = new Float64Array(k), hb = new Int32Array(k);
    for (let i = 0; i < k; i++) hb[i] = i;
    const less = (i, j) => hl[i] < hl[j] || (hl[i] === hl[j] && hb[i] < hb[j]);
    const swap = (i, j) => { let t = hl[i]; hl[i] = hl[j]; hl[j] = t; t = hb[i]; hb[i] = hb[j]; hb[j] = t; };
    const down = i => {
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < k && less(l, m)) m = l;
        if (r < k && less(r, m)) m = r;
        if (m === i) return;
        swap(i, m);
        i = m;
      }
    };
    for (const t of byDesc) {
      binOf[t] = hb[0];
      hl[0] += size(t);
      down(0);
    }
  }
  // collect the trees of every board (in the shuffled order)
  const counts = new Int32Array(k), vcounts = new Int32Array(k);
  for (let i = 0; i < T; i++) { const t = order[i]; counts[binOf[t]]++; vcounts[binOf[t]] += size(t); }
  const boards = [];
  for (let b = 0; b < k; b++) boards.push({ id: b, trees: counts[b], V: vcounts[b], E: vcounts[b] - counts[b], verts: new Int32Array(vcounts[b]), fill: 0 });
  const boardOf = new Int32Array(G.N), localOf = new Int32Array(G.N);
  for (let i = 0; i < T; i++) {
    const t = order[i], B = boards[binOf[t]];
    for (let a = G.compOff[t]; a < G.compOff[t + 1]; a++) {
      const g = G.compVerts[a];
      boardOf[g] = B.id;
      localOf[g] = B.fill;
      B.verts[B.fill++] = g;
    }
  }
  boards.forEach(B => { delete B.fill; });
  return { boards, boardOf, localOf };
}

// The sub-forest of one board as a job for the routing engine
function lfBuildJob(G, B, localOf) {
  const V = B.V;
  const names = new Array(V), male = new Uint8Array(V);
  const eu = new Int32Array(B.E), ev = new Int32Array(B.E);
  let en = 0;
  for (let i = 0; i < V; i++) {
    const g = B.verts[i];
    names[i] = G.names[g];
    male[i] = G.male[g];
    for (let a = G.adjOff[g]; a < G.adjOff[g + 1]; a++) {
      const w = G.adj[a];
      if (g < w) { eu[en] = i; ev[en] = localOf[w]; en++; }
    }
  }
  return { names, male, eu, ev };
}

if (typeof module !== "undefined") module.exports = { lfParseList, lfGenerate, lfBuildGraph, lfPartition, lfBuildJob, lfVertexLabel, lfRng };
