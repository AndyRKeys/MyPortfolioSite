# Infrastructure Overview

_Last updated: 2026-12-21 — checked against the live server_

This document describes the host-level infrastructure for MyPortfolioSite on Ubuntu Server and points to environment-specific guides.

The same physical server hosts both environments:

- **Dev environment** — `dev` branch, LAN-only, HTTPS on port 3001. Let's Encrypt certificate through DNS-01 with acme-dns, falling back to self-signed (see `DEV_ENVIRONMENT.md`, #626).
- **Prod environment** — `main` branch, public site, HTTPS on the configured domain (see `PROD_ENVIRONMENT.md`).

Docker is installed via the official Docker CE apt packages on the server. Docker via snap is **not** supported; see `DOCKER_MIGRATION.md` for the (historical) migration story.

A separate Raspberry Pi running Home Assistant OS (HAOS) provides host-level **health monitoring** for the Ubuntu server via the Glances integration (see [Server health monitoring](#server-health-monitoring-with-home-assistant)).

---

## Hardware and host OS

- **Device:** Old gaming PC running headless Ubuntu Server LTS
- **OS:** Ubuntu 26.04.1 LTS
- **Hostname:** `<server-hostname>`
- **User:** `<username>` (non-root user with sudo access)
- **Storage:** 1 TB internal SSD (migrated from a 37.3 GB SSD in 2026-07; see `docs/archive/2026-07-12-ssd-migration-design.md`)
- **Network:** Dynamic IP with DDNS (ddclient updates DNS every 5 minutes)
- **GPU:** NVIDIA GeForce GTX 970, 4 GB VRAM, driver 580.196.07 (`nvidia-driver-580-server`), CUDA 13.0 (driver-reported; Ollama's bundled `cuda_v13` libs don't include this card's compute capability 5.2, so it auto-selects its `cuda_v12`-compatible libraries instead — this is expected, not an error, see `docker logs ollama`)

---

## Local LLM inference (Ollama)

> **Status (2026-12-24): running.** An NVIDIA driver update on 2026-12-18 left the container unable to start (`/run/nvidia-persistenced/socket: no such file or directory`), and it later disappeared — most likely deleted by the dev rollback's old `docker system prune -f` (#650, now limited to the dev Compose project). It was recreated on 2026-12-24 from the surviving image and `ollama` volume. Every deploy now checks it (`ensure_ollama`, #651, below).

Ollama runs as a standalone Docker container (not part of the portfolio Compose stacks), shared by prod and dev. Its API is published on loopback (`http://localhost:11434`, for the host) and on the docker0 bridge address `172.17.0.1` (for the backend containers, through `host.docker.internal`), **never on all interfaces**, so it can't be reached from the LAN (#649, #650).

**One source for its settings:** `scripts/config/ollama.sh` holds the container name, pinned image (`ollama/ollama:0.31.2`), volume and port bindings. The deploy's `ensure_ollama` and `scripts/ops/migration-restore.sh` read it; the command in step 7 below is the same. Change a value there, not in the scripts.

### Container

```bash
docker ps --filter name=ollama
# ollama   ollama/ollama:latest   Up X days   127.0.0.1:11434->11434/tcp, 172.17.0.1:11434->11434/tcp
```

The container recreated on 2026-12-24 was started from `ollama/ollama:latest` (which is 0.31.2), so `docker ps` shows `:latest` until it is next recreated; after that it shows the pinned `ollama/ollama:0.31.2`. Both are the same image (`509fdf54e23b`).

**One-time rollout step (#651):** deploys never pull, so the pinned tag must exist on the host before a deploy can recreate a missing container. Give the image already there the pinned tag (this doesn't touch the running container):

```bash
docker tag ollama/ollama:latest ollama/ollama:0.31.2
docker image ls ollama/ollama   # latest and 0.31.2, same IMAGE ID
```

Until then, a deploy that finds the container **missing** logs `[deploy:ollama] status=failed reason=image-missing` with the fix instead of recreating it. The running, stopped and bindings checks don't need the tag.

### Kept running by every deploy (#651)

After `docker compose up`, every dev and prod deploy runs `ensure_ollama` (`scripts/deploy/deploy-lib-docker.sh`). No sudo is needed; the deploy user is in the `docker` group.

| Ollama is… | The deploy… | Log line |
|---|---|---|
| running | checks `GET /api/version` on loopback, and warns if the port is published on anything other than `127.0.0.1` / `172.17.0.1` (with the recreate command) | `[deploy:ollama] status=ok version=…` (`[deploy:ollama-bindings] status=warn bad=…`) |
| stopped (`exited`, `created`) | `docker start ollama` | `status=started` |
| missing | recreates it with the settings above (`--pull never`; the `ollama` volume keeps the models, so nothing is re-downloaded) | `status=recreated` |
| missing, and the pinned image isn't on the host | nothing; prints `docker pull <image> && docker run …` | `status=failed reason=image-missing` |
| failing on the GPU (driver/persistenced not ready) | nothing more; a deploy can't reboot. Prints the last `.State.Error` | `status=failed reason=gpu` |
| restarting / paused | leaves it alone and prints the last error | `status=failed reason=state-…` |

It is **warning only**: never fatal and never a rollback, because the site works without Ollama (AI drafts fall back to the Anthropic API). It never pulls an image. Set `OLLAMA_ENSURE=0` in the deploy's environment (or `.env`) to turn it off, e.g. on a host without Ollama.

### Updating Ollama (deliberate, never by a deploy)

```bash
docker pull ollama/ollama:<new tag>
# edit OLLAMA_IMAGE in scripts/config/ollama.sh (PR to dev, like any change), then on the server:
docker rm -f ollama
docker run -d --name ollama --restart always --gpus all \
  -p 127.0.0.1:11434:11434 -p 172.17.0.1:11434:11434 \
  -v ollama:/root/.ollama ollama/ollama:<new tag>
```

Until the new tag is merged, a deploy treats the running container as fine (it only checks it runs and answers); it recreates from the pinned tag only if the container is missing.

GPU access is granted via Docker device requests (`--gpus all` or equivalent). Confirmed working in 2026-07: `ollama ps` reports `100% GPU` for a loaded model, and `nvidia-smi` shows utilization/VRAM rise during inference.

### GPU driver + Docker passthrough setup (from scratch)

This is the full sequence needed on a fresh install (e.g. after the 2026-07 SSD migration, where the driver had to be reinstalled) to get `--gpus all` working. `nvidia-smi` existing is **not** sufficient on its own — Docker also needs the container toolkit wired in separately, and each step fails in a way that doesn't obviously point at the next one.

```bash
# 1. Driver + DKMS + utils (nvidia-smi comes from nvidia-utils, not the headless/no-dkms package)
sudo apt install dkms nvidia-driver-580-server nvidia-utils-580-server

# 2. Reboot — required for the kernel module to load. If Secure Boot is enabled,
#    this triggers an MOK enrollment screen at boot (accept it, set a temp
#    password, confirm again on the *next* boot) or the signed module won't load.
sudo reboot

# 3. Verify the driver loaded
nvidia-smi   # should list the card; if "command not found" or no devices, the DKMS
             # build or MOK enrollment didn't complete — check `dkms status`

# 4. nvidia-container-toolkit is NOT in Ubuntu's default apt repos — add NVIDIA's own repo first,
#    or `apt install nvidia-container-toolkit` fails with "Unable to locate package"
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
  | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
  | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
  | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
sudo apt update
sudo apt install nvidia-container-toolkit

# 5. Register the nvidia runtime with Docker and restart the daemon — without this,
#    `docker run --gpus all` fails with a misleading "AMD CDI spec not found" error
#    even on an NVIDIA-only box, because Docker falls through to a CDI code path
#    with no vendor spec registered at all.
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker   # existing --restart always containers resume automatically

# 6. Confirm the runtime registered
docker info | grep -i runtime   # should list "nvidia" alongside "runc"

# 7. (Re)start Ollama with GPU access. Settings from scripts/config/ollama.sh:
#    loopback + docker0 bindings only, never a bare 11434:11434 (all interfaces).
docker rm -f ollama 2>/dev/null
docker run -d --name ollama --restart always --gpus all \
  -p 127.0.0.1:11434:11434 -p 172.17.0.1:11434:11434 \
  -v ollama:/root/.ollama ollama/ollama:0.31.2
docker exec ollama ollama ps   # PROCESSOR column should show "100% GPU" once a model is loaded
```

### Installed models (as of 2026-07)

| Model | Size | Notes |
|-------|------|-------|
| `tinyllama:latest` | 637 MB | Fits fully in 4 GB VRAM |
| `llama3.1:8b` | 4.9 GB | Exceeds VRAM; runs on CPU (slow) |

The GTX 970 has 4 GB VRAM. Models ≤ ~3.5 GB quantised run on the GPU; larger models fall back to CPU.

### API

```bash
# List models
curl http://localhost:11434/api/tags

# Run inference
curl http://localhost:11434/api/generate -d '{"model":"tinyllama","prompt":"Hello","stream":false}'
```

### Adding models

```bash
docker exec ollama ollama pull <model>   # e.g. ollama pull phi3:mini
docker exec ollama ollama list
```

### Useful GPU-sizing guide (Q4_K_M quantisation)

| Model size | Quantised (~4-bit) | Fits in 4 GB VRAM? |
|------------|--------------------|--------------------|
| 1B–3B | < 2 GB | ✅ yes |
| 7B | ~4.1 GB | ⚠️ marginal (may offload) |
| 8B | ~4.9 GB | ❌ CPU only |
| 13B+ | 7 GB+ | ❌ CPU only |

Good GPU-native choices for the 970: `tinyllama`, `phi3:mini` (3.8B), `qwen2:1.5b`, `gemma2:2b`.

---

## Directory layout (shared)

On the server, both environments live under the same home directory:

```bash
/home/<username>/
├── MyPortfolioSite/          ← main branch (production)
│   ├── backend/
│   ├── resources/
│   ├── docs/
│   ├── scripts/
│   │   ├── config/           ← nginx config templates
│   │   ├── deploy/           ← deploy scripts (dev/prod/server-setup)
│   │   ├── ops/
│   │   └── backup/
│   ├── docker-compose.yml          ← server compose (dev and prod)
│   ├── docker-compose.local.yml    ← local dev compose
│   └── .env                  ← production env vars (never committed)
└── MyPortfolioSite-dev/      ← dev branch (LAN dev environment)
    ├── docker-compose.yml
    └── .env                  ← dev env vars (from .env.dev-server.example)

~/backups/                    ← DB and uploads backups (local rotation), plus any manual archives
/etc/letsencrypt/             ← SSL certs (managed by certbot on host)
```

For per-environment details, see:

- `DEV_ENVIRONMENT.md` — dev compose, ports, dev env vars, dev deploy.
- `PROD_ENVIRONMENT.md` — prod compose, domain/SSL specifics, prod deploy.

---

## Disk encryption and Dropbear unlock

The server uses **LUKS full-disk encryption** with **Dropbear SSH** in the initramfs so it can be unlocked remotely after reboots.

### How disk unlock works

1. On boot, the encrypted root filesystem is locked.
2. A minimal Dropbear SSH server listens on port 2222.
3. You SSH in as root and run `cryptroot-unlock`.
4. Enter the disk encryption passphrase.
5. The system decrypts the disk and boots the main OS.
6. Normal SSH on port 22 becomes available.

### Remote unlock procedure

From another machine:

```powershell
# Connect to Dropbear on port 2222
ssh -p 2222 root@<server-hostname>

# In the Dropbear shell, type (do NOT copy-paste):
cryptroot-unlock
# Enter disk encryption passphrase manually

# Wait 10–15 seconds for boot, then deploy normally
.\scripts\deploy\prod-deploy.ps1
```

The disk encryption passphrase is **not** stored in the repo or `.env`; keep it in a secure password manager.

**How to tell the server is waiting for the unlock:** it answers ping and port 2222 is open, but port 22 (SSH), 80 and 443 refuse connections. From Windows: `Test-NetConnection ak-home-server -Port 2222`. A reboot by `scripts/ops/server-update.ps1` ends here every time. After the unlock, Docker brings prod and dev back, and the Claude Code session starts again if it is installed (`docs/RUNBOOK.md` §9).

---

## Backup strategy (shared)

Backups are managed via scripts under `scripts/backup/` and cron.

### Local backups

- **Script:** `scripts/backup/db-backup.sh`
- **Cron:** `0 2 * * * /home/<username>/MyPortfolioSite/scripts/backup/db-backup.sh >> /home/<username>/backup.log 2>&1`
- **Runs as:** the deploy user, not root (via `crontab -e`, no sudo). An earlier root crontab entry used `~/MyPortfolioSite/...`, which resolves to `/root/MyPortfolioSite` for root's own crontab — that path never existed, so the entry was silently dead. Use an absolute path under the deploy user's crontab instead.

Each run:

1. Dumps the production database via `docker compose exec postgres` and gzips it to `~/backups/prod/portfolio-YYYYMMDD-HHmmss.sql.gz`.
2. Archives the uploads volume from inside the `backend` container to `~/backups/prod/uploads-YYYYMMDD-HHmmss.tar.gz`. Archives made before release 2026-12-21 are empty (#592).
3. Prunes local backups older than 7 days, always keeping the latest three of each type, unless this run failed. Failures log `[db-backup] ERROR` and exit 1.
4. Triggers offsite sync (if configured).

### Offsite backups (Backblaze B2 via rclone) — not configured

- **Script:** `scripts/backup/offsite-sync.sh`.
- **Triggered by:** `db-backup.sh` (non-blocking).

Configure with:

```bash
rclone config  # add remote named 'b2', type: b2
# Set RCLONE_REMOTE=b2 and RCLONE_BUCKET=portfolio-backups in .env
```

Then:

- DB dumps → `b2:portfolio-backups/db/` (last 30 days).
- Uploads archives → `b2:portfolio-backups/uploads/` (last 30 days, each a full copy).

### Restore from backup

```bash
ls -lht ~/backups/prod/*.sql.gz
bash ~/MyPortfolioSite/scripts/backup/db-restore.sh \
  ~/backups/prod/portfolio-YYYYMMDD-HHmmss.sql.gz
```

Full steps, including uploads: [BACKUP.md](./BACKUP.md).

---

## Server health monitoring with Home Assistant

> **Status:** Glances is installed on `ak-home-server` and the Home Assistant Glances integration is connected. From 2026-12-20 to 2026-12-25 the service crash-looped after the upgrade to Glances 4.x (#668), so there are no metrics for that period. The dashboard and automation alerts below are **not yet configured** — see #370 to track completion.

A separate Raspberry Pi running Home Assistant OS (HAOS) monitors `ak-home-server` using the **Glances** integration. When fully configured this will provide a lightweight health dashboard (CPU, memory, disk, uptime, Docker load) and basic alerts when the host goes offline or reboots unexpectedly.

There is no cron health monitor on the server. The old `scripts/monitoring/monitor.sh` targeted PM2 and host `postgresql`/`nginx` units, was never installed here, and was removed in #671. On-site, the admin **Stats** page shows server CPU, memory, swap, disk and storage, and whether the containers and scheduled jobs last ran and worked (#534, #606). Docker's restart policy restarts a crashed container, and the deploy and `server-update.ps1` container checks catch one that stays down (#651).

### Glances on ak-home-server

On the Ubuntu server, install Glances and configure the systemd service via the helper script in this repo:

```bash
cd ~/MyPortfolioSite
sudo apt update
sudo apt install glances
sudo bash scripts/ops/setup-glances-monitoring.sh
```

This script:

- Detects the `glances` binary on the host.
- Writes `/etc/systemd/system/glances.service` with `glances -w --disable-webui`: the REST API on port 61208, without the browser UI. Ubuntu's Glances 4.x package leaves out the built web UI, and plain `glances -w` crashes at startup with `Directory '…/glances/outputs/static/public' does not exist` (#668). Home Assistant only uses the API.
- Reloads systemd, enables the service, and restarts it so it runs at boot.
- Waits 10 seconds, then checks that the service is still `active` and `http://localhost:61208/api/4/status` answers 200. It prints `[setup-glances-monitoring] check status=ok …`, or exits 1 with `check status=failed reason=not-active|api …` and the last journal lines.

**If Home Assistant shows the Glances sensors as unavailable:** `systemctl status glances` on the server. A climbing `restart counter` means a crash loop: `journalctl -u glances -n 30 --no-pager` shows why. Re-run the script above, then reload the integration in Home Assistant.

Once this is done, the Glances API should be reachable on `http://<ak-home-server-ip>:61208/api/4/` from the HAOS Pi. There is no web page at `/`.

### Home Assistant integration

On the HAOS Raspberry Pi:

1. Add the Glances integration (Settings → Devices & services → Add integration → **Glances**).
2. Point it at the Ubuntu server LAN IP and Glances port (e.g. `http://ak-home-server:61208`).
3. Confirm that sensors for CPU, memory, disk usage, and uptime appear (for example: `sensor.ak_home_server_cpu_use_percent`, `sensor.ak_home_server_memory_use_percent`, `sensor.ak_home_server_uptime`).

**Not yet done (#370):** Create a dedicated **Server Health** dashboard in Home Assistant with:

- An entities card for key metrics (CPU, memory, disk, uptime, Docker container count where available).
- A history-graph card for CPU and memory over 24 hours.
- Optional gauge(s) for temperature if exposed by Glances.

### Example Home Assistant automations

> **Not yet configured (#370).** These examples live in Home Assistant’s `automations.yaml`, not in this repo, and serve as the spec for what needs to be set up.

**Alert if ak-home-server is offline for 5+ minutes:**

```yaml
alias: "ak-home-server offline alert"
mode: single
trigger:
  - platform: state
    entity_id: sensor.ak_home_server_uptime
    to: "unavailable"
    for: "00:05:00"  # offline for 5 minutes
condition: []
action:
  - service: notify.mobile_app_your_phone  # replace with your notifier
    data:
      title: "ak-home-server offline"
      message: "Glances sensors are unavailable. The server might be down or unreachable."
```

**Alert on unexpected reboot (uptime reset):**

```yaml
alias: "ak-home-server rebooted"
mode: single
trigger:
  - platform: numeric_state
    entity_id: sensor.ak_home_server_uptime
    below: 600  # uptime less than 10 minutes
condition: []
action:
  - service: notify.mobile_app_your_phone
    data:
      title: "ak-home-server rebooted"
      message: "ak-home-server uptime just reset. Check PSU and Docker stack if this was not planned."
```

These automations are a complement to (not a replacement for) investigating the suspected PSU issue in #323.

---

## Generic troubleshooting

These checks apply regardless of environment:

- **Docker/compose status:**

  ```bash
  docker ps
  # Prod (from ~/MyPortfolioSite):
  docker compose ps
  # Dev (from ~/MyPortfolioSite-dev):
  docker compose ps
  ```

- **Logs:**

  ```bash
  # Prod (from ~/MyPortfolioSite):
  docker compose logs --tail=50 backend
  docker compose logs --tail=50 nginx
  # Dev (from ~/MyPortfolioSite-dev):
  docker compose logs --tail=50 backend
  ```

- **Port usage:**

  ```bash
  sudo lsof -i :80 -i :443 -i :3001
  ```

- **Disk space:**

  ```bash
  df -h
  docker system df                 # what images, containers, volumes and build cache use
  docker image prune -f            # dangling images only
  docker builder prune -f          # build cache only
  docker volume ls
  # Never `docker system prune` or `docker container prune` on this host: they
  # delete EVERY stopped container, e.g. ollama waiting for a GPU fix (#650).
  ```

For more detailed, environment-specific troubleshooting, see:

- `DEV_ENVIRONMENT.md` (dev health, UFW, WebAuthn on LAN).
- `PROD_ENVIRONMENT.md` (nginx/SSL, prod DB connection issues).

---

## Supporting documents

- `DEV_ENVIRONMENT.md` — dev environment setup and operations.
- `PROD_ENVIRONMENT.md` — production environment setup and operations.
- `DOCKER_MIGRATION.md` — migrating from snap-based Docker to Docker CE.
- `docs/archive/2026-07-12-ssd-migration-design.md` — 2026-07 OS migration to the 1 TB SSD; `scripts/ops/migration-capture.sh`, `migration-backup.sh`, and `migration-restore.sh` cover pre-migration snapshotting and post-install restore.
- `DEPLOYMENT_LESSONS_LEARNED.md` — lessons from the first production deployment (pre-flight checks, phase-based deploy, troubleshooting patterns).
- `MONITORING.md` (future) — optional dedicated doc for monitoring and alerting patterns once more checks are added.
