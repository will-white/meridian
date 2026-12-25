# Improvements after the hand-over

What was improved once the app was complete against its spec, and the decisions taken on the way. One section per lane.

## App lane

### 1. Bank syncs during a study

The worker now runs two jobs side by side over the one Postgres queue: a simulation or a study in one lane, any other job in the other (`JOB_LANES`, `packages/db/src/services/jobs.ts`; `startRunner`, `apps/worker/src/runner.ts`). There is no migration and nothing to set.

Decisions:

- *Two lanes, each one job at a time.* So two simulations never share the processors, and two jobs that write the ledger never overlap. A new job type is quick unless it is listed in `SIMULATION_JOB_TYPES`.
- *A price fetch and a sync still wait for each other*: both are quick jobs. A price run can take minutes when the provider's pace is slow.
- *The stale sweep leaves alone the jobs its own worker holds.* It used to run only between jobs. Now it runs while a study goes, and a study silent for two minutes on a slow machine, or half an hour old, would have been taken for a dead worker's and started a second time.
- *The heartbeat file carries the time of the lane that has been silent longest*, so the container still turns unhealthy when one lane is stuck.
- *Stopping waits for both lanes*, within the same four seconds. A study goes back to the queue without losing its attempt. A sync that needs longer is left to the stale sweep, as before.

Tests: `apps/worker/src/lanes.test.ts`, eight cases on a real Postgres: a sync and the detection it queues during a study; one simulation at a time; ledger jobs one after another, with the dedupe key; the sweep; a crash in both lanes; a stop with both lanes busy; cancelling a study during a sync; the heartbeat.

Live run (2026-12-25): the built API and worker, Postgres 16, the ten-year ledger, a sync of 3,000 new rows from a fake Bridge over HTTPS, and the Roth conversion study (98,000 paths, three threads). One run each on a shared 4-processor machine, so read small differences as noise.

| | One job at a time | Two lanes |
| --- | --- | --- |
| Wait of a sync asked 2 s into a study | 25.4 s, until the study ended | 3.2 s, the queue's 5 s poll |
| The sync itself, alone and during a study | 3.5 s, not possible | 2.7 s, 5.1 s |
| The study alone, and with the sync | 26.8 s, 27.7 s | 20.9 s, 22.3 s |
| Plan page during the study, median and p90 | 206 and 398 ms | 216 and 268 ms; with the sync 211 and 250 ms |
| Dashboard during the study, median and p90 | 576 and 935 ms | 546 and 677 ms; with the sync 539 and 640 ms |
| Worker memory, highest | 437 MB | 438 MB |
| Connections to the database, API and worker | at most 5 | at most 6 |

With nothing running the plan page took about 100 ms and the dashboard 210 to 220 ms at the median: a study slows the pages on a machine with four processors, as it did before, and a sync beside it does not add to that. Cancelling a study during a sync took 0.3 s. A stop signal with both lanes busy ended the worker in 2.3 s: the study was back in the queue with its attempt, the sync was done.
