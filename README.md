# 🏠 Homelab

Personal self-hosted infrastructure running on Docker.
This repo contains all the configuration files to spin up my services.

## Stack

| Service | Description |
|---|---|
| **Matrix / Synapse** | Self-hosted Matrix homeserver |
| **mautrix-whatsapp** | WhatsApp bridge for Matrix |
| **mautrix-signal** | Signal bridge for Matrix |
| **mautrix-telegram** | Telegram bridge for Matrix |
| **Synapse Admin** | Admin UI for Synapse |
| **Joplin** | Self-hosted note syncing server |
| **Mealie** | Recipe manager & meal planner |
| **Homarr** | Dashboard for all services (home.larlar.fr) |
| **Adminer** | Lightweight web UI for PostgreSQL (db.larlar.fr, LAN only) |
| **Home Assistant** | Home automation |
| **Pihole** | Network-wide ad blocker / DNS |
| **Unbound** | Recursive DNS resolver behind Pihole (no third-party upstream) |
| **PostgreSQL** | Database backend |
| **Postfix** | SMTP Server |
| **PRIM** | Alertes Telegram retards/suppressions trains (API PRIM IDFM) |
| **IBM MQ** | 2 queue managers (QM1, QM2) with web console |
| **Chess analyzer** | Revue de parties PGN avec Stockfish, façon chess.com (chess.larlar.fr) |

## Usage

```bash
# Start everything
docker compose up -d

# Stop everything
docker compose down

# View logs
docker logs -f <container>
```

## Requirements

- Docker & Docker Compose
- A domain with DNS properly configured
- A reverse proxy

## MISC

There is some other container in the docker-compose that are currently inactive
(mostly because I dont use/need them anymore)
