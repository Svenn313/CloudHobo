"use strict";

const CLASSES = {
  brilliant:  { sym: "!!", label: "Brillant",       phrase: "est brillant" },
  great:      { sym: "!",  label: "Très bon coup",  phrase: "est un très bon coup" },
  best:       { sym: "★",  label: "Meilleur",       phrase: "est le meilleur coup" },
  excellent:  { sym: "✓",  label: "Excellent",      phrase: "est excellent" },
  good:       { sym: "✓",  label: "Bon",            phrase: "est un bon coup" },
  book:       { sym: "≡",  label: "Théorie",        phrase: "est un coup théorique" },
  inaccuracy: { sym: "?!", label: "Imprécision",    phrase: "est une imprécision" },
  mistake:    { sym: "?",  label: "Erreur",         phrase: "est une erreur" },
  miss:       { sym: "✕",  label: "Occasion manquée", phrase: "est une occasion manquée" },
  blunder:    { sym: "??", label: "Gaffe",          phrase: "est une gaffe" },
};
const GOOD = new Set(["brilliant", "great", "best", "book"]);
const PIECE_IDS = { P: "white-pawn", N: "white-knight", B: "white-bishop", R: "white-rook", Q: "white-queen", K: "white-king",
  p: "black-pawn", n: "black-knight", b: "black-bishop", r: "black-rook", q: "black-queen", k: "black-king" };

const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* quota / private mode */ } },
};

let pieceDefs = "";
let G = null;          // full game + analysis
let ply = 0;           // 0 = start position, k = after k-th half-move
let flipped = false;
let showBest = store.get("showBest") !== "0";
let preview = null;    // {fen, uci, idx} when browsing the engine line

// ── helpers ────────────────────────────────────────────────────────────────
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const badge = (cls, big) => `<span class="badge c-${cls}${big ? " big" : ""}" title="${CLASSES[cls].label}">${CLASSES[cls].sym}</span>`;

function whiteCp(s) {
  if (s.mate !== undefined) return s.mate > 0 ? 10000 - s.mate : -10000 - s.mate;
  return s.cp;
}
function winPct(cp) {
  cp = Math.max(-1000, Math.min(1000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}
function fmtScore(s, terminal) {
  if (s.mated) return s.cp > 0 ? "1-0" : "0-1";
  if (terminal === "draw") return "½-½";
  if (s.mate !== undefined) return (s.mate < 0 ? "-" : "") + "M" + Math.abs(s.mate);
  const v = s.cp / 100;
  return (v > 0 ? "+" : "") + v.toFixed(2);
}
function sq(name) { return { f: name.charCodeAt(0) - 97, r: +name[1] - 1 }; }
function xy({ f, r }) { return flipped ? { x: (7 - f) * 45, y: r * 45 } : { x: f * 45, y: (7 - r) * 45 }; }

// ── board ──────────────────────────────────────────────────────────────────
function renderBoard(fen, hl, arrow, badgeInfo) {
  const rows = fen.split(" ")[0].split("/");
  let s = `<svg viewBox="0 0 360 360" xmlns="http://www.w3.org/2000/svg"><defs>${pieceDefs}
    <marker id="ah" markerWidth="4" markerHeight="4" refX="2.2" refY="2" orient="auto"><path d="M0,0 L4,2 L0,4z" fill="rgba(129,182,76,.9)"/></marker></defs>`;
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const { x, y } = xy({ f, r });
    s += `<rect x="${x}" y="${y}" width="45" height="45" fill="${(f + r) % 2 ? "var(--light)" : "var(--dark)"}"/>`;
  }
  if (hl) for (const n of hl.squares) {
    const { x, y } = xy(sq(n));
    s += `<rect x="${x}" y="${y}" width="45" height="45" fill="${hl.color}"/>`;
  }
  // coordinates
  for (let i = 0; i < 8; i++) {
    const file = flipped ? 7 - i : i, rank = flipped ? i + 1 : 8 - i;
    s += `<text x="${i * 45 + 41}" y="357" font-size="8" font-weight="700" text-anchor="end" fill="${i % 2 ? "var(--dark)" : "var(--light)"}">${"abcdefgh"[file]}</text>`;
    s += `<text x="2" y="${i * 45 + 10}" font-size="8" font-weight="700" fill="${i % 2 ? "var(--light)" : "var(--dark)"}">${rank}</text>`;
  }
  rows.forEach((row, ri) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) { f += +ch; continue; }
      const { x, y } = xy({ f, r: 7 - ri });
      s += `<use href="#${PIECE_IDS[ch]}" x="${x}" y="${y}"/>`;
      f++;
    }
  });
  if (arrow) {
    const a = xy(sq(arrow.slice(0, 2))), b = xy(sq(arrow.slice(2, 4)));
    const x1 = a.x + 22.5, y1 = a.y + 22.5, x2 = b.x + 22.5, y2 = b.y + 22.5;
    const len = Math.hypot(x2 - x1, y2 - y1), k = (len - 12) / len;
    s += `<line x1="${x1}" y1="${y1}" x2="${x1 + (x2 - x1) * k}" y2="${y1 + (y2 - y1) * k}" stroke="rgba(129,182,76,.85)" stroke-width="8" stroke-linecap="round" marker-end="url(#ah)"/>`;
  }
  if (badgeInfo) {
    const { x, y } = xy(sq(badgeInfo.square));
    const bx = Math.min(x + 40, 351), by = Math.max(y + 5, 9);
    s += `<g><circle cx="${bx}" cy="${by}" r="8.5" fill="var(--${badgeInfo.cls})" stroke="rgba(0,0,0,.25)" stroke-width=".8"/>
      <text x="${bx}" y="${by + 3.3}" font-size="${CLASSES[badgeInfo.cls].sym.length > 1 ? 8 : 9.5}" font-weight="800" fill="#fff" text-anchor="middle">${CLASSES[badgeInfo.cls].sym}</text></g>`;
  }
  $("board").innerHTML = s + "</svg>";
}

// ── views ──────────────────────────────────────────────────────────────────
function fenAt(p) { return p === 0 ? G.startFen : G.moves[p - 1].fen; }

function render() {
  if (!G) return;
  const pos = G.positions[ply];
  const mv = ply > 0 ? G.moves[ply - 1] : null;
  const an = ply > 0 ? G.analysis[ply - 1] : null;

  if (preview) {
    renderBoard(preview.fen, { squares: [preview.uci.slice(0, 2), preview.uci.slice(2, 4)], color: "rgba(116,155,191,.55)" });
  } else {
    // arrow = what should have been played instead
    const arrow = showBest && an && !GOOD.has(an.class) ? an.bestUci : null;
    renderBoard(fenAt(ply),
      mv ? { squares: [mv.uci.slice(0, 2), mv.uci.slice(2, 4)], color: "rgba(255,255,51,.42)" } : null,
      arrow,
      mv ? { square: mv.uci.slice(2, 4), cls: an.class } : null);
  }

  // eval bar
  const wp = winPct(whiteCp(pos.score));
  const fill = $("evalfill");
  fill.style.height = (flipped ? 100 - wp : wp) + "%";
  fill.style.background = flipped ? "#403d39" : "#fff";
  $("evalbar").style.background = flipped ? "#fff" : "#403d39";
  const txt = $("evaltext");
  txt.textContent = fmtScore(pos.score, pos.terminal).replace(/^\+/, "");
  const whiteBetter = wp >= 50;
  const atBottom = whiteBetter !== flipped;
  txt.style.top = atBottom ? "" : "4px"; txt.style.bottom = atBottom ? "4px" : "";
  txt.style.color = whiteBetter ? "#403d39" : "#fff";

  // move info
  if (an) {
    const c = CLASSES[an.class];
    let sub = `Évaluation : ${fmtScore(pos.score, pos.terminal)}`;
    if (!GOOD.has(an.class) && an.bestSan && an.bestSan !== mv.san) sub += ` · Le meilleur coup était <b class="t-best">${esc(an.bestSan)}</b>`;
    $("moveInfo").innerHTML = `${badge(an.class, true)}<div class="txt"><b class="t-${an.class}">${esc(mv.san)} ${c.phrase}</b><div class="sub">${sub}</div></div>`;
  } else {
    $("moveInfo").innerHTML = `<div class="txt"><b>Position de départ</b><div class="sub">${esc(G.opening || "")}</div></div>`;
  }

  // engine line
  const pv = pos.pv || [];
  if (pv.length) {
    const startNum = +fenAt(ply).split(" ")[5], wtm = fenAt(ply).split(" ")[1] === "w";
    let html = "", n = startNum, white = wtm;
    pv.forEach((m, i) => {
      if (white) html += `${n}. `; else if (i === 0) html += `${n}… `;
      html += `<span data-i="${i}" class="${preview && preview.idx === i ? "cur" : ""}">${esc(m.san)}</span> `;
      if (!white) n++;
      white = !white;
    });
    $("pvCard").innerHTML = `Meilleure suite <b>${fmtScore(pos.score, pos.terminal)}</b>${preview ? '<button class="back ghost">Retour à la partie</button>' : ""}<div class="pv">${html}</div>`;
  } else {
    $("pvCard").innerHTML = pos.terminal === "mate" ? "Échec et mat." : pos.terminal === "draw" ? "Partie nulle." : "";
  }

  // move list highlight
  document.querySelectorAll("#moves .mv").forEach((el) => el.classList.toggle("cur", +el.dataset.ply === ply));
  const cur = document.querySelector("#moves .mv.cur");
  if (cur) {
    const box = document.querySelector(".moves-card");
    const t = cur.offsetTop - box.offsetTop;
    if (t < box.scrollTop || t > box.scrollTop + box.clientHeight - 30) box.scrollTop = t - box.clientHeight / 2;
  }
  renderPlayers();
  renderGraphCursor();
  document.querySelectorAll(".controls #bestBtn").forEach((b) => b.classList.toggle("on", showBest));
}

function playerHtml(color) {
  const h = G.headers, name = color === "w" ? (h.White || "Blancs") : (h.Black || "Noirs");
  const elo = color === "w" ? h.WhiteElo : h.BlackElo;
  const acc = G.accuracy[color === "w" ? "white" : "black"];
  return `<span>${color === "w" ? "⚪" : "⚫"} ${esc(name)}${elo ? ` <span style="color:var(--muted)">(${esc(elo)})</span>` : ""}</span>` +
    (acc != null ? `<span class="acc">${acc.toFixed(1)}</span>` : "");
}
function renderPlayers() {
  $("playerTop").innerHTML = playerHtml(flipped ? "w" : "b");
  $("playerBottom").innerHTML = playerHtml(flipped ? "b" : "w");
}

function renderMoves() {
  let html = "", rowIdx = 0;
  const first = G.moves[0];
  if (first && first.color === "b") {
    html += `<div class="num">${first.num}.</div><div class="mv">…</div>`;
  }
  G.moves.forEach((m, i) => {
    const an = G.analysis[i];
    const alt = rowIdx % 2 ? " row-alt" : "";
    if (m.color === "w") html += `<div class="num${alt}">${m.num}.</div>`;
    html += `<div class="mv${alt}" data-ply="${i + 1}">${badge(an.class)}<span>${esc(m.san)}</span></div>`;
    if (m.color === "b") rowIdx++;
  });
  $("moves").innerHTML = html;
}

const ORDER = ["brilliant", "great", "best", "excellent", "good", "book", "inaccuracy", "mistake", "miss", "blunder"];
const PIECE_PTS = { n: 3, b: 3, r: 5, q: 9 };

function accClass(a) {
  return a >= 90 ? "best" : a >= 80 ? "excellent" : a >= 65 ? "good" : a >= 50 ? "inaccuracy" : a >= 35 ? "mistake" : "blunder";
}
function phaseOf(i) {
  const pts = [...G.moves[i].fen.split(" ")[0].toLowerCase()].reduce((t, c) => t + (PIECE_PTS[c] || 0), 0);
  if (pts <= 26) return "end";
  if (G.analysis[i].class === "book" || G.moves[i].num <= 10) return "open";
  return "mid";
}
function resultText() {
  const r = G.headers.Result, t = (G.headers.Termination || "").toLowerCase();
  const last = G.positions[G.positions.length - 1];
  let why = "";
  if (last.terminal === "mate") why = "par échec et mat";
  else if (t.includes("time") || t.includes("temps")) why = "au temps";
  else if (t.includes("resign") || t.includes("abandon")) why = "par abandon";
  else if (t.includes("repetition")) why = "par répétition";
  else if (t.includes("agreement") || t.includes("agreed")) why = "par accord mutuel";
  else if (t.includes("stalemate") || last.terminal === "draw") why = "par pat";
  const who = r === "1-0" ? "Les Blancs gagnent" : r === "0-1" ? "Les Noirs gagnent" : r === "1/2-1/2" ? "Partie nulle" : "";
  return { score: r && r !== "*" ? r.replace("1/2", "½") : "", why: [who, why].filter(Boolean).join(" ") };
}
function ring(colour, acc) {
  const c = 2 * Math.PI * 40, cls = acc == null ? "good" : accClass(acc);
  return `<div class="ring ${colour}"><svg viewBox="0 0 92 92"><circle class="track" cx="46" cy="46" r="40"/>
    <circle class="val" cx="46" cy="46" r="40" stroke="var(--${cls})" stroke-dasharray="${c}" stroke-dashoffset="${c}" data-target="${acc == null ? c : c * (1 - acc / 100)}"/></svg>
    <div class="disc"></div><div class="num"><div><span data-count="${acc ?? ""}">${acc == null ? "–" : "0.0"}</span><small>précision</small></div></div></div>`;
}

function renderSummary() {
  const a = G.accuracy, h = G.headers, res = resultText();
  let html = res.score ? `<div class="sum-result"><div class="score">${esc(res.score)}</div><div class="why">${esc(res.why)}</div></div>` : "";
  if (G.opening) html += `<div class="sum-opening">📖 ${esc(G.opening)}</div>`;
  const pl = (c) => `<div class="sp">${ring(c, a[c === "w" ? "white" : "black"])}
    <div class="nm">${esc((c === "w" ? h.White : h.Black) || (c === "w" ? "Blancs" : "Noirs"))}</div>
    ${(c === "w" ? h.WhiteElo : h.BlackElo) ? `<div class="elo">${esc(c === "w" ? h.WhiteElo : h.BlackElo)}</div>` : ""}</div>`;
  html += `<div class="sum-players">${pl("w")}<div class="mid">vs</div>${pl("b")}</div><div class="sum-rows">`;
  for (const c of ORDER) {
    const w = G.counts.w[c] || 0, b = G.counts.b[c] || 0;
    html += `<div class="cw t-${c}${w ? "" : " zero"}">${w}</div><div class="lab${w || b ? "" : " zero"}">${badge(c)}${CLASSES[c].label}</div><div class="cb t-${c}${b ? "" : " zero"}">${b}</div>`;
  }
  // accuracy per phase
  const ph = { open: { w: [], b: [] }, mid: { w: [], b: [] }, end: { w: [], b: [] } };
  G.moves.forEach((m, i) => ph[phaseOf(i)][m.color].push(G.analysis[i].accuracy));
  const chip = (arr) => {
    if (!arr.length) return `<span class="zero">–</span>`;
    const v = arr.reduce((x, y) => x + y, 0) / arr.length, c = accClass(v);
    return `<span class="phase-chip t-${c}">${badge(c)}${v.toFixed(0)}</span>`;
  };
  html += `<div class="sum-sep"></div>`;
  for (const [k, lab] of [["open", "Ouverture"], ["mid", "Milieu de partie"], ["end", "Finale"]]) {
    if (!ph[k].w.length && !ph[k].b.length) continue;
    html += `<div class="cw">${chip(ph[k].w)}</div><div class="lab" style="justify-content:center;color:var(--muted)">${lab}</div><div class="cb">${chip(ph[k].b)}</div>`;
  }
  html += `</div><div class="sum-foot">Stockfish · profondeur ${G.depth}</div>`;
  $("summary").innerHTML = html;
  animateSummary();
}

function animateSummary() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    document.querySelectorAll("#summary .ring .val").forEach((el) => { el.style.strokeDashoffset = el.dataset.target; });
  }));
  document.querySelectorAll("#summary [data-count]").forEach((el) => {
    const target = parseFloat(el.dataset.count);
    if (isNaN(target)) return;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 1100), e = 1 - Math.pow(1 - k, 3);
      el.textContent = (target * e).toFixed(1);
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function renderGraph() {
  const n = G.positions.length - 1 || 1;
  const pts = G.positions.map((p, i) => [i / n * 100, 100 - winPct(whiteCp(p.score))]);
  const area = `M0,100 ` + pts.map(([x, y]) => `L${x.toFixed(2)},${y.toFixed(2)}`).join(" ") + ` L100,100 Z`;
  let dots = "";
  G.analysis.forEach((a, i) => {
    if (["blunder", "mistake", "miss", "brilliant", "great"].includes(a.class)) {
      const [x, y] = pts[i + 1];
      dots += `<line x1="${x}" x2="${x}" y1="${y}" y2="${y}" stroke="var(--${a.class})" stroke-width="7" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
    }
  });
  $("graph").setAttribute("viewBox", "0 0 100 100");
  $("graph").innerHTML = `<rect width="100" height="100" fill="#403d39"/><path d="${area}" fill="#f4f4f4"/>
    <line x1="0" x2="100" y1="50" y2="50" stroke="#888" stroke-width="1" vector-effect="non-scaling-stroke" stroke-dasharray="3 3"/>
    ${dots}<line id="gcur" y1="0" y2="100" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
}
function renderGraphCursor() {
  const l = $("gcur"); if (!l) return;
  const x = ply / ((G.positions.length - 1) || 1) * 100;
  l.setAttribute("x1", x); l.setAttribute("x2", x);
}

function go(p) {
  ply = Math.max(0, Math.min(G.moves.length, p));
  preview = null;
  render();
}

// ── analysis ───────────────────────────────────────────────────────────────
function setStatus(msg, err) { $("status").textContent = msg; $("status").className = err ? "err" : ""; }

async function analyze(pgnArg) {
  const pgn = (typeof pgnArg === "string" ? pgnArg : $("pgn").value).trim();
  if (!pgn) return setStatus("Colle un PGN d'abord.", true);
  store.set("pgn", pgn);
  $("analyzeBtn").disabled = true;
  document.body.classList.add("busy");
  $("progress").hidden = false; $("bar").style.width = "0";
  setStatus("Envoi…");
  let start = null, result = null;
  try {
    const res = await fetch("/api/analyze", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pgn }) });
    if (!res.ok) {
      let msg = `Erreur ${res.status}`;
      try { msg = (await res.json()).detail || msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const ev = JSON.parse(line);
        if (ev.type === "start") { start = ev; setStatus(`${ev.moves.length} demi-coups, démarrage de Stockfish…`); }
        else if (ev.type === "queued") setStatus(`En attente : ${ev.ahead + 1} analyse(s) en cours…`);
        else if (ev.type === "progress") {
          $("bar").style.width = (ev.done / ev.total * 100) + "%";
          setStatus(`Analyse… ${ev.done}/${ev.total}`);
        } else if (ev.type === "result") result = ev;
        else if (ev.type === "error") throw new Error(ev.message);
      }
    }
    if (!start || !result) throw new Error("Analyse interrompue");
    const game = { startFen: start.startFen, moves: start.moves, headers: start.headers, positions: result.positions,
      analysis: result.moves, accuracy: result.accuracy, counts: result.counts, opening: result.opening, depth: result.depth };
    store.set("lastGame", JSON.stringify(game));
    setStatus("");
    show(game);
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    $("analyzeBtn").disabled = false;
    document.body.classList.remove("busy");
    $("progress").hidden = true;
  }
}

function show(game) {
  G = game; preview = null;
  const me = (store.get("me") || "").toLowerCase();
  flipped = !!me && (G.headers.Black || "").toLowerCase() === me;
  $("input").hidden = true; $("review").hidden = false; $("newBtn").hidden = false;
  renderMoves(); renderSummary(); renderGraph();
  go(0);
}

// ── events ─────────────────────────────────────────────────────────────────
$("analyzeBtn").onclick = () => analyze();
$("newBtn").onclick = () => {
  $("review").hidden = true; $("input").hidden = false; $("newBtn").hidden = true;
  $("pgn").value = ""; store.set("pgn", ""); setStatus("");
  if (!$("tab-paste").hidden) $("pgn").focus();
};

// ── tabs + import from chess.com / lichess ─────────────────────────────────
function setTab(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.dataset.tab === name));
  $("tab-paste").hidden = name !== "paste";
  $("tab-import").hidden = name !== "import";
  $("analyzeBtn").hidden = name !== "paste";
  setStatus("");
  store.set("tab", name);
}
document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => setTab(t.dataset.tab)));

const TIME_ICONS = { bullet: "⁍", ultraBullet: "⁍", blitz: "⚡", rapid: "⏱", classical: "🐢", daily: "☀", correspondence: "✉" };
let importedGames = [];

function relDate(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000), days = Math.floor((Date.now() - d) / 864e5);
  if (days < 1) return d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  if (days < 7) return `il y a ${days} j`;
  return d.toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
}

function renderGameList(user) {
  const me = user.toLowerCase();
  if (!importedGames.length) { $("gameList").innerHTML = `<p class="hint">Aucune partie trouvée.</p>`; return; }
  $("gameList").innerHTML = importedGames.map((g, i) => {
    const iAmWhite = (g.white || "").toLowerCase() === me;
    const myColour = iAmWhite ? "white" : "black";
    const res = !g.winner ? "draw" : g.winner === myColour ? "win" : "loss";
    const opp = iAmWhite ? g.black : g.white, oppElo = iAmWhite ? g.blackElo : g.whiteElo;
    return `<div class="game" data-i="${i}">
      <div class="res ${res}">${res === "win" ? "V" : res === "loss" ? "D" : "½"}</div>
      <div style="min-width:0"><div class="who">${iAmWhite ? "⚪" : "⚫"} vs ${esc(opp)} ${oppElo ? `<span class="elo">(${oppElo})</span>` : ""}</div>
        <div class="meta">${TIME_ICONS[g.timeClass] || ""} ${esc(g.timeClass || "")}${g.opening ? " · " + esc(g.opening) : ""}</div></div>
      <div class="when">${relDate(g.end)}</div></div>`;
  }).join("");
}

$("importForm").onsubmit = async (e) => {
  e.preventDefault();
  const site = document.querySelector('input[name="site"]:checked').value, user = $("user").value.trim();
  store.set("importSite", site); store.set("importUser", user);
  setStatus("Chargement des parties…");
  $("gameList").innerHTML = "";
  try {
    const r = await fetch(`/api/games?site=${site}&user=${encodeURIComponent(user)}`);
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || `Erreur ${r.status}`);
    importedGames = data.games;
    store.set("me", user);
    setStatus("");
    renderGameList(user);
  } catch (err) { setStatus(err.message, true); }
};
$("gameList").addEventListener("click", (e) => {
  const el = e.target.closest(".game"); if (!el || document.body.classList.contains("busy")) return;
  const g = importedGames[+el.dataset.i];
  $("pgn").value = g.pgn;
  analyze(g.pgn);
});
$("flipBtn").onclick = () => {
  flipped = !flipped;
  const bottom = flipped ? G.headers.Black : G.headers.White;
  if (bottom) store.set("me", bottom);
  render();
};
$("bestBtn").onclick = () => { showBest = !showBest; store.set("showBest", showBest ? "1" : "0"); render(); };
document.querySelector(".controls").addEventListener("click", (e) => {
  const nav = e.target.closest("[data-nav]")?.dataset.nav;
  if (!nav) return;
  go({ start: 0, prev: ply - 1, next: ply + 1, end: G.moves.length }[nav]);
});
$("moves").addEventListener("click", (e) => { const el = e.target.closest(".mv[data-ply]"); if (el) go(+el.dataset.ply); });
$("pvCard").addEventListener("click", (e) => {
  if (e.target.closest(".back")) { preview = null; return render(); }
  const el = e.target.closest("span[data-i]"); if (!el) return;
  const m = G.positions[ply].pv[+el.dataset.i];
  preview = { fen: m.fen, uci: m.uci, idx: +el.dataset.i };
  render();
});
$("graph").addEventListener("click", (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  go(Math.round((e.clientX - r.left) / r.width * (G.positions.length - 1)));
});
document.addEventListener("keydown", (e) => {
  if (!G || $("review").hidden || e.target.tagName === "TEXTAREA") return;
  const k = { ArrowLeft: ply - 1, ArrowRight: ply + 1, ArrowUp: 0, Home: 0, ArrowDown: G.moves.length, End: G.moves.length }[e.key];
  if (k !== undefined) { e.preventDefault(); go(k); }
  else if (e.key === "f") $("flipBtn").click();
  else if (e.key === "b") $("bestBtn").click();
  else if (e.key === "Escape" && preview) { preview = null; render(); }
});

// ── init ───────────────────────────────────────────────────────────────────
(async () => {
  const pieces = await (await fetch("/api/pieces")).json();
  pieceDefs = Object.values(pieces).join("");
  $("pgn").value = store.get("pgn") || "";
  $("user").value = store.get("importUser") || "";
  const site = store.get("importSite");
  if (site) document.querySelector(`input[name="site"][value="${site}"]`)?.click();
  setTab(store.get("tab") === "import" ? "import" : "paste");
  const last = store.get("lastGame");
  if (last) { try { show(JSON.parse(last)); } catch { /* stale format */ } }
})();
