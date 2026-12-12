"""Chess game analyzer: Stockfish review of a PGN, chess.com style."""
import asyncio
import csv
import glob
import io
import json
import math
import os
import re
import statistics

import chess
import chess.engine
import chess.pgn
import chess.svg
import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

STOCKFISH = os.getenv("STOCKFISH_PATH", "/usr/games/stockfish")
DEPTH = int(os.getenv("ANALYSIS_DEPTH", "16"))
THREADS = int(os.getenv("ENGINE_THREADS", "2"))
HASH_MB = int(os.getenv("ENGINE_HASH_MB", "128"))
MAX_CONCURRENT = int(os.getenv("MAX_CONCURRENT", "1"))
MAX_PLIES = int(os.getenv("MAX_PLIES", "600"))
MAX_PGN_BYTES = 200_000
PV_PLIES = 10

BASE = os.path.dirname(os.path.abspath(__file__))
app = FastAPI(title="Chess analyzer", docs_url=None, redoc_url=None)
sem = asyncio.Semaphore(MAX_CONCURRENT)
waiting = 0

VALUES = {chess.PAWN: 1, chess.KNIGHT: 3, chess.BISHOP: 3, chess.ROOK: 5, chess.QUEEN: 9, chess.KING: 0}


# ── Opening book ────────────────────────────────────────────────────────────
def load_openings():
    book = {}
    for path in sorted(glob.glob(os.path.join(BASE, "openings", "*.tsv"))):
        with open(path, newline="") as f:
            for row in csv.DictReader(f, delimiter="\t"):
                board = chess.Board()
                try:
                    for tok in row["pgn"].split():
                        if tok.endswith(".") or re.match(r"^\d+\.", tok):
                            tok = re.sub(r"^\d+\.+", "", tok)
                            if not tok:
                                continue
                        board.push_san(tok)
                except ValueError:
                    continue
                book[board.epd()] = f'{row["eco"]} {row["name"]}'
    return book


BOOK = load_openings()


# ── Maths (lichess formulas) ────────────────────────────────────────────────
def win_pct(cp: float) -> float:
    cp = max(-1000, min(1000, cp))
    return 50 + 50 * (2 / (1 + math.exp(-0.00368208 * cp)) - 1)


def move_accuracy(wp_before: float, wp_after: float) -> float:
    diff = max(0.0, wp_before - wp_after)
    return max(0.0, min(100.0, 103.1668100711649 * math.exp(-0.04354415386753951 * diff) - 3.166924740191411))


def game_accuracy(wps_white: list[float], move_accs: list[tuple[bool, float]]) -> dict:
    """Lichess-style: mean of volatility-weighted mean and harmonic mean, per colour."""
    n = len(move_accs)
    if n == 0:
        return {"white": None, "black": None}
    window = max(2, min(8, n // 10))
    windows = []
    for i in range(n):
        lo = max(0, min(i, len(wps_white) - window))
        seg = wps_white[lo : lo + window]
        windows.append(seg)
    weights = [max(0.5, min(12.0, statistics.pstdev(w))) if len(w) > 1 else 0.5 for w in windows]
    out = {}
    for colour, name in ((True, "white"), (False, "black")):
        accs = [(a, weights[i]) for i, (c, a) in enumerate(move_accs) if c == colour]
        if not accs:
            out[name] = None
            continue
        wmean = sum(a * w for a, w in accs) / sum(w for _, w in accs)
        hmean = len(accs) / sum(1 / max(a, 1e-3) for a, _ in accs)
        out[name] = round((wmean + hmean) / 2, 1)
    return out


# ── Engine helpers ──────────────────────────────────────────────────────────
def score_json(score: chess.engine.PovScore) -> dict:
    w = score.white()
    if w.is_mate():
        return {"mate": w.mate()}
    return {"cp": w.score()}


def white_cp(s: dict) -> float:
    if "mate" in s:
        m = s["mate"]
        return 10000 - abs(m) if m > 0 else -10000 + abs(m)
    return s["cp"]


def pv_json(board: chess.Board, pv: list[chess.Move]) -> list[dict]:
    b = board.copy(stack=False)
    out = []
    for mv in pv[:PV_PLIES]:
        if mv not in b.legal_moves:
            break
        san = b.san(mv)
        b.push(mv)
        out.append({"san": san, "uci": mv.uci(), "fen": b.fen()})
    return out


async def analyse_position(engine, board: chess.Board) -> dict:
    if board.is_checkmate():
        # side to move is mated
        return {"score": {"cp": -10000 if board.turn else 10000, "mated": True},
                "best": None, "pv": [], "second": None, "terminal": "mate"}
    if board.is_stalemate() or board.is_insufficient_material():
        return {"score": {"cp": 0}, "best": None, "pv": [], "second": None, "terminal": "draw"}
    legal = board.legal_moves.count()
    infos = await engine.analyse(board, chess.engine.Limit(depth=DEPTH), multipv=min(2, legal))
    top = infos[0]
    res = {
        "score": score_json(top["score"]),
        "best": top["pv"][0].uci() if top.get("pv") else None,
        "pv": pv_json(board, top.get("pv", [])),
        "second": score_json(infos[1]["score"]) if len(infos) > 1 else None,
        "legal": legal,
        "depth": top.get("depth"),
    }
    return res


# ── Classification ──────────────────────────────────────────────────────────
def attackers_value(board, square, colour):
    return sorted(VALUES[board.piece_type_at(s)] or 100 for s in board.attackers(colour, square))


def hanging_pieces(board: chess.Board, colour: bool) -> dict:
    """Pieces of `colour` (non-pawn, non-king) that the opponent could win."""
    res = {}
    for sq, piece in board.piece_map().items():
        if piece.color != colour or piece.piece_type in (chess.PAWN, chess.KING):
            continue
        att = attackers_value(board, sq, not colour)
        if not att:
            continue
        defended = bool(board.attackers(colour, sq))
        if att[0] < VALUES[piece.piece_type] or not defended:
            res[sq] = VALUES[piece.piece_type]
    return res


def is_sacrifice(board_before: chess.Board, move: chess.Move) -> bool:
    mover = board_before.turn
    captured = board_before.piece_at(move.to_square)
    captured_val = VALUES[captured.piece_type] if captured else (1 if board_before.is_en_passant(move) else 0)
    before = hanging_pieces(board_before, mover)
    after_board = board_before.copy(stack=False)
    after_board.push(move)
    if after_board.is_checkmate():
        return False
    after = hanging_pieces(after_board, mover)
    new = [v for sq, v in after.items() if sq not in before or (sq == move.to_square)]
    return any(v > captured_val + 1 for v in new) if new else False


def classify(prev, cur, board_before, move, ply_info, prev_class):
    """prev/cur: analyses of positions before/after the move."""
    mover = board_before.turn
    sign = 1 if mover == chess.WHITE else -1
    best_cp = white_cp(prev["score"]) * sign
    after_cp = white_cp(cur["score"]) * sign
    wp_before = win_pct(best_cp)
    wp_after = win_pct(after_cp)
    is_best = prev.get("best") == move.uci()
    if is_best:
        wp_after = max(wp_after, wp_before)  # same move, depth noise
    loss = max(0.0, wp_before - wp_after)
    acc = move_accuracy(wp_before, wp_after)

    if ply_info.get("book"):
        return "book", loss, acc, wp_before, wp_after
    if is_best or loss < 0.5:
        cls = "best"
    elif loss < 2:
        cls = "excellent"
    elif loss < 5:
        cls = "good"
    elif loss < 10:
        cls = "inaccuracy"
    elif loss < 20:
        cls = "mistake"
    else:
        cls = "blunder"

    # Mate missed / mate allowed are always serious
    if "mate" in prev["score"] and white_cp(prev["score"]) * sign > 0 and not (
        "mate" in cur["score"] and white_cp(cur["score"]) * sign > 0) and cls in ("good", "excellent", "inaccuracy"):
        cls = "mistake" if after_cp > 300 else "blunder"

    if cls in ("best", "excellent"):
        forced_mate = "mate" in cur["score"] and white_cp(cur["score"]) * sign > 0
        if (wp_before < 97 or forced_mate) and wp_after >= 45 and is_sacrifice(board_before, move):
            return "brilliant", loss, acc, wp_before, wp_after
        if prev.get("second") is not None and prev.get("legal", 2) > 1:
            second_wp = win_pct(white_cp(prev["second"]) * sign)
            last = ply_info.get("last_move")
            recapture = last is not None and board_before.is_capture(move) and last.to_square == move.to_square
            # only move that keeps the result (obvious recaptures excluded)
            if wp_before - second_wp >= 18 and wp_before < 97 and not recapture:
                return "great", loss, acc, wp_before, wp_after

    if cls in ("mistake", "blunder", "inaccuracy") and prev_class in ("mistake", "blunder") and wp_before >= 60 and loss >= 10:
        cls = "miss"
    return cls, loss, acc, wp_before, wp_after


# ── PGN parsing ─────────────────────────────────────────────────────────────
def parse_pgn(text: str):
    text = text.strip()
    if not text:
        raise HTTPException(400, "PGN vide")
    if len(text.encode()) > MAX_PGN_BYTES:
        raise HTTPException(413, "PGN trop gros")
    game = chess.pgn.read_game(io.StringIO(text))
    if game is None:
        raise HTTPException(400, "PGN illisible")
    if game.errors:
        raise HTTPException(400, f"PGN invalide : {game.errors[0]}")
    board = game.board()
    start_fen = board.fen()
    moves = []
    for mv in game.mainline_moves():
        san = board.san(mv)
        colour = "w" if board.turn else "b"
        num = board.fullmove_number
        board.push(mv)
        moves.append({"san": san, "uci": mv.uci(), "fen": board.fen(), "color": colour,
                      "num": num, "check": board.is_check()})
    if not moves:
        raise HTTPException(400, "Aucun coup dans ce PGN")
    if len(moves) > MAX_PLIES:
        raise HTTPException(413, f"Partie trop longue (> {MAX_PLIES} demi-coups)")
    headers = {k: v for k, v in game.headers.items() if v and v != "?"}
    return game, start_fen, moves, headers


# ── Routes ──────────────────────────────────────────────────────────────────
@app.get("/healthz")
async def healthz():
    return {"ok": True}


@app.get("/api/pieces")
async def pieces():
    return JSONResponse(chess.svg.PIECES, headers={"Cache-Control": "public, max-age=86400"})


@app.post("/api/analyze")
async def analyze(request: Request):
    global waiting
    body = await request.json()
    game, start_fen, moves, headers = parse_pgn(body.get("pgn", ""))

    async def stream():
        global waiting
        yield json.dumps({"type": "start", "startFen": start_fen, "moves": moves, "headers": headers,
                          "total": len(moves) + 1}) + "\n"
        waiting += 1
        try:
            if sem.locked():
                yield json.dumps({"type": "queued", "ahead": waiting - 1}) + "\n"
            async with sem:
                waiting -= 1
                _, engine = await chess.engine.popen_uci(STOCKFISH)
                try:
                    await engine.configure({"Threads": THREADS, "Hash": HASH_MB})
                    board = chess.Board(start_fen)
                    boards = [board.copy()]
                    for m in moves:
                        board.push_uci(m["uci"])
                        boards.append(board.copy())
                    analyses = []
                    for i, b in enumerate(boards):
                        if await request.is_disconnected():
                            return
                        a = await analyse_position(engine, b)
                        analyses.append(a)
                        yield json.dumps({"type": "progress", "done": i + 1, "total": len(boards),
                                          "score": a["score"]}) + "\n"
                finally:
                    await engine.quit()
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            yield json.dumps({"type": "error", "message": f"Erreur moteur : {e}"}) + "\n"
            return

        # Book detection + opening name
        opening = headers.get("Opening")
        in_book = start_fen == chess.STARTING_FEN
        b = chess.Board(start_fen)
        for i, m in enumerate(moves):
            b.push_uci(m["uci"])
            name = BOOK.get(b.epd())
            if in_book and name:
                m["book"] = True
                opening = name if not headers.get("Opening") else opening
            else:
                in_book = False
                m["book"] = False

        results = []
        prev_class = None
        move_accs = []
        counts = {c: {} for c in ("w", "b")}
        b = chess.Board(start_fen)
        last = None
        for i, m in enumerate(moves):
            mv = chess.Move.from_uci(m["uci"])
            cls, loss, acc, wpb, wpa = classify(analyses[i], analyses[i + 1], b, mv,
                                                {"book": m["book"], "last_move": last}, prev_class)
            b.push(mv)
            last = mv
            move_accs.append((m["color"] == "w", acc))
            counts[m["color"]][cls] = counts[m["color"]].get(cls, 0) + 1
            prev_class = cls
            best_san = None
            if analyses[i].get("pv"):
                best_san = analyses[i]["pv"][0]["san"]
            results.append({"class": cls, "loss": round(loss, 1), "accuracy": round(acc, 1),
                            "bestSan": best_san, "bestUci": analyses[i].get("best")})

        wps_white = [win_pct(white_cp(a["score"])) for a in analyses]
        acc = game_accuracy(wps_white, move_accs)
        positions = [{"score": a["score"], "pv": a["pv"], "best": a.get("best"),
                      "terminal": a.get("terminal")} for a in analyses]
        yield json.dumps({"type": "result", "positions": positions, "moves": results,
                          "accuracy": acc, "counts": counts, "opening": opening,
                          "depth": DEPTH}) + "\n"

    return StreamingResponse(stream(), media_type="application/x-ndjson",
                             headers={"X-Accel-Buffering": "no", "Cache-Control": "no-cache"})


# ── Import from chess.com / lichess (public APIs, no auth) ──────────────────
USER_RE = re.compile(r"^[A-Za-z0-9_-]{2,30}$")
UA = {"User-Agent": "self-hosted-chess-analyzer/1.0"}
MAX_GAMES = 40


def _lichess_result(winner, colour):
    if winner is None:
        return "draw"
    return "win" if winner == colour else "loss"


def player_name(p):
    if (p.get("user") or {}).get("name"):
        return p["user"]["name"]
    if "aiLevel" in p:
        return f"Stockfish niveau {p['aiLevel']}"
    return "Anonyme"


async def fetch_lichess(client, user):
    r = await client.get(f"https://lichess.org/api/games/user/{user}",
                         params={"max": MAX_GAMES, "pgnInJson": "true", "opening": "true", "moves": "true"},
                         headers={**UA, "Accept": "application/x-ndjson"})
    if r.status_code == 404:
        raise HTTPException(404, "Utilisateur lichess introuvable")
    r.raise_for_status()
    games = []
    for line in r.text.splitlines():
        if not line.strip():
            continue
        g = json.loads(line)
        if g.get("variant", "standard") not in ("standard", "fromPosition") or not g.get("moves"):
            continue
        pl = g.get("players", {})
        w, b = pl.get("white", {}), pl.get("black", {})
        games.append({
            "id": g["id"], "url": f"https://lichess.org/{g['id']}",
            "white": player_name(w), "whiteElo": w.get("rating"),
            "black": player_name(b), "blackElo": b.get("rating"),
            "winner": g.get("winner"), "status": g.get("status"),
            "end": (g.get("lastMoveAt") or g.get("createdAt") or 0) // 1000,
            "timeClass": g.get("speed"), "opening": (g.get("opening") or {}).get("name"),
            "pgn": g.get("pgn"),
        })
    return games


CC_DRAW = {"agreed", "repetition", "stalemate", "insufficient", "50move", "timevsinsufficient"}


async def fetch_chesscom(client, user):
    r = await client.get(f"https://api.chess.com/pub/player/{user.lower()}/games/archives", headers=UA)
    if r.status_code in (404, 410):
        raise HTTPException(404, "Utilisateur chess.com introuvable")
    r.raise_for_status()
    archives = r.json().get("archives", [])[::-1]
    games = []
    for url in archives[:3]:
        rr = await client.get(url, headers=UA)
        rr.raise_for_status()
        for g in rr.json().get("games", [])[::-1]:
            if g.get("rules") != "chess" or not g.get("pgn"):
                continue
            w, b = g.get("white", {}), g.get("black", {})
            winner = "white" if w.get("result") == "win" else "black" if b.get("result") == "win" else None
            m = re.search(r'\[ECOUrl "[^"]*/openings/([^"]+)"\]', g["pgn"])
            opening = re.split(r"\.\.\.|\s\d+\.", m.group(1).replace("-", " "))[0].strip() if m else None
            games.append({
                "id": g.get("uuid") or g.get("url"), "url": g.get("url"),
                "white": w.get("username"), "whiteElo": w.get("rating"),
                "black": b.get("username"), "blackElo": b.get("rating"),
                "winner": winner, "status": w.get("result") if winner != "white" else b.get("result"),
                "end": g.get("end_time"), "timeClass": g.get("time_class"), "opening": opening,
                "pgn": g["pgn"],
            })
            if len(games) >= MAX_GAMES:
                return games
    return games


@app.get("/api/games")
async def games(site: str, user: str):
    user = user.strip()
    if not USER_RE.match(user):
        raise HTTPException(400, "Nom d'utilisateur invalide")
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
            if site == "lichess":
                out = await fetch_lichess(client, user)
            elif site == "chesscom":
                out = await fetch_chesscom(client, user)
            else:
                raise HTTPException(400, "Site inconnu")
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Erreur en contactant {site} : {e}") from e
    return {"games": out}


app.mount("/static", StaticFiles(directory=os.path.join(BASE, "static")), name="static")


@app.get("/")
async def index():
    return FileResponse(os.path.join(BASE, "static", "index.html"))
