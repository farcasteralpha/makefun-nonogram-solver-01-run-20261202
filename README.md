[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202&ref=e9k2541y)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/farcasteralpha/makefun-nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/farcasteralpha/makefun-nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

# Nonogram Solver — make.fun

A fast, exact nonogram solver in a single `main.ts` (Node 22, stdlib only)
for the [make.fun bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202).

It reads the 10 puzzles of a set from `/input/<id>/puzzle.txt` and writes
`/output/<id>/solution.txt` for each: one line per row, `#` filled, `.`
empty.

## How it works

- **Exact line solving** by forward/backward dynamic programming over the
  states (blocks completed, current run length). A line is solved on its
  own, again and again, until every forced cell is found — including the
  case where the final block ends exactly on the last cell.
- **Queue propagation**: rows and columns re-solve only when a change
  actually touches them, so propagation stays cheap on 70×70 grids.
- **Search**: when line solving stalls, the solver branches on whole
  placements of the line with the fewest unknown cells (its completions
  counted by a capped DP), falling back to a single unknown cell when a
  line has too many completions to enumerate. Planted grids here are
  denser than half, so filled cells are tried first.
- **Deterministic**: the search budget is counted in work units, never in
  wall time, so two runs on the same set write byte-identical files.
  If the budget runs out on a puzzle, the best partial assignment found
  is written out, so every instance is always answered in format.

## Run locally

```sh
node main.ts <input-dir> <output-dir>
```

With no arguments it uses `/input` and `/output`, as the grader does.
