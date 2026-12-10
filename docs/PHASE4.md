# Phase 4 — Docs + one-command demo (2026-12-11)

Scope per the brief: final README, AGENTS.md with the same run
instructions, the merchant + e2e folded into `scripts/demo.sh` as the
ONE demo command, fresh-clone verification following only the README,
all tests green, lint/format, small conventional commits, local only.

## What was built

- **`scripts/demo.sh`** (rewritten, commit `a894c5d`): the one demo
  command. Prereq checks → `npm install` at the repo root → `stellar
  contract build` (only if wasms are missing) → bootstrap on a fresh
  clone (`deploy.mjs`, `fund-account.mjs 10`, `add-x402-rule.mjs`) →
  Phase 2 direct demo → Phase 3 x402 e2e (merchant on
  `http://localhost:3000`, readiness wait, trap cleanup) → evidence
  summary. Exit 0 only if every part that ran passed. Spend per full
  run: **1.00 testnet USDC** (0.5 direct + 0.5 x402).
- **`scripts/add-x402-rule.mjs`**: generic + resumable x402-rule
  creation (rein-policy v2 only); adopts an existing rule into
  `state.x402`; `--force` creates an additional rule.
- **`scripts/demo-headroom.mjs`**: read-only budget check, one JSON
  line, exit codes **0 = headroom, 1 = genuinely exhausted, 2 =
  crashed** (the 2 was added after the clean-clone run found a crash
  misread as "exhausted" — see below).
- **`agent/src/config.mjs`**: `loadX402Config()` (env / `.env` / deploy
  state); `scripts/e2e-x402.mjs` resolves the x402 rule/policy through
  it instead of hardcoded rule 5.
- **`README.md`** (rewritten in two parts): what/why/who, limits
  table, Mermaid diagram, full threat model, status table, prior art,
  warnings, versions table, SDK 28 deviation note, and part 2 — exact
  "How to run" (prerequisites with install commands, env-vars table,
  install/build/test/deploy/fund, one demo command, agent CLI,
  merchant manual steps, facilitator fallback), behavior matrix A–G
  with live tx hashes, deployed contracts + sample transactions table,
  license (Apache-2.0, default, swappable), layout.
- **`AGENTS.md`**: same run instructions as README (layout with all
  four workspaces, demo command + spend, check commands, demo-state
  note).
- **`docs/DEPLOYMENTS.md`**: Phase 4 demo-run note (live repo, settle
  tx `03dcf994...`, ledger 6180008, rule 5 spent 3.0/10).

## Tests & checks (re-run at the end of Phase 4)

- Contracts: **76/76 green** (`cargo test`: rein-policy 45,
  rein-account 14, spending-limit-policy 17).
- Agent: **24/24 green** (`cd agent && npm test`) — 23 pre-existing +
  1 new regression test (`status` with a trustline-less merchant, see
  below).
- `cargo fmt --check` clean (first `cargo fmt` pass ever — `rustfmt`
  was not installed on this toolchain until Phase 4; commit
  `3164952`, formatting-only, tests still 76/76). Run from inside
  `contracts/` — the root `Cargo.toml` is a virtual manifest, so
  `cargo fmt --manifest-path` fails with "Failed to find targets".
- `npm run check` (`node --check`) clean in `agent`, `merchant`,
  `facilitator`. No JS formatter is configured in this repo; that is
  noted in README/AGENTS.md rather than pretended otherwise.

## Fresh-clone verification

### Method

Docker is **not available** on this VM (`docker: command not found`),
so: pristine directory + fresh HOME/caches, toolchain installed from
scratch, then ONLY the README's "How to run" + `./scripts/demo.sh`.
Driver script: `/tmp/rein-clean-run2.sh`; full raw log:
`~/.rein-clean/logs/clean-run.log` (642 lines, kept on this VM; the
clean tree `~/.rein-clean` is preserved for inspection, not deleted).

Exact commands the driver runs (the README's commands, verbatim):

```sh
# 1. rustup, fresh HOME, default profile (incl. rustfmt)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile default
export PATH="$HOME/.cargo/bin:$PATH"
rustup target add wasm32v1-none
# 2. Stellar CLI 30.0.1, URL exactly as in README
curl -L -o stellar.tar.gz https://github.com/stellar/stellar-cli/releases/download/v30.0.1/stellar-cli-30.0.1-x86_64-unknown-linux-gnu.tar.gz
tar xzf stellar.tar.gz --no-same-owner -C "$HOME/.cargo/bin"
# 3. clone (local path — the repo has not been pushed yet)
git clone /home/hatch/workspace/rein /tmp/rein-clean/rein   # attempt 1 used /tmp; attempt 2 used $HOME/.rein-clean/rein
# 4-7. README only:
npm install --no-audit --no-fund
(cd contracts && stellar contract build)
(cd contracts && cargo test) ; (cd agent && npm test)
./scripts/demo.sh
./scripts/demo.sh   # second run, idempotency
```

### Attempt 1 — FAILED (two environment quirks + one real bug)

1. **rustup extraction failed on `/tmp`** (`failed to extract
   package: Operation not permitted (os error 1)`). `/tmp` here is a
   small (~800 MB) uid-mapped tmpfs; the same install works on the
   home filesystem. Fix: clean tree moved under `$HOME/.rein-clean`
   (fresh HOME still fresh — no `~/.cargo`, `~/.rustup`, `~/.npm`).
   Documented in the driver, not hidden.
2. **Stellar CLI tarball extraction failed** (`tar: stellar: Cannot
   change ownership to uid 1001, gid 1001: Operation not permitted`).
   The tarball's entries are owned by uid 1001; restoring that fails
   as root in a user-namespaced container. Fix: `--no-same-owner`
   added to the README install command (harmless on a normal machine)
   with a note explaining why.
3. **Real bug — demo merchant had no USDC trustline.** Bootstrap
   (`deploy.mjs` → `fund-account.mjs 10` → `add-x402-rule.mjs`)
   succeeded, but `demo-headroom.mjs` crashed: `ReinAgent.status()`
   calls the SAC `balance()` on the merchant, and for a classic
   account with no trustline the SAC traps with **Contract #13** —
   so `status()` threw, `demo-headroom` exited 1 (uncaught throw),
   and `demo.sh` misread the crash as "budget exhausted": Phase 2
   skipped, and a fresh x402 rule (id 3) was created for nothing
   before the same crash failed the run (`DEMO: FAILED`). The
   premium payment itself could never have worked either — an SAC
   transfer cannot credit a trustline-less recipient. The live repo
   never hit this because its merchant got a trustline from
   `smoke-test.mjs` in Phase 1, which `demo.sh` never runs.

Fixes (commit `cffe40e`):

- `scripts/fund-account.mjs`: create the merchant's USDC trustline
  (idempotent, checked via Horizon first), **before** the
  funded-enough early exit, so re-funds ensure it too; `submitTx`
  generalized to take a source keypair (the merchant signs its own
  `changeTrust`). Verified in the live repo: `merchant trustline:
  already present`, exit 0, nothing bought.
- `agent/src/client.mjs`: `status()` resolves a trustline-less
  merchant balance to `null` instead of crashing the whole snapshot
  (the merchant balance is informational); `cli.mjs` prints `no
  trustline`. Regression test added (`agent/test/client.test.mjs`,
  24/24).
- `scripts/demo-headroom.mjs`: exit codes are now 0 = headroom, 1 =
  genuinely exhausted, 2 = crashed (verified live: a nonexistent
  rule id exits 2 with `demo-headroom: ERROR: ... this is NOT an
  exhausted budget`).
- `scripts/demo.sh`: distinguishes the three codes in both headroom
  checks; a crash is `FAILED`, never "skipped as exhausted".
- README: bootstrap bullet + rustc 1.100.1 verified note.

### Attempt 2 — PASSED (twice)

Re-ran from scratch with the fixes (2026-12-11 ~01:56–02:06 WIB,
driver log `~/.rein-clean/logs/clean-run.log`):

- Toolchain: rustc/cargo **1.100.1**, rustfmt 1.11.0-stable,
  Stellar CLI **30.0.1** — the README's "any recent stable works"
  claim for Rust is now verified against 1.100.1, not just 1.99.1.
- `stellar contract build`: ✅ Build Complete.
- Tests: contracts **76/76**, agent **24/24**.
- **Run 1** (`./scripts/demo.sh`, bootstrap): exit 0.
  - Fresh deployment: account
    `CAQCQNUAGHTW5RIZVRZQI3XUEGCC2LWT5LYBYTSYUS7IWUO4TEQLLCTX`,
    rein-policy (v2 code)
    `CA2NETNMBIX6773VZPXA6V3XPIURAAZMH44SEITOEEC7WR2T7KEFZWYC`,
    spending-limit
    `CBXRVWWRAEEW2FDJAELCH5SUFP5PVDBDK2HGXYMLLYHSFCDFB744F5RB`;
    owner `GBWVH5ANZYQMJCEGAPZR6J5F7T2S3RFP36VXN7KGLNMHTVDS2I4D3ZB3`,
    agent `GDRHKOSJLASBA7LKSH3VEXBKGG73TWQ27UA6TLHYYOC4N4RYGZZY7IBC`,
    merchant `GDTYHDPV5LH5FYJCB7UULSG2FQDD7EBAOK4RCYOSW6AZU24T4VI376QJ`;
    main agent rule **1**, x402 rule **2**. Merchant trustline tx
    `21d9e111163ee441bccc63a945a5fabac0886e11ea6ede3baaa840f7440411d7`.
  - Phase 2 **PASSED**: A approved 0.5 USDC → **SUCCESS**, tx
    `ea8d755a0f77986c2f8431d976b02f6f163cb768f9858f39595acb410cbbbaf8`
    (Horizon: successful, ledger 6180456, source = fresh agent);
    C over-cap 2 USDC DENIED; B unknown merchant DENIED; account
    9.5 / merchant 0.5 USDC after.
  - Phase 3 **PASSED**: premium 0.50 USDC paid via `fetchWithX402`
    → 200, settle tx
    `5f3b18d9a36b41c0488fc719dea8b3de5f40a60473cff62f6ba6e5ec39d7ccd4`
    (Horizon: successful, ledger 6180462, source = AgentSmith
    relayer `GDKL53MQ…`); VIP 2 USDC denied (402, `build-failed`,
    no tx).
- **Run 2** (same clone, idempotency): exit 0. Bootstrap skipped
  (deploy state present); Phase 2 **PASSED** (approved tx
  `5f0c5c3c7eab5bf012b13c5d61d33db48dec003d3291b26eb16f76bb09ae18e4`);
  Phase 3 **PASSED** (settle tx
  `528287b9375a68f2bf65a329c3d67957dda0e867fda2de4c227321d97d23fa34`,
  Horizon: successful, ledger 6180470, source = AgentSmith relayer
  `GDNRS3G2…`); VIP denied again.
- `CLEAN RUN END — PASSED`.

Honest scope note: the clone was a local-path clone
(`git clone /home/hatch/workspace/rein`), because the repo has not
been pushed yet — transport differs from a GitHub clone, nothing
else. The clean run used the same proxy env vars as the live repo
(the VM's egress proxy); a judge on a normal network needs none of
that.

## Commits (local only, nothing pushed)

- `a894c5d` feat(scripts): one-command demo with fresh-clone
  bootstrap + honest budget skips
- `3164952` style(contracts): cargo fmt
- `c4e6eda` docs: README How to run + behavior matrix + contracts
  table, AGENTS.md demo, DEPLOYMENTS Phase 4 note
- `cffe40e` fix(demo): merchant trustline in bootstrap, resilient
  status(), honest headroom exit codes

## Remaining risks / open items

- x402.org's 50,000-stroop ceiling is still below REIN's cost (~596k
  cold / ~117k warm) — only matters if a judge insists on x402.org;
  OZ + AgentSmith settle, self-hosted facilitator is the fallback.
- Auth-entry expiry ~60s with no retry in `fetchWithX402`
  (Phase 4/6 hardening item, unchanged).
- The live repo's rule 2 budget is exhausted (10/10 USDC) until the
  rolling window moves (~Dec 11); rule 5 has 7 USDC headroom. The
  clean-clone deployment is a separate throwaway (rules 1/2, 10 USDC
  budgets, ~9 USDC left each after two demo runs).
- License still unchosen by the user (Apache-2.0 default, swappable).
- Nothing pushed: push needs the owner's transient PAT for
  @xxcode66-source.

## Next step

Phase 5 dashboard (`web/`): passkey sign-up/login, set policy,
remaining budget, payment history (allowed + denied), revoke button.
No fake data unless labelled.
