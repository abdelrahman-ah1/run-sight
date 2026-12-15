# Running Code Visualizer on a server

This folder runs the public site on one Ubuntu 24.04 server behind Cloudflare: deploys with no downtime, one-command rollback, an overload switch, and checks before every switch. It takes about an hour the first time.

```
visitor ──HTTPS──> Cloudflare (CDN, DDoS shield, Turnstile)
                       │  Cloudflare Tunnel: the server connects out, so no web port is open
                       v
   server:  cloudflared ──> Caddy ──> app, blue copy   ─┐  one serves; the other takes the next version
                                  └─> app, green copy  ─┘  each run: its own bubblewrap sandbox, no network
```

| File | What it does |
| --- | --- |
| `setup.sh` | One-time server set-up: automatic security updates (kernel included), the kernel setting the sandbox needs, swap, Docker, a firewall that lets in SSH only, SSH with keys only, and the settings files |
| `update.sh` | Deploys: builds the image, starts it on the idle copy, checks it, moves visitors to it, stops the old copy. Also `--rollback`, `--status`, `--settings`, `--fresh` |
| `smoke.py` | The checks `update.sh` runs before any visitor reaches a new copy: the page, its security headers, the terms and privacy pages, a Python and a C++ run, a share link round trip and the `/s/` and `/embed/` pages with their headers (and inside the image the share folder, expiry and sweep), plus the sandbox tests |
| `pause.sh` | The overload switch: pauses C++ runs, Python runs or both, with a message for visitors |
| `compose.yaml` | The containers: two app copies, Caddy and cloudflared, each locked down (no capabilities, read-only, the seccomp profile, memory and process limits) |
| `caddy/Caddyfile` | Caddy: sends visitors to the serving copy, and answers "restarting" if it is down |
| `seccomp.json` | The system calls the app containers may make, written by `make_seccomp.py` |
| `app.env.example`, `tunnel.env.example` | The settings `setup.sh` copies to `/etc/codeviz`; real keys go there, never in the repository |

## What you need

- **A server:** Ubuntu Server 24.04, x86-64. The load test passed 3× the pilot's peak (9 runs a second, half of them C++) on 4 cores; 2 cores handled 1.5× (4.5 runs a second). Each app copy idles at about 400 MB, and both run for about a minute during an update, so take 4 GB of memory, or 1–2 GB with the 4 GB swap file `setup.sh` makes. The [launch plan](../docs/LAUNCH_PLAN.md) compares hosts: Azure for Students is the first choice.
- **A domain on Cloudflare's free plan**, such as the free one from the GitHub Student Pack.
- **An SSH key** on your own computer (`ssh-keygen -t ed25519` makes one).

## 1. Create the server

In the Azure portal: **Virtual machines**, **Create**. Choose image *Ubuntu Server 24.04 LTS (x64)*, the size, the region nearest your visitors that the subscription allows, authentication *SSH public key* (paste your `~/.ssh/id_ed25519.pub`), and inbound port *SSH (22)* only. Any other cloud works the same way: an Ubuntu 24.04 server you reach by SSH, with only port 22 open.

Then sign in: `ssh azureuser@<the server's address>`.

## 2. Set up the server

```sh
sudo git clone https://github.com/abdelrahman-ah1/code-visualizer.git /opt/codeviz
sudo /opt/codeviz/deploy/setup.sh
```

If the repository is private, clone it with a read-only deploy key instead: run `ssh-keygen -t ed25519` on the server, add the `.pub` file under the repository's **Settings, Deploy keys**, and clone `git@github.com:abdelrahman-ah1/code-visualizer.git`.

`setup.sh` explains each step as it goes. It turns SSH passwords off only when your account already signs in with a key, so it cannot lock you out. Reboot if it says an update needs one.

## 3. Bring visitors in through a Cloudflare Tunnel

1. Add your domain to Cloudflare (free plan) and change the nameservers at the registrar to the two Cloudflare shows.
2. In Cloudflare **Zero Trust**: **Networks**, **Tunnels**, **Create a tunnel**, type *Cloudflared*. Name it, choose the *Docker* environment, and copy the token: the long string after `--token`.
3. Put it on the server: `sudo nano /etc/codeviz/tunnel.env`, then `TUNNEL_TOKEN=<the token>`.
4. In the tunnel's settings, add a public hostname (route) for your domain: service type *HTTP*, URL `caddy:8080`.
5. Under the domain's **SSL/TLS**, turn on *Always Use HTTPS*.

The tunnel connects outwards from the server, so no web port is open on it, and the firewall lets in SSH only.

## 4. Turn on the visitor check, and fill in the settings

1. In Cloudflare: **Turnstile**, **Add widget**. Add your domain as the hostname and choose widget mode *Managed*. Copy the site key and the secret key.
2. `sudo nano /etc/codeviz/app.env` and fill in:
   - `CODEVIZ_CONTACT`: an address visitors can reach you at, shown on the terms and privacy pages.
   - `CODEVIZ_TURNSTILE_SITE_KEY` and `CODEVIZ_TURNSTILE_SECRET`: from step 1. Each browser then passes an invisible check before its first run; most visitors never see it.
   - Optional: `CODEVIZ_METRICS_TOKEN` and `CODEVIZ_SENTRY_DSN` (see *Monitoring* below).

`setup.sh` already filled in `CODEVIZ_SECRET`, which signs the visitor cookies. Keep it the same, or every visitor has to pass the check again.

## 5. Deploy

```sh
sudo /opt/codeviz/deploy/update.sh
```

The first build takes 5–15 minutes on a small server. Then `update.sh` starts the app, checks it, and moves visitors to it. Open your domain, then run a Python and a C++ example.

## Everyday work

| To | Run |
| --- | --- |
| Deploy the latest code | `cd /opt/codeviz && sudo deploy/update.sh --pull` |
| Go back to the version before | `sudo deploy/update.sh --rollback` (takes about a minute) |
| See what serves visitors | `sudo deploy/update.sh --status` |
| Apply changed settings | edit `/etc/codeviz/app.env`, then `sudo deploy/update.sh --settings` |
| Pause C++ under heavy load | `sudo deploy/pause.sh cpp` (or `python`, `all`; add a message in quotes); `sudo deploy/pause.sh off` resumes |
| Read the run log | `sudo docker logs --tail 100 codeviz-blue-1` (or `green`): one line per run, with timings and status, never code or addresses |
| Refresh the image's own packages | `sudo deploy/update.sh --fresh` once a month: a rebuild from scratch with the newest Ubuntu packages |

Each update builds while the old copy keeps serving, then checks the new copy before any visitor reaches it. If a check fails, visitors stay on the old copy and the log shows why. The idle copy is the staging server: each new version runs the sandbox tests and a Python and a C++ run there first.

Builds use the server's processors for a few minutes, so deploy at a quiet time. To build elsewhere, push an image to a registry and run `sudo deploy/update.sh --image <name>`.

## Monitoring

- **Uptime:** an uptime check (Honeybadger, from the Student Pack) on `https://<your domain>/api/health` every minute, expecting status 200 and the text `"status":"ok"`. The public body carries nothing about the machine; the sandbox state moved to `https://<your domain>/api/health/detail` with `Authorization: Bearer <CODEVIZ_METRICS_TOKEN>`, which answers `"active":true` while runs are sandboxed, so an external monitor that needs that check uses the token too.
- **Metrics:** set `CODEVIZ_METRICS_TOKEN` (`openssl rand -hex 24` makes one), then point Grafana Cloud's or Datadog's Prometheus scraper at `https://<your domain>/api/metrics` with the header `Authorization: Bearer <token>`. It counts runs by status and language, run time, queue wait, refusals by reason, cache hits and visitor checks. Alert when busy refusals or rate limits keep rising, or when queue wait stays over a few seconds.
- **Errors:** set `CODEVIZ_SENTRY_DSN` to a Sentry project's DSN. Reports keep where the server failed, never what a visitor sent: no code, input, output, cookies or addresses.

## Share links and embeds

- **Storage:** both copies mount the same Docker volume, `codeviz_shares`, at `/var/lib/codeviz/shares` (`CODEVIZ_SHARE_DIR`). A link made before a deploy keeps working after the blue/green switch, a `--rollback`, a container restart or a server reboot. The image makes the folder owned by the app user, and Docker fills a new volume from it.
- **Expiry:** `CODEVIZ_SHARE_DAYS` (default 30). An expired file is deleted when it is read, by the hourly sweep and by the sweep at startup, so a restart removes anything that expired while the server was down. `CODEVIZ_SHARE_QUOTA_MB` (default 512) caps the folder; when it is full, new links get 507 `shares_full` and old links stay until they expire.
- **Pages:** `/s/<id>` is the full read-only replay, marked `noindex` and not frameable. `/embed/<id>` is the small replay page: any site may frame it (no `X-Frame-Options`, `frame-ancestors *`), it loads no analytics scripts and sets no visitor cookie. Every other path stays `X-Frame-Options: DENY` with `frame-ancestors 'none'`.
- **Checks:** `smoke.py` checks the share pages, their headers and the API answer for an unknown id. When the Turnstile check is off, it also makes a share link and reads it back. With `--container` it checks that the share folder is writable, that an expired share is removed on read and that the sweep removes expired files. To check a real link across a switch, make one before `sudo deploy/update.sh`, then open `/s/<id>` and `/embed/<id>` before and after the switch and after a restart: both must still open. With Turnstile on, make the link in a browser.
- **Logs and limits:** creation is limited per browser and per network address (`CODEVIZ_SHARES_PER_VISITOR_HOUR`, `CODEVIZ_SHARES_PER_ADDRESS_HOUR`). The run log and metrics count creates and reads without the trace, the id or the visitor.

## How it is kept safe

- **Two walls around every run.** Each run gets its own bubblewrap sandbox: no network, its own namespaces, time and memory limits, and no namespaces of its own. The sandbox runs inside a container with no capabilities, a read-only file system, a process limit, and a seccomp profile that allows only what bubblewrap and gdb need. The server refuses to start if the sandbox does not work.
- **One trade-off.** The app containers run without AppArmor, and the server allows unprivileged user namespaces (`setup.sh` turns off Ubuntu 24.04's restriction), because bubblewrap needs both. The seccomp profile and `--disable-userns` limit what a run can do with namespaces. A custom AppArmor profile would add another layer; it is not written yet.
- **Nothing open but SSH.** Visitors arrive through the tunnel. Docker publishes the app and Caddy on 127.0.0.1 only, and Docker's own firewall rules do not bypass that.
- **Secrets stay in `/etc/codeviz`**, readable by root only. Programs never see them: a run's environment is a short allowlist, and a test checks it.
- **Patched automatically.** Ubuntu's and Docker's security updates install daily, and the server reboots at 03:00 UTC when a new kernel needs it. The containers start again by themselves.
- **Little kept.** Recordings stay in memory for at most 24 hours. A share link you create stays on the `shares` volume until it expires (30 days by default; deleted when read, by the hourly sweep and at startup). Log lines hold timings and status only (`/privacy` says the same to visitors).

## When something goes wrong

- **A check says the sandbox is not active.** Run `sysctl kernel.apparmor_restrict_unprivileged_userns`; it must print 0. Run `sudo deploy/setup.sh` again if it does not.
- **The build fails with "429 Too Many Requests".** Docker Hub limits downloads per address. Wait an hour, or sign in with `sudo docker login`.
- **The site shows "starting" or "restarting".** Run `sudo deploy/update.sh --status`. If no copy runs, deploy again or roll back.
- **Cloudflare shows a 502 or 1033 error.** The tunnel is down. Run `sudo docker logs codeviz-cloudflared-1`, and check the token and the public hostname (`caddy:8080`).
- **A run says the server is busy.** Runs queued for longer than 20 seconds. Pause C++ for a while (`pause.sh cpp`), or move to a server with more processors.
