# Next steps

Updated Dec 4, 2026. Steps 1 to 10 (uptime) are done: the site is live on a `Standard_B2ts_v2` VM
(2 vCPUs, 1 GiB, about $14–17 a month with disk and IP, so the credit lasts about 6–7 months). This is everything left before the public launch of **RunSight** at **runsight.tech**, in order.
[deploy/README.md](../deploy/README.md) has the technical background for steps 4 to 8, and
[LAUNCH_PLAN.md](LAUNCH_PLAN.md) explains why each step is needed. Tick each box as you finish it.

Keep every secret (keys, tokens, the DSN) out of the repository and out of chat. They go only in `/etc/codeviz` on
the server.

## 1. Merge the open work

- [x] Merge PR #26 (Gate 1, Phase 2's safety work, the deploy kit, the paper update).

## 2. Claim the free offers

From the GitHub Student Developer Pack:

- [x] **Azure for Students:** $100 of credit with no card, for students aged 18 and over.
  1. Open the offer from the Student Pack page and sign in with your university account.
  2. Confirm your student status when asked.
  3. In the Azure portal (portal.azure.com), search **Subscriptions** and check that *Azure for Students* is listed
     and active.
  4. Search **Cost Management** and note where the remaining credit is shown. Check it once a month.
- [x] **The domain:** runsight.tech, free for a year from .TECH.
- [x] **Better Stack** account (betterstack.com) for uptime checks. Step 10 sets up the check.
- [x] **Sentry** account (sentry.io) for error reports:
  1. Create a project. For the platform choose **FastAPI**, or **Python** if FastAPI is not listed.
  2. Skip or close the install instructions Sentry shows. The app already contains the Sentry code and only needs
     the key.
  3. Open **Settings**, then **Projects**, then your project, then **Client Keys (DSN)**. Copy the DSN (it starts
     with `https://` and contains `ingest.sentry.io`). Keep it somewhere private for step 7.
- [x] **Cloudflare** account on the free plan.

Grafana Cloud's free plan or Datadog Pro for metrics is optional (step 10).

## 3. Put the domain on Cloudflare

- [x] Add runsight.tech to Cloudflare on the free plan.
- [x] At the registrar, replace the nameservers with the two that Cloudflare shows.
- [x] Wait until Cloudflare lists the domain as *Active*.
- [x] In Cloudflare, open runsight.tech, then **SSL/TLS**, then **Edge Certificates**, and turn on
  **Always Use HTTPS**.
- [x] Do not add DNS records by hand. Step 6 creates them. The warnings about missing A, www and MX records can be
  ignored until then.
- [x] Optional, for a contact address: open **Email**, then **Email Routing**, and turn it on. Add a custom address
  such as `support@runsight.tech` that forwards to your own inbox, and confirm the e-mail Cloudflare sends you.
  Cloudflare adds the MX records itself. You can use this address as `CODEVIZ_CONTACT` in step 7.

## 4. Create the server

### 4a. An SSH key on your computer

- [x] Check whether you have one: `ls ~/.ssh/id_ed25519.pub` (on Windows, in PowerShell:
  `ls $HOME\.ssh\id_ed25519.pub`).
- [x] If not, make one with `ssh-keygen -t ed25519`. Press Enter to accept the file name, and choose a passphrase.
- [x] Show the public key with `cat ~/.ssh/id_ed25519.pub` (PowerShell: `cat $HOME\.ssh\id_ed25519.pub`). You will
  paste this one line into Azure. Never share the file without `.pub`.

### 4b. The virtual machine

- [x] In the Azure portal, search **Virtual machines**, then choose **Create**, then **Azure virtual machine**.
- [x] **Basics** tab:
  - Subscription: *Azure for Students*.
  - Resource group: **Create new**, name it `runsight`.
  - Virtual machine name: `runsight`.
  - Region: the nearest one in Europe or the UAE. Azure for Students allows only some regions; if the size or the
    region is refused later, come back and try another region.
  - Availability options: *No infrastructure redundancy required*.
  - Security type: leave the default.
  - Image: *Ubuntu Server 24.04 LTS - x64 Gen2*.
  - Size: **See all sizes**, then pick one with **2 vCPUs and 4 GiB** of memory (for example `Standard_B2s`). In the
    load test, 2 cores handled 1.5× the pilot's peak. Burstable (B-series) sizes slow down when their CPU credit runs
    out; that is fine for the pilot.
    - If the subscription includes free burstable hours for a 1 GiB size (`Standard_B1s`), that size can serve the
      pilot with the 4 GB swap file `setup.sh` makes, but each build is much slower.
  - Authentication type: *SSH public key*. Username: `azureuser`. SSH public key source: *Use existing public key*,
    and paste the line from 4a.
  - Public inbound ports: *Allow selected ports*, and select **SSH (22)** only.
- [x] **Disks** tab: OS disk type *Standard SSD*. Set the size to **64 GiB** if the portal offers it, because the
  app's images and build cache need room.
- [x] **Networking** tab: leave the defaults (a new virtual network, a new public IP, inbound SSH only). Do not open
  ports 80 or 443: visitors reach the server through the Cloudflare Tunnel, not directly.
- [x] **Management** tab: make sure **Auto-shutdown** is off, or the site goes down every night.
- [x] Choose **Review + create**, check the estimated cost, then **Create**. Wait until it says the deployment is
  complete, then **Go to resource** and copy the **Public IP address**.
- [x] Sign in from your computer: `ssh azureuser@<the public IP address>`. Answer `yes` the first time.

## 5. Set up the server

Run these on the server (after `ssh`):

```sh
sudo git clone https://github.com/abdelrahman-ah1/code-visualizer.git /opt/codeviz
sudo /opt/codeviz/deploy/setup.sh
```

- [x] If the repository is private, `git clone` asks for a password. Use a read-only deploy key instead, as in
  deploy/README.md, step 2.
- [x] `setup.sh` installs Docker, turns on the firewall and automatic security updates, adds swap, and creates
  `/etc/codeviz` with the settings files. If it says an update needs a reboot, run `sudo reboot`, wait a minute, and
  sign in again.
- [x] Check the result:
  - `sysctl kernel.apparmor_restrict_unprivileged_userns` prints `= 0`.
  - `sudo ufw status` lists SSH (22) only.
  - Open a **second** terminal and check that `ssh azureuser@<address>` still works before closing the first one.

## 6. Connect the Cloudflare Tunnel

- [x] In Cloudflare, open **Zero Trust** (left menu). The first time, it asks for a team name and the free plan;
  choose the free plan. It may ask for a card for the free plan; nothing is charged.
- [x] Go to **Networks**, then **Tunnels**, then **Create a tunnel**. Choose type *Cloudflared* and name it
  `runsight`.
- [x] On the install page, choose the *Docker* environment. The command shown ends with `--token` and a long string.
  Copy only that string. Do not run the command; the app's own setup runs the tunnel.
- [x] Put the token on the server:

  ```sh
  sudo nano /etc/codeviz/tunnel.env
  ```

  Write one line, `TUNNEL_TOKEN=<the token>`, then save with Ctrl+O, Enter, and leave with Ctrl+X.
- [x] Back in Cloudflare, choose **Next** to reach **Public hostnames** (newer screens call them *Published
  application routes*) and add:
  - Subdomain empty, domain `runsight.tech`, service type **HTTP**, URL `caddy:8080`.
  - Then add a second one: subdomain `www`, domain `runsight.tech`, service type **HTTP**, URL `caddy:8080`.
- [x] Save. Cloudflare now creates the DNS records for `runsight.tech` and `www.runsight.tech` by itself. The tunnel
  shows *Inactive* or *Down* until step 8 starts it.

## 7. Turn on the visitor check, and fill in the settings

- [x] In Cloudflare (main dashboard, not Zero Trust), open **Turnstile**, then **Add widget**:
  - Widget name: `runsight`.
  - Hostnames: add `runsight.tech` and `www.runsight.tech`.
  - Widget mode: **Managed**.
  - Create it, then copy the **Site Key** and the **Secret Key**.
- [x] On the server, run `sudo nano /etc/codeviz/app.env` and fill in:
  - `CODEVIZ_CONTACT`: where visitors can reach you, for example `support@runsight.tech` from step 3. The terms and
    privacy pages show it.
  - `CODEVIZ_TURNSTILE_SITE_KEY` and `CODEVIZ_TURNSTILE_SECRET`: the two keys from Turnstile.
  - `CODEVIZ_METRICS_TOKEN`: run `openssl rand -hex 24` on the server and paste the result. Step 10 uses it.
  - `CODEVIZ_SENTRY_DSN`: the DSN from step 2.
- [x] Leave `CODEVIZ_SECRET` as `setup.sh` made it. If it changes, every visitor has to pass the check again.
- [x] Save and leave nano. Check the file is private: `sudo ls -l /etc/codeviz` shows `-rw-------` for each file.

## 8. Deploy and check the site

```sh
sudo /opt/codeviz/deploy/update.sh
```

- [x] Wait for the first build: 5–15 minutes on a small server. It ends with `Done: ... serves visitors from the blue
  copy`. If the SSH connection drops during the build, sign in again and run the same command; it carries on.
- [x] Run `sudo /opt/codeviz/deploy/update.sh --status`. It should show the blue copy serving, and the check through
  Caddy should pass.
- [x] In Cloudflare Zero Trust, **Networks**, **Tunnels**: the `runsight` tunnel should now show *Healthy*.
- [x] Open `https://runsight.tech` and `https://www.runsight.tech`. Pass the visitor check, then run one Python
  example and one C++ example and step through them.
- [x] Open `https://runsight.tech/terms` and `https://runsight.tech/privacy` and check that they show your contact
  address.
- [x] Optionally, from your own computer, in a copy of the repository:
  `python3 deploy/smoke.py https://runsight.tech --https`. Every check should pass, and it notes that runs need the
  visitor check.

If the site shows a Cloudflare 502 or 1033 error, the tunnel is down: run `sudo docker logs codeviz-cloudflared-1`,
and check the token (step 6) and the public hostname (`caddy:8080`).

## 9. Add the Cloudflare rate limit

- [x] In Cloudflare, open runsight.tech, then **Security**, then **WAF**, then **Rate limiting rules**, then
  **Create rule** (the free plan allows one):
  - Name: `api flood`.
  - If incoming requests match: field *URI Path*, operator *starts with*, value `/api/`.
  - Counting by: IP address.
  - When rate exceeds: **200** requests per **10 seconds**.
  - Then take action: **Block**, for the shortest duration offered.
  - Deploy.

  This sits above the server's own limits (600 runs a minute per address), so it only stops floods. A whole class
  behind one campus address stays under it.

## 10. Monitoring

### Uptime (Better Stack)

- [x] In Better Stack Uptime, open **Monitors**, then **Create monitor**:
  - Alert us when: **URL doesn't contain keyword**.
  - URL to monitor: `https://runsight.tech/api/health`.
  - Keyword: `"active":true` (with the quotes, exactly as written). A server whose sandbox has stopped then counts as
    down, not only one that does not answer.
  - Check frequency: the shortest the free plan allows (3 minutes).
  - On-call escalation: e-mail, and add the Better Stack phone app for push alerts if you want them.
  - Create the monitor. It should turn green within a few minutes.
- [x] Test the alert once, at a quiet time: stop the serving copy with `sudo docker stop codeviz-blue-1` (or
  `green`, as `update.sh --status` shows), wait for the alert, then bring it back with
  `sudo docker start codeviz-blue-1` and check `sudo /opt/codeviz/deploy/update.sh --status`.
- [x] Optional: Better Stack can host a public status page (**Status pages**, then **Create status page**) at, for
  example, `status.runsight.tech`.

### Errors (Sentry)

- [ ] With `CODEVIZ_SENTRY_DSN` filled in, run `sudo /opt/codeviz/deploy/update.sh --settings`. New server errors
  now appear in the Sentry project. In Sentry, **Alerts**, make sure the default "new issue" e-mail alert is on.

### Metrics (optional)

- [ ] Point Grafana Cloud's or Datadog's Prometheus scraper at `https://runsight.tech/api/metrics`, with the header
  `Authorization: Bearer <CODEVIZ_METRICS_TOKEN>`. Add an alert for when "busy" refusals keep rising or queue wait
  stays above a few seconds.

## 11. Gate 2, part 1: the load test (done: 2× accepted)

Gate 2 needs 9 runs a second for a minute, half of them C++, with at least 99% of runs ok and 95% of runs under 1 s
for Python and under 3 s for C++. That passed on 4 cores, so resize the server to 4 non-burstable vCPUs for this
test: in Azure, open the VM, **Stop**, then **Size**, pick a 4-vCPU size (for example `Standard_D4s_v5`), **Resize**,
then **Start**. Run the test before the pilot or at a quiet time, because the test copy shares the server with the
live one.

The live site needs the visitor check for every run, so the test runs against a separate copy without the Turnstile
keys. That copy is reachable only from the server itself:

```sh
cd /opt/codeviz
IMAGE=$(sudo sh -c 'cat /var/lib/codeviz/state/$(cat /var/lib/codeviz/state/active).image')
sudo docker run -d --rm --name codeviz-loadtest -p 127.0.0.1:8090:8000 \
  --read-only --tmpfs /tmp:size=2g,exec --cap-drop ALL --memory 3g --pids-limit 512 \
  --security-opt seccomp=deploy/seccomp.json --security-opt apparmor=unconfined \
  --security-opt systempaths=unconfined --security-opt no-new-privileges:true "$IMAGE"
sleep 20
python3 -m backend.load_test http://127.0.0.1:8090 --json ~/loadtest.json
sudo docker rm -f codeviz-loadtest
```

- [x] The test ends with `PASS`. Keep `~/loadtest.json` and the printed table for the Gate 2 record.
- [x] To confirm the 2-core pilot size instead, run the same test with `--rate 4.5` (1.5×). This passed in testing.
- [x] Resize the server back to 2 vCPUs afterwards, because the larger size uses the credit much faster.

**Result on the live server, Dec 4, 2026** (B4als_v2: 4 burstable AMD vCPUs, 8 GiB, the largest size the student
quota allows; CPU credit was not exhausted):

| Rate | Runs | ok | Python p95 | C++ p95 | Verdict |
| --- | --- | --- | --- | --- | --- |
| 9/s (3× peak) | 552 | 93.5% (36 busy) | 6.96 s | 8.91 s | FAIL |
| 6/s (2×) | 360 | 100% | 0.95 s | 2.21 s | PASS |
| 4.5/s (1.5×) | 257 | 100% | 0.06 s | 1.64 s | PASS |

The 3× test passed earlier on a 4-core development machine; this size has about half its computing power. Gate 2's
3× target needs a non-burstable 4-core size. **Decision (Dec 4, 2026): Gate 2 accepts the 2× result. The server is not
resized for the pilot**; it stays on its current size, which can handle less than the B4als_v2 measured here, so keep
`sudo deploy/pause.sh cpp` ready during the class. The 3× test stays open for after the pilot (a bigger server, or cheaper C++ steps in Phase 4). (Two earlier 4.5/s and 6/s runs
with the default seed were all cache hits and do not count; the load test now picks a new seed each time.)

## 12. Gate 2, part 2: the pilot class

See [PILOT_CLASS.md](PILOT_CLASS.md) for the full plan, what to watch during the class, and the feedback form.

- [ ] Choose one course section and agree on a date with the instructor.
- [ ] A day before the class:
  - Deploy the latest version: `cd /opt/codeviz && sudo deploy/update.sh --pull`.
  - Check that Better Stack is green and that a test alert reached you.
  - Open the site on a phone and on a lab computer.
  - Keep `sudo deploy/pause.sh cpp` ready in case the server becomes overloaded.
- [ ] During the class, watch Better Stack and the log: `sudo docker logs --tail 50 codeviz-blue-1`, or `green` if
  the green copy is serving (`update.sh --status` says which).
- [ ] Afterwards:
  - Collect short feedback from the students and the instructor (a 3–5 question form is enough).
  - Note the uptime from Better Stack, the error reports from Sentry and any "busy" refusals.
- [ ] Gate 2 passes when the pilot class is done (the 2× load test has passed). Then open the site to everyone.

## 13. Routine work after launch

| When | What |
| --- | --- |
| To deploy new code | `cd /opt/codeviz && sudo deploy/update.sh --pull` |
| If a deploy goes wrong | `sudo deploy/update.sh --rollback` (about a minute) |
| After editing `/etc/codeviz/app.env` | `sudo deploy/update.sh --settings` |
| Under heavy load | `sudo deploy/pause.sh cpp` (or `python`, `all`, with a message in quotes); `sudo deploy/pause.sh off` resumes |
| Once a month | `sudo deploy/update.sh --fresh` (rebuilds with the newest Ubuntu packages); check the Azure credit |
| Now and then | `sudo deploy/update.sh --status`; `/var/log/unattended-upgrades` (security updates install by themselves) |
| Before the free year ends | Renew runsight.tech, or move it |
| When the Azure credit ends | Move to Oracle's free Arm server (after the C++ recorder supports Arm; sign-up needs a card) or a €5–6 VM |

## 14. The paper

- [ ] Replace the placeholder authors, faculty and e-mail addresses in `paper/main.tex` (the TODO near the top).
- [ ] Decide whether the paper uses the name RunSight and the address runsight.tech.
- [ ] After the pilot class, add what it showed. The paper measures correctness and speed, not learning, and says so.
- [ ] To rebuild the PDF: `cd paper && latexmk -pdf main.tex`.

## 15. Later: Phases 3 and 4

These steps are code work that Claude can do when you ask. The launch plan has the details.

- **Phase 3, signature features:**
  - Ask the recording: "Why does this variable hold 7?" in one click.
  - Python in the browser on Pyodide.
  - Share links and embeds.
  - Arabic and English.
  - Opening a 10,000-step recording without freezing the page, in under 80 MB.

  Gate 3 passes when browser and server recordings match.
- **Phase 4, classroom and scale:**
  - Live class mode.
  - Comparing a run with a working solution.
  - Cheaper C++ steps: 5,000 C++ steps in under 5 s, the one target Gate 1 missed.
  - Streamed answers.
  - An optional AI explanation of each step.

  Gate 4 passes when two or more courses use the site and uptime is 99.5% for a month.
- **Before a second server:**
  - Move the per-visitor limits and the repeat-run cache to Redis.
  - Give both servers the same `CODEVIZ_SECRET`.
- **Also later:**
  - Error reports from the browser.
  - A custom AppArmor profile for the app containers.
  - Building the image in GitHub Actions and pushing it to a registry, so a small server only pulls it
    (`update.sh --image`).
