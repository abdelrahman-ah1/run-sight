# Pilot class plan for Gate 2

Gate 2 needs one class to use the site. The 2× load test already passed. After the class, you can open the site to everyone.

The server stays on its current small size for the pilot. Keep the C++ pause switch ready.

## 1. Prepare (at least two days before)

### With the instructor

- Agree on one course section, a date, and a 45–60 minute slot.
- Ask what topic the class is studying. Pick demos that fit it.
- Ask students to bring a laptop or phone and a browser. Cookies must be on for the visitor check.
- Tell students not to paste private code or secrets. A recording can show code and values.

### On the server (day before, at a quiet time)

1. Deploy the latest code: `cd /opt/codeviz && sudo deploy/update.sh --pull`.
2. Fill in `CODEVIZ_SENTRY_DSN` if it is empty, then run `sudo deploy/update.sh --settings`. Check that a test error arrives in Sentry.
3. Check Better Stack is green. Test the alert once, then confirm recovery.
4. Run `sudo deploy/update.sh --status`. Note which copy serves visitors (`blue` or `green`).
5. Check `/api/health` shows `"paused":[]`.
6. Keep this command ready in a second terminal: `sudo deploy/pause.sh cpp "C++ is paused for a few minutes. Python and saved examples still work."` To undo it: `sudo deploy/pause.sh off`.

### Class material

- Prepare a short page or slide with links: `https://runsight.tech`, `https://runsight.tech/terms`, and `https://runsight.tech/privacy`.
- Use the bundled example cards first. They open with no server run, so they cost nothing.
- Suggested flow:
  - **10 min:** Demo 1 (two names, one list) and Demo 2 (linked list with a breakpoint). Both open from cards.
  - **20–25 min:** students try the same cards, plus a watch and the Predict tab.
  - **10 min:** Demo 3 (Python live run with a breakpoint and watch).
  - **10 min:** Demo 4 (C++ use after free). Open the card first, then record live only if the server is calm.
  - **5 min:** feedback form.

### Load rules to know

- Each browser can start 2 runs at once and 60 runs a minute.
- One network address can have 32 runs at once and 600 runs a minute. A class of 30 on one campus address fits, but it is close during C++ runs.
- C++ runs take about 1–4 seconds. Python runs are much faster.
- If many students press Run at once, some get a "server is busy" message. Tell them to wait a moment and try again.
- To lower the load: let students work in pairs, open the bundled examples first, and do live C++ runs together as a class.

### Check on the day

- Open the site on a phone and on a lab computer. Pass the visitor check and run one Python example.
- Keep the Sentry page, Better Stack page, and the server terminal open on your own device.

## 2. Watch during the class

Watch these, in this order:

1. **Better Stack:** the site must stay green. A red alert means the site is down.
2. **Run log:** `sudo docker logs --tail 50 codeviz-blue-1` (or `green`, as `update.sh --status` says). Look for `busy`, `rate_limited`, `timeout`, and `error`.
3. **Sentry:** new server errors.
4. **The room:** ask often, "Is anyone stuck?" Look for students who see "server is busy" or a broken page.

Do this if the server gets busy:

- Pause C++ first: `sudo deploy/pause.sh cpp "C++ is paused for a few minutes. Python and saved examples still work."`
- If it is still slow, pause all runs: `sudo deploy/pause.sh all "Runs are paused for a few minutes. Saved examples still open."`
- Resume with `sudo deploy/pause.sh off` when the load drops.

Do not deploy, rebuild, or restart during the class. Do not run other heavy tasks on the server.

**Record for the Gate 2 report:** class size, date and topic, tasks completed, number of "busy" and "rate limited" answers, any timeout or error, uptime from Better Stack, and Sentry errors. Also note if you paused C++ and for how long.

## 3. Feedback form (about 2 minutes)

Use a short online form. Make it anonymous. Do not ask for names or email. Put a link or QR code on the last slide.

**Title:** RunSight pilot class — short feedback

1. **What is your role?**
   Student / Instructor / Other
2. **Which parts did you try?** (pick any)
   Step by step through code / Breakpoints and watch / Cost and growth / Call tree / C++ memory findings / Predict / Export a session
3. **Did the tool help you understand the code better?**
   Yes / A little / No
4. **What was confusing or did not work?**
   Short answer. Please say what you clicked and what you expected. Do not include private code.
5. **Did you see an error or a "server is busy" message?**
   No / Yes — what did it say?
6. **Would you use RunSight again for a course?**
   Yes / Maybe / No
7. **One thing to improve:**
   Short answer
8. **Optional: your browser and device** (for example Chrome on a lab PC, or Safari on iPhone)

**Instructor-only question (separate short form or one extra field):**

- Would you use this in a class again? Yes / Maybe / No
- What would make it more useful for teaching?

### After the class

- Read the answers within two days.
- List the top three problems.
- Put the numbers and the top problems in the Gate 2 record and in the paper's pilot section.
- Fix only problems that block use before opening the site to everyone. Put the rest in the backlog.
