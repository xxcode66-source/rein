#!/bin/sh
# REIN one-command demo (Phase 2): agent payments from the smart account.
# Runs agent/demo.mjs — one approved payment, one over-cap denial, one
# unknown-merchant denial — on Stellar testnet. Each run spends 0.5 USDC
# of the daily budget (10 USDC, rolling). Testnet only.
set -e
cd "$(dirname "$0")/.."
node agent/demo.mjs "$@"
