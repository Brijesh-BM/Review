# Putting Revive online

Revive has accounts, so it can be shared safely:
- **Passwords:** hashed with scrypt. Repeated wrong guesses are rate-limited.
- **Privacy:** every user sees only their own videos.
- **Admins** manage users and GPU workers.

Pick one of three ways to make it reachable.

| | Best for | You need |
|---|---|---|
| **A. Rented server + domain** | A permanent public site | A Linux server (2+ CPU, big disk), a domain name |
| **B. Your own PC + Cloudflare Tunnel** | Sharing from home, with no router changes | A free Cloudflare account and a domain on Cloudflare |
| **C. Home network only** | Family on the same Wi-Fi | Nothing extra |

Whichever you choose, the heavy AI work can run on [GPU workers](../gpu-worker/README.md). The web server itself needs little power, but **a lot of disk**: a restored 2-hour 4K movie is about 20–60 GB, and the upload and work files sit next to it while it renders.

---

## A. Rented server with automatic HTTPS (Docker + Caddy)

1. **Get a server.** Any Linux VPS works, e.g. Hetzner, DigitalOcean or OVH.
   - **CPU and memory:** 2+ CPUs and 4 GB RAM are enough when the AI runs on GPU workers.
   - **Disk:** as much as your movies need (see above).
2. **Point your domain at it.** Add a DNS `A` record such as `video.example.com` with the server's IP address.
3. **Install Docker** (`curl -fsSL https://get.docker.com | sh`) and copy the Revive folder to the server.
4. **Configure and start it.** In the Revive folder, run:
   ```bash
   echo "DOMAIN=video.example.com" > .env
   docker compose up -d
   docker compose logs revive        # shows the one-time setup code
   ```
5. **Create the admin account.** Open `https://video.example.com` and enter the **setup code** from the log.
   - The code stops anyone else who finds the site first from claiming the admin account.
   - It's only needed once.

How the pieces fit together:
- **HTTPS certificates:** Caddy fetches and renews them by itself.
- **The data volume** (`revive-data`) holds the accounts, uploads and renders. Back it up: [BETA_CHECKLIST.md](BETA_CHECKLIST.md) has tested commands for backup, restore, updates and going back. Docker puts the folder's name in front, for example `revive4k_revive-data`; `docker volume ls` shows it.
- **Updating:** copy the new files over the old ones, then run `docker compose up -d --build`.

## B. Your own PC through a Cloudflare Tunnel

No port forwarding, and your home IP address stays hidden.

1. **Start Revive behind the tunnel.** Run it as normal, with one extra setting so it trusts Cloudflare's forwarding:
   ```powershell
   $env:TRUST_PROXY = '1'; node server.js
   ```
2. **Install `cloudflared`:** `winget install Cloudflare.cloudflared`
3. **Connect it to your domain:**
   ```powershell
   cloudflared tunnel login
   cloudflared tunnel create revive4k
   cloudflared tunnel route dns revive4k video.example.com
   cloudflared tunnel run --url http://localhost:4000 revive4k
   ```
4. **Create the admin account.** Open `https://video.example.com` and enter the setup code shown in the Revive window.

Cloudflare's free plan accepts uploads up to 100 MB per request:
- **Movies** of any size work, because Revive uploads them in 16 MB pieces.
- **Photos** are sent in one request, so Cloudflare refuses any photo over 100 MB before it reaches Revive, even though Revive itself accepts up to 200 MB. Set `$env:IMAGE_MAX_MB = '95'` before starting Revive, so that people see a clear message instead of a failed upload. The same limit applies to option A if you turn on Cloudflare's proxy (orange cloud) for the domain.

## C. Home network only

Start Revive with `HOST=0.0.0.0`. Others on the same network then open `http://<your-PC-IP>:4000`.

```powershell
$env:HOST = '0.0.0.0'; node server.js
```

This is plain HTTP, so only do it on a network you trust. Anyone connecting from another device needs the one-time setup code to create the first admin.

---

## Using nginx instead of Caddy

Set `TRUST_PROXY=1` and let nginx write these headers. Without the `X-Forwarded-For` line, nginx passes on whatever address a visitor claims to have, which defeats the limit on wrong passwords:

```nginx
location / {
    proxy_pass http://127.0.0.1:4000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 200m;   # photos arrive in one request (IMAGE_MAX_MB)
}
```

Revive uses the last address in `X-Forwarded-For`, the one written by the proxy in front of it. With two proxies in a row (such as Cloudflare in front of nginx), that is the first proxy's address, so visitors share one limit unless the inner proxy is set up to restore the real address (nginx `real_ip`, Caddy `trusted_proxies`).

---

## Security checklist

These are built in:
- **Accounts:** stored in `users.json`, with scrypt password hashes.
- **Sign-in sessions:** a signed, HttpOnly cookie (also marked Secure when served over HTTPS).
- **Session control:** changing a password or removing a user ends their sessions everywhere.
- **Attack protection:**
  - cross-site requests are blocked (SameSite cookies plus an Origin check)
  - strict browser security headers (content security policy, no framing, no MIME sniffing)
- **GPU workers:** encrypted, with the certificate pinned by its fingerprint.
- **Alert links:** only https links to public addresses are allowed (none into your own network).

What you still need to do:
- **Back up** the data folder or volume.
- Give admin rights only to people who need them.
- Keep the operating system, Docker and Node.js updated.

## Settings for a shared server

| Variable | Default | |
|---|---|---|
| `MAX_ACTIVE_JOBS` | `4` | Renders that share the machine at the same time |
| `LOCAL_SLOTS` | `2` | Segments rendering at once on the server itself |
| `TRUST_PROXY` | off | Set to `1` behind Caddy, nginx or Cloudflare |
| `REVIVE_DATA` | `./data` | Where everything is stored |
| `IMAGE_MAX_MB` | `200` | Largest photo. With Docker, set it in `.env`: Caddy then uses the same limit. Use `95` behind Cloudflare (100 MB limit) |

## Testing status

- **Tested on Windows:** the server, accounts, setup code, proxy handling and security headers.
- **Tested with Docker on a Windows PC:** building the image, Caddy with its own `localhost` certificate, an update, going back, and a backup with restore.
- **Not yet tested:** a real server with a public domain and a Let's Encrypt certificate. Start with a short test clip after the first deployment.
