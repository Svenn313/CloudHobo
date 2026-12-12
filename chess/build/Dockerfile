FROM python:3.13-slim-trixie

# Stockfish 17 (Debian trixie)
RUN apt-get update \
 && apt-get install -y --no-install-recommends stockfish curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Livre d'ouvertures lichess (CC0) : noms d'ouverture + coups "théorie"
RUN mkdir -p /app/openings && for f in a b c d e; do \
      curl -fsSL "https://raw.githubusercontent.com/lichess-org/chess-openings/master/$f.tsv" -o /app/openings/$f.tsv || true; \
    done

COPY app/ /app/

RUN useradd -r -u 10001 chess
USER chess

ENV STOCKFISH_PATH=/usr/games/stockfish PYTHONUNBUFFERED=1
EXPOSE 8000
HEALTHCHECK --interval=60s --timeout=5s CMD curl -fs http://127.0.0.1:8000/healthz || exit 1
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips=*"]
