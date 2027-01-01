# Workers — swahili-voice backlog

How to execute the build checklist. Issues live in GitHub `eminogrande/swahili-voice`.

## Rules of execution

- **One issue at a time.** Issue 1 (verify API path) is the gate and is already done
  (`docs/INVESTIGATION.md`). Work the rest in numbered order; each issue lists its dependencies.
- **One step, one PR, one sitting.** Each PR states what changed, the reviewer command (safe to run
  twice), the red run for every guard it adds, and what is still unverified.
- **Must-haves only.** Money/correctness blockers get fixed now; small findings are parked in
  `docs/parked.md` with a one-line reason + revisit trigger. No new dependency, abstraction, config
  knob, or scope beyond the issue without Emin's approval — propose instead.
- **README stays current.** Any change to what the repo does updates `README.md` in the same PR.
- **No secrets in the repo.** The AllModels master key stays on the VPS
  (`/root/.local/share/allmodels-io/api_key`). The browser only sees a short-lived minted token (issue 2).

## Machines

- Preferred worker machines: `emino-thinkpad` and `pi5-server`. The session VPS is small; use it last.
- Check `t3_environment_links` for current environment ids before dispatching (links expire).
- Pass `target.environmentId` to `delegate_task`. Reviewers/researchers are read-only unless the brief says otherwise.
- Big scratch/builds go on the volume `/mnt/HC_Volume_107808644/scratch/<name>`, not `/tmp` or `/root`.
  Check `df -h /` before/after; above 85% stop and clean up. Delete scratch + `node_modules` when done.

## Route (fixed by issue 1)

2-hop on AllModels: `soniox/stt-rt-v6` live STT (`wss://api.allmodels.io/v1/stt`, raw mono s16le
16 kHz PCM, 100 ms frames) → fast LLM (`POST /oai/chat/completions`,
`deepseek/deepseek-v4.1-flash-ultrafast`) for English. Keep audio/socket/caption logic in plain JS
modules, provider-agnostic, so Soniox direct 1-hop can be swapped in later. Evidence: `docs/INVESTIGATION.md`.

## PROTOCOL (paste into every worker brief)

```
PROTOCOL
- Every finding: claim, proof (file:line, upstream repo@sha:file:line, or command output), why it
  matters in one or two sentences, and your recommended decision. No proof, no finding.
- Separate must-haves (money, correctness) from small ones. Do not fix small ones; list them with a
  one-line reason so they can be parked.
- Do not improvise: no new dependency, abstraction, or scope beyond the brief. Propose instead.
- Do not modify vendored upstream code.
- Label anything you could not verify as unverified.
- End with: findings (annotated), must-haves, parked, verdict.
```
