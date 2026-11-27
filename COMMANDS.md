# Commands

Run from the project root (`CloveAR\`) in PowerShell unless noted. First-time setup: SETUP.md.

## Run the app

| Command | What it does |
| --- | --- |
| `npm run dev` | Detect this PC's LAN IP → `.env`, replace the HTTPS certificate if it does not cover that IP, build + start the server, print the links, then keep watching: a new Wi-Fi / IP restarts the server for the new address by itself. Ctrl+C stops watching; the server keeps running. |
| `npm run dev:fast` | Same without rebuilding the image (use when only the network changed). |
| `npm run dev -- --once` | Start, then exit (no watching). |
| `npm run dev -- --ip 192.168.1.20` | Use a fixed address instead of detecting one. |
| `npm run dev -- --interval 30` | Check the network every 30 s (default 10). |
| `npm run stop` | Stop the server (`docker compose down`). |
| `npm run logs` | Follow the server logs. |

Links once running:

| | URL |
| --- | --- |
| PC portal | `https://localhost:8443` |
| Phone AR | `https://<PC IP>:8443/ar` (same Wi-Fi; accept the certificate once per new address) |
| Map in AR | `https://<PC IP>:8443/ar?map=<map id>` |
| Live data capture | `https://<PC IP>:8443/ar?map=<map id>&collect=1` |
| Review live data | `https://<PC IP>:8443/maps/<map id>/review` |
| Map editor | `https://<PC IP>:8443/maps/<map id>` |

## Develop

| Command | What it does |
| --- | --- |
| `npm run dev:web` | Web client with hot reload on `https://<PC IP>:5173` (proxies `/api` to the server on 8443). |
| `$env:COMPOSE_BAKE="false"; docker compose up -d --build` | Rebuild and redeploy the server by hand (what `npm run dev` runs). |
| `cd web; npx tsc --noEmit -p .` | Type-check the web client. |
| `cd web; npm run build` | Production build of the web client (the Docker image does this itself). |

## Test

| Command | What it does |
| --- | --- |
| `npm test` | Web tests (vitest): routing, nav guide, scan coverage, geo/visual sync, quad maths. |
| `docker run --rm -v "${PWD}\server:/app/server" -w /app/server --entrypoint python clovear-clovear -m pytest -q tests` | Server tests against your current source (no rebuild needed). |
| `... -m pytest -q tests/test_snaps.py` | One test file (same command, file path at the end). |
| `docker compose run --rm --entrypoint pytest clovear -q tests` | Server tests against the code baked into the image. |

## Object detection (OWLv2 auto-labelling)

Build the experiment image once (about 5 GB, CPU only):

```powershell
docker build -t clovear-exp -f tools/autolabel/Dockerfile.exp .
```

Label every live snap of a map that has no boxes yet (OWLv2 weights, about 600 MB, download on the first run):

```powershell
docker run --rm -m 6g -e HF_HOME=/data/_compare/hf -v "${PWD}\data:/data" -v "${PWD}\server:/app/server" -v "${PWD}\tools:/app/tools" `
  -w /app/server --entrypoint python clovear-exp -u /app/tools/autolabel/owl_autolabel.py <map id>
```

Add `--all` after the map id to relabel every snap; boxes people drew are kept.

Score OWLv2 against the boxes people checked (per-class recall / precision; last number is the score threshold):

```powershell
docker run --rm -m 6g -e HF_HOME=/data/_compare/hf -v "${PWD}\data:/data" -v "${PWD}\server:/app/server" -v "${PWD}\tools:/app/tools" `
  -w /app/server --entrypoint python clovear-exp -u /app/tools/autolabel/owl_eval.py <map id> 0.2
```

Training dataset (checked boxes, YOLO format): editor › Live data › **Dataset**, or `https://<PC IP>:8443/api/maps/<map id>/snaps/export.zip`.

In Git Bash instead of PowerShell: prefix Docker commands with `MSYS_NO_PATHCONV=1` and use `C:/path/to/CloveAR/...` instead of `${PWD}`.

## Server API checks

| Command | What it does |
| --- | --- |
| `curl.exe -k https://localhost:8443/api/health` | Server up? |
| `curl.exe -k https://localhost:8443/api/maps` | List maps (ids for the links above). |
| `curl.exe -k https://localhost:8443/api/maps/<map id>/snaps` | Live snaps of a map, with label counts. |
| `curl.exe -k -X POST https://localhost:8443/api/maps/<map id>/snaps/<snap id>/test` | Run the sync test (visual + depth localization) on one snap. |

## Package for another PC

```powershell
cd ..   # the folder that contains CloveAR
# app: code, tools, models, docs (no node_modules, builds, data, .env, zips)
tar.exe -a -c -f CloveAR_app.zip --exclude "node_modules" --exclude "__pycache__" --exclude ".pytest_cache" --exclude "*.zip" `
  --exclude "CloveAR/web/dist" --exclude "CloveAR/web/public/draco" --exclude "CloveAR/data" --exclude "CloveAR/.env" `
  --exclude "CloveAR/MAP_39L8B74DMXGL_*" CloveAR
# data (optional): database, maps, ads, live snaps (not certificates or experiment scratch)
tar.exe -a -c -f CloveAR_data.zip --exclude "__pycache__" CloveAR/data/clovear.db CloveAR/data/maps CloveAR/data/ads CloveAR/data/sample_two_rooms.glb
```

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Phone: "This site can't be reached" or a certificate error after changing Wi-Fi | `npm run dev` (or keep it running: it handles this). Open the new address it prints. |
| `docker compose` build fails with `--allow=fs.read` | Set `$env:COMPOSE_BAKE="false"` first (`npm run dev` does this). |
| "Docker is not running" | Start Docker Desktop and wait for "Engine running". |
| `request returned 500 Internal Server Error … dockerDesktopLinuxEngine/_ping` | Docker Desktop's engine is stuck (common after a network change or sleep). Taskbar whale › **Restart**. Still stuck: `wsl --shutdown`, then open Docker Desktop. A running `npm run dev` waits and carries on by itself once Docker is back. |
| Phone cannot connect although the address is right | Windows Firewall: allow Docker Desktop Backend on Private networks; phone and PC on the same Wi-Fi (not a guest network). |
| Server does not answer after start | `npm run logs`, or `docker compose logs --tail 50`. |
| Out of memory while processing a big scan | Docker Desktop › Settings › Resources: 8 GB or more. |
