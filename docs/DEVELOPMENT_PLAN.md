# Mini AI Computing Platform — 7-day development plan

One developer has **7 calendar days × 6 effective hours = 42 hours**. Day 1 is complete and accounts for 6 budgeted hours. Days 2–7 have **36 hours remaining**. The Day 1 blocks group review evidence by the original six-hour budget. All later checkpoints are planned.

The baseline is the runnable skeleton on `feat/day1-skeleton` at `f6111df`. It includes `app/`, `app/static/`, `tests/`, pinned dependencies and the README. Four pytest tests passed, and a live Uvicorn/Chromium check exercised submission, queueing, a readable 422, completion, cancellation and overview refresh. [Day 1 commit](https://github.com/lijiaming-boop/mini-ai-computing-platform/commit/f6111df445958cefd24d2b7ea95b56e25352343c)

One Python/FastAPI process serves native HTML/CSS/JavaScript and the JSON API. SQLite persists task IDs, queue order and assignments. Use the baseline’s `data/app.db` and record its resolved path for restart checks. Tasks request 1–4 whole GPUs on one node and finish manually. Throughout this plan, a free-GPU pair is ordered **(node-a, node-b)**, with capacities **(4, 2)**. Scope and acceptance follow the [requirements](https://github.com/lijiaming-boop/mini-ai-computing-platform/blob/b33d4d1b332116949be83b17f3f9b19a826d8c4b/docs/REQUIREMENTS.md), [decisions](https://github.com/lijiaming-boop/mini-ai-computing-platform/blob/b33d4d1b332116949be83b17f3f9b19a826d8c4b/docs/DECISIONS.md) and [architecture](https://github.com/lijiaming-boop/mini-ai-computing-platform/blob/b33d4d1b332116949be83b17f3f9b19a826d8c4b/docs/ARCHITECTURE.md).

## 1. Overall timeline

| Day | Theme and core goal | End-of-day demonstration | Catch-up if missed |
| --- | --- | --- | --- |
| 1 · Done | Establish a runnable baseline | Four passing tests and a real browser submission | If a discrepancy appears, reproduce it against `f6111df` in the first Day 2 block. |
| 2 | Scheduling and persistence | Release A, watch C start, then repeat using a reopened database | Start Day 3 with the failing allocation or recovery fixture. Keep API assertions that already pass. |
| 3 | Full API contract | Seven routes and all six required scenarios pass through HTTP | Start Day 4 with the failing request and its before/after overview. Defer visual polish. |
| 4 | Browser workflow | A reviewer fills the cluster, releases GPUs and sees the result and errors on one page | Use Day 5’s opening block for the broken browser step. Preserve the independent-request test. |
| 5 | Concurrency, retries and atomicity | Two requests compete for one GPU. Retries preserve the winner and failed writes roll back | Use Day 6’s opening block to isolate the failing transaction. Keep the Kubernetes note and one Job example. |
| 6 | Reviewer documentation | README leads to startup, tests, PRs, Kubernetes design, YAML and AI-use notes | Fix broken instructions during Day 7’s clean checkout and repeat the affected step. |
| 7 | Reproduce the release candidate | A clean checkout passes twice and completes the browser and restart demos | Use the same-day reserve. At cutoff, record any failure, impact and next action in the delivery PR. |

## 2. Day-by-day schedule

Hours are relative to the start of each six-hour day. Each row names the evidence needed to close the block.

### Day 1 — completed baseline, review checklist only

| Hours | Review input | Output to locate | Acceptance evidence |
| --- | --- | --- | --- |
| 0–2 | Design documents and feature branch | Commit and file inventory | `f6111df` contains all application layers, static assets, tests, README and dependency pins. |
| 2–4 | Scheduler and API smoke tests | Baseline pytest result | Four tests passed. The 4/2/1 sequence filled both nodes and queued the third task. |
| 4–5 | Running service and page | Browser observations | The form sent JSON, displayed the 5-GPU error and fetched a new overview after actions. |
| 5–6 | Baseline evidence and open risks | Review of the Day 1 reserve and handoff | Carry forward concurrency, rollback and restart verification. Actual reserve use was not recorded. |

### Day 2 — prove scheduling and durable queue order

| Hours | Input | Task and output | Acceptance |
| --- | --- | --- | --- |
| 0–2 | Pure scheduler, existing unit tests | Extend `tests/test_scheduler.py` for ties, fragmented capacity and enqueue order | An empty cluster places 2 GPUs on `node-b`. Equal fits choose the alphabetically first node. At free `(2, 1)`, skip a 3-GPU task and place a later 1-GPU task on `node-b`. |
| 2–4 | Existing storage/service, temporary database | Extend the API test through release. Add same-file restart cases in `tests/test_recovery.py` | Completing A starts C in the same commit. Reopening the file preserves IDs, status and assignments. Of two same-name 4-GPU waiters, the older ID starts first when four GPUs free up. |
| 4–5 | New tests, schema and node views | Check state before and after each write. Fix demonstrated defects | Only running tasks have a current node. Per-node used equals the sum of their requests, and free equals capacity minus used. The `(status, id)` and `(status, node_id)` indexes exist. |
| 5–6 | Failing fixture or clean test output | Reserve for fixes, rerun and PR evidence | Scheduler, API and recovery tests pass again against isolated data. Record actual output. |

### Day 3 — verify all seven HTTP endpoints

| Hours | Input | Task and output | Acceptance |
| --- | --- | --- | --- |
| 0–2 | Architecture §2, Day 2 dataset | Cover `POST /api/tasks` and the four GETs for overview, tasks, nodes and task detail | Valid running and queued submissions return 201. GETs return 200 with the expected records. Unknown valid IDs return 404 for detail. Names are trimmed. |
| 2–4 | State matrix and scenarios 5–6 | Parameterize complete/cancel and input-error cases in `tests/test_api.py` | Running tasks allow either action. Queued tasks allow cancel and return 409 on complete. Same-action terminal retries return 200, opposite actions return 409, and missing tasks return 404. Invalid submissions return a field-specific 422. |
| 4–5 | Six-scenario matrix in §5 | Run the full HTTP sequence and compare task records with node totals | Every expected state, node and free pair matches. Errors leave the pre-request overview intact. Terminal retries preserve timestamps. |
| 5–6 | Failed contract or test output | Reserve for the smallest fix and a full rerun | All seven routes are exercised. Attach command, counts and a representative error to the PR. |

### Day 4 — make the browser demonstration reproducible

| Hours | Input | Task and output | Acceptance |
| --- | --- | --- | --- |
| 0–2 | Clean demo data, Uvicorn, browser network panel | Walk through A/B/C and complete A using only the page | IDs, names, GPU counts, states, current nodes and both node cards agree with the overview. C starts without resubmission. |
| 2–4 | Running, queued and terminal rows | Check available actions, queue explanation, 5-GPU submission, manual refresh and loss of connection | The page explains why a task waits, distinguishes rejection from acceptance, and reports a stopped backend. Each successful write fetches a new overview. A late refresh cannot overwrite a newer one. |
| 4–5 | Page and static mount | Add a page/asset smoke check to `tests/test_api.py` and record a repeatable browser script in the PR | Root, JavaScript and CSS load successfully. Run the script against the live service and record observed requests and page results. |
| 5–6 | First broken step or completed walkthrough | Reserve for a browser fix and replay | A fresh page load shows the persisted state. A second walkthrough on empty demo data reproduces scenarios 1–4. |

### Day 5 — exercise concurrent writes and retry boundaries

| Hours | Input | Task and output | Acceptance |
| --- | --- | --- | --- |
| 0–2 | One SQLite file, A using 3 GPUs, B using 2 | Add `tests/test_concurrency.py`. Synchronize two independent 1-GPU POSTs with a barrier and separate request connections | Both return 201 with distinct IDs. Exactly one runs on `node-a`, one queues and free is `(0, 0)`. Repeat on fresh data and record the run count. |
| 2–4 | Terminal retries, queue promotion and WAL reads | Inject a failure during promotion. Use a second connection to commit between the two reads of an overview | Failure leaves A running and C queued. A later successful completion promotes C once. Each overview’s node totals match its own task list across the interleaving. |
| 4–5 | State-transition and lock boundaries | Race complete against cancel on one task. Hold a separate write lock past the configured wait, then release and retry | One terminal action succeeds and the opposite action returns 409. Forced timeout returns 503 with no partial write. After release, one deliberate retry succeeds. |
| 5–6 | Failed race or completed runs | Reserve for isolation and repeat regression | Independent connections are used throughout. Record attempts, failures, final allocations and full-suite output. |

### Day 6 — Kubernetes design and reviewer instructions

| Hours | Input | Task and output | Acceptance |
| --- | --- | --- | --- |
| 0–2 | Requirements §7 and simulator behavior | Write `docs/kubernetes.md` with a task-to-Job mapping | Answer the five design questions covering workload identity, GPU declaration and allocation, Pending diagnosis, status observation and the split of responsibilities with the Kubernetes scheduler. |
| 2–4 | Design note and required artifact paths | Create `examples/kubernetes/gpu-job.yaml`. Update README startup, tests, page URL, database path, limitations and PR links | Parse the YAML locally. Check `batch/v1`, `kind: Job`, a task label on both Job and Pod template, image, terminating command, valid restart policy and a 1-GPU `nvidia.com/gpu` limit. Explain the 2-GPU edit and the expected insufficient-GPU scheduling event. |
| 4–5 | Development and verification records | Write `docs/AI_USAGE.md` and cross-check README links | Identify actual tools, assistance, errors encountered or none observed, corrections, and the human or automated checks behind each claim. |
| 5–6 | Draft documentation and verified commands | Reserve for following instructions verbatim and repairing links | README reaches the core PR, design, YAML and AI notes. Record the YAML parser/command and its result. Cluster execution is outside acceptance. |

### Day 7 — reproduce from a clean checkout

| Hours | Input | Task and output | Acceptance |
| --- | --- | --- | --- |
| 0–2 | Candidate branch/SHA, empty directory, README | Clone the candidate, record `git rev-parse HEAD`, create a new virtual environment, install pins and run the full suite twice | Both runs pass with identical counts. Record Python/SQLite versions, commands and output. No prior database or local assets are needed. |
| 2–4 | Fresh service and the resulting database | Run the live browser and same-file process-restart demos | Fill both nodes, queue C, stop and restart the process, confirm original IDs and placements, then complete A twice. C stays on `node-a` and free stays `(3, 0)`. Invalid input still gives a readable error. |
| 4–5 | Reproduction findings | Reserve for a blocking fix and verification on the new candidate SHA | Evidence belongs to the exact candidate submitted. If it changes, repeat affected checks and the final clean regression. |
| 5–6 | Candidate and evidence | Execute the final-hour checklist in §7 | Submit working links with observed results, or identify the specific failed or unverified checkpoint. |

## 3. Milestone pass/fail checks

| Checkpoint | Pass when | Fail if |
| --- | --- | --- |
| Day 2 · Scheduling core | Best Fit, tie-break, skip-ahead, release and same-file queue order are reproducible | A task spans nodes, a free count goes negative, or a later equal-sized waiter displaces an earlier one. |
| Day 3 · Full API | Seven routes and all six scenarios satisfy §5 and the state matrix | Any incorrect status code, timestamp rewrite on retry, partial release or write after rejection. |
| Day 4 · Browser | Page-only actions show correct placement, queue reason, promotion, rejection and connection failure | The operator must repair state via the API, or displayed tasks and node counters disagree. |
| Day 5 · Concurrency and retries | Repeated contention has one winner, retries preserve allocations, rollback and snapshot checks pass | Two winners, a lost task, a half-applied transition, mixed snapshot or unbounded lock wait. |
| Day 6 · Documentation | Five Kubernetes answers, parsed 1-GPU Job, usable README and factual AI notes are linked | An artifact is missing, the example requests the wrong resources, or a reviewer cannot follow the instructions. |
| Day 7 · Reproduction | Clean install, two matching test runs, live page and same-file restart succeed at the recorded SHA | Success depends on a developer’s existing environment, or the submitted SHA lacks matching evidence. |

## 4. Branch and PR plan

The following are proposed future PRs. Start `integration/seven-day` from the tip of `feat/day1-skeleton` after this plan lands. Use it to assemble a reviewable candidate while keeping `main` untouched. Review milestone PRs into the integration branch. Leave the delivery PR open for the maintainer.

| When | Head → base | Open and update |
| --- | --- | --- |
| Day 1 baseline / Day 2 start | `integration/seven-day` → `main` | Open the draft delivery PR with the Day 1 commit and four-test baseline. Link each milestone as it lands. |
| Day 2 | `feat/scheduling-recovery` → `integration/seven-day` | Open after the first scheduling/restart assertions. Mark ready with placement and queue-order evidence. |
| Day 3 | `feat/api-contract` → `integration/seven-day` | Open with the endpoint matrix. Mark ready with all six HTTP scenarios. |
| Day 4 | `feat/browser-demo` → `integration/seven-day` | Open with the browser script. Attach observed network requests and the error text. |
| Day 5 | `test/concurrency-retries` → `integration/seven-day` | Open with the contention fixture. Record repetitions, rollback, snapshot and timeout results. |
| Day 6 | `docs/reviewer-guide` → `integration/seven-day` | Open with the design and YAML. Mark ready after README commands, links and AI notes are checked. |
| Day 7 | `integration/seven-day` → `main` (existing delivery PR) | Test the assembled SHA. If a fix is needed, land `fix/reproduction` into integration, reverify, then mark the delivery PR ready. |

Branch each milestone from integration after its prerequisite lands. If review is pending, branch from the prerequisite tip, show that base in the draft PR, then retarget to integration and rerun after it lands.

Every PR description records **what changed and why, base/head SHA, exact test commands, actual counts/results, and reproducible page steps with expected and observed outcomes**. Use the clean 4/2/1 setup and identify which page step exercises the change. For documentation work, follow the README and record where it leads. Mark unrun checks, reasons and next steps explicitly. Record the final tested SHA in the delivery PR after the last commit.

## 5. Test plan and regression

| Required scenario | First coverage → completion | Assertions |
| --- | --- | --- |
| 1 · Submit A for 4 | Day 1 smoke → Day 2 per-step assertions | From `(4, 2)`, A runs on `node-a`. Free becomes `(0, 2)`. |
| 2 · Submit B for 2 | Day 1 smoke → Day 2 per-step assertions | B runs on `node-b`. Free becomes `(0, 0)`. |
| 3 · Submit C for 1 | Day 1 smoke → Day 2 per-step assertions | C queues with a null current node and zero allocation. Free remains `(0, 0)`. |
| 4 · Complete A | Day 1 browser observation → Day 2 automated API/recovery | A completes, C runs on `node-a`, B stays on `node-b` and free becomes `(3, 0)`. |
| 5 · Repeat terminal actions | Day 3 HTTP → Day 5 contention regression | Repeat complete A at `(3, 0)`. Cancel running C twice at `(4, 0)`. From a separate scenario-3 fixture cancel queued C twice at `(0, 0)`. Each retry returns 200 and preserves the entire terminal record. |
| 6 · Reject bad inputs or unknown IDs | Day 1 covers 5 GPUs → Day 3 full API matrix | Reject 0, negatives, fractions, missing count, blank name, 5, boolean and numeric-string counts with 422. Complete/cancel a missing valid ID returns 404. Compare full overviews before and after. |

**Test ownership.** Day 1 supplies two scheduler and two API tests. Day 2 extends both and adds `tests/test_recovery.py`. Day 3 expands `tests/test_api.py`. Day 4 adds static delivery coverage plus a live walkthrough. Day 5 adds `tests/test_concurrency.py` and rollback/snapshot assertions. Day 6 adds a YAML parse and link check. Day 7 repeats the suite and performs an actual process restart. Keep each fixture independent, using one shared file only where the case requires it.

**Regression procedure.** At each milestone run the changed test file first, then `python -m pytest -q` against the assembled candidate. For Day 5, target `python -m pytest -q tests/test_concurrency.py` and repeat the last-card race on at least ten fresh fixtures. With 10/10 as the planned threshold, record the actual numerator and denominator. Day 7 runs the full command twice from the clean checkout. Any failure retains its fixture, expected value and observed result in the PR until resolved.

## 6. Risks, buffers and schedule slips

Budget **5 hours of planned work plus 1 hour of reserve per day**. Day 1’s allocation is historical. Days 2–7 retain **30 planned hours and 6 reserve hours**. On Days 2–6 the reserve is hour 5–6. On Day 7 it is hour 4–5, protecting the final submission hour. Unused reserve goes to rerunning that day’s evidence.

| Risk signal | First use of reserve | What must survive |
| --- | --- | --- |
| Node totals disagree or a retry changes another task | Capture the smallest failing before/after overview. Trace the original state and write transaction. | Single-node capacity, terminal idempotency and atomic promotion. |
| Race is intermittent or restart looks empty | Synchronize independent connections, isolate the database, record its absolute path and both process lifetimes. | One-winner contention, original IDs and stable queue order. |
| Browser or install works only on the author’s machine | Repeat the README from a fresh checkout and inspect the failing HTTP request or dependency. | A live page, readable errors and clean reproduction. |
| Documentation slips | Keep one working Job and one reproducible walkthrough. Remove optional screenshots, video, Docker work and visual polish first. | Five design answers, YAML, AI-use notes, README and accessible PR evidence. |

**More than half a day late means over 3 hours of unfinished work.** Estimate the remaining hours at the daily checkpoint. Move the unfinished prerequisite to the start of the next day and move only independent work forward. For example, a 4-hour Day 3 overrun consumes Day 4 hours 0–4. Use its last 2 hours for the core browser walkthrough. Move the error and stale-refresh checks to the Day 5 reserve, verify connection loss during the Day 6 README walkthrough, and fold the static-asset assertion into Day 7’s clean-checkout block. Drop optional polish. Update dependent PRs and milestones with the hours borrowed. Keep the six scenarios, single-machine concurrency, restart recovery, required documents and clean checkout on the schedule. If the hours left in the 42-hour budget cannot cover them, report the shortfall, risk and next action in the delivery PR. Day 7 remains the cutoff.

## 7. Delivery and final-hour checklist

- [ ] Candidate contains pinned dependencies, all `app/` modules, native assets under `app/static/` and runnable scheduler, API, concurrency and recovery tests. Runtime databases and WAL files stay outside Git.
- [ ] README gives the candidate checkout instructions, Python version, install/start/test commands, page URL, data path and write permissions, manual demo and limitations including possible long waits for large jobs.
- [ ] `docs/` contains the requirements, decisions, architecture, this plan, `kubernetes.md` and `AI_USAGE.md`. The example is at `examples/kubernetes/gpu-job.yaml`. Existing design history remains accessible.
- [ ] Repository and PR links resolve for the reviewer. The delivery PR identifies the exact SHA, milestone changes, six-scenario results, race repetitions, restart procedure, browser evidence and known gaps.

| Final hour | Input and action | Completion evidence |
| --- | --- | --- |
| 5:00–5:15 | Compare candidate SHA, GitHub file tree and delivery checklist | Required files exist on that SHA. README points to the candidate and actual PRs. |
| 5:15–5:30 | Compare clean-install log, both pytest runs, six-scenario matrix and race/restart records | Commands, versions, run counts and observations match the candidate. |
| 5:30–5:45 | Follow the page URL and reviewer links. Check the demo, YAML and AI notes | A reviewer can reach each artifact and repeat the demonstration. Record any access that could not be confirmed. |
| 5:45–6:00 | Update the delivery PR and prepare the submission | Provide repository, candidate and PR links, full SHA, results and any outstanding risk with a next action. Leave the merge decision to the maintainer. |
