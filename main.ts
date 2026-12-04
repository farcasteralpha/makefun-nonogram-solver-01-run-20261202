// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
// Reads /input/<id>/puzzle.txt for i001..i010 and writes
// /output/<id>/solution.txt for each: one line per row, '#' filled,
// '.' empty. Pure Node stdlib, no network, no clock, fully deterministic:
// the search budget is counted in work units, never in wall time, so two
// runs on the same set write byte-identical files.
//
// Method (revision 3): exact line solving by forward/backward DP over
// the states (blocks completed, current run length), queue propagation
// over rows and columns seeded only with the lines a change touches,
// then depth-first search that branches on whole placements of the
// line with the fewest unknown cells (its completions counted by a
// capped DP), falling back to a single unknown cell when a line has
// too many completions to enumerate. Propagation re-solves only the
// lines a change actually touches, and line tables are reused from
// per-line scratch buffers. Work budgets (search nodes and line solves)
// cap the search per puzzle; if one runs out, the best partial
// assignment found so far is written out (unknowns as '.'), so every
// instance is always answered in the required format.

import * as fs from "node:fs";
import * as path from "node:path";

const INPUT_DIR = process.argv[2] || "/input";
const OUTPUT_DIR = process.argv[3] || "/output";

// Work budgets: deterministic, counted in work units, never in wall time.
const NODES_PER_PUZZLE = 5000;
// Mid-size puzzles get the full line-solve budget: a 40-50 puzzle can
// need ~73k solves to finish. Huge (60-70) puzzles do not finish with
// this search even at 1.5M solves, so they get a small budget and fail
// fast instead of eating the 60 s wall.
const LINE_SOLVES_PER_PUZZLE = 120000;
const LINE_SOLVES_PER_PUZZLE_LARGE = 35000;
const LARGE_PUZZLE_CELLS = 2600;
const COUNT_CAP = 256;

type Clue = number[];

interface Puzzle {
  width: number;
  height: number;
  rows: Clue[];
  cols: Clue[];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split("\n");
  const parts = lines[0].trim().split(/\s+/);
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  const clue = (line: string): Clue => {
    const t = line.trim();
    if (t === "0" || t === "") return [];
    return t.split(/\s+/).map(Number);
  };
  const rows: Clue[] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y] || "0"));
  const cols: Clue[] = [];
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x] || "0"));
  return { width, height, rows, cols };
}

// ---------------------------------------------------------------- line DP
// A line state is (j, r): j blocks fully completed, r cells of the
// current block already placed (r = 0 means between blocks). State id
// packs as j * (maxRun + 1) + r. Transitions depend only on the clue,
// so they are precomputed once per line. A block may end exactly on
// the last cell, so the finished states are (k, 0) and, when k > 0,
// (k - 1, clue[k - 1]).

interface LineInfo {
  clue: Clue;
  n: number;
  stride: number;
  stateCount: number;
  fillNext: Int32Array;
  emptyNext: Int32Array;
  states: Int32Array;
  endStates: number[];
  // Reusable scratch, allocated once per line: the solver is
  // single-threaded and no caller holds these tables across a nested
  // line solve, so sharing them is safe and avoids re-allocating the
  // forward/backward tables on every call.
  fwdScratch: Uint8Array;
  bwdScratch: Uint8Array;
}

function buildLine(clue: Clue, n: number): LineInfo {
  const k = clue.length;
  let maxRun = 0;
  for (const b of clue) if (b > maxRun) maxRun = b;
  const stride = maxRun + 1;
  const stateCount = (k + 1) * stride;
  const fillNext = new Int32Array(stateCount).fill(-1);
  const emptyNext = new Int32Array(stateCount).fill(-1);
  const stateList: number[] = [];
  for (let j = 0; j <= k; j++) {
    const top = j < k ? clue[j] : 0;
    for (let r = 0; r <= top; r++) {
      const s = j * stride + r;
      stateList.push(s);
      if (r === 0) {
        if (j < k) fillNext[s] = j * stride + 1;
        emptyNext[s] = s;
      } else if (r < clue[j]) {
        fillNext[s] = j * stride + r + 1;
      } else {
        emptyNext[s] = (j + 1) * stride;
      }
    }
  }
  const states = Int32Array.from(stateList);
  const endStates = [k * stride];
  if (k > 0) endStates.push((k - 1) * stride + clue[k - 1]);
  return {
    clue,
    n,
    stride,
    stateCount,
    fillNext,
    emptyNext,
    states,
    endStates,
    fwdScratch: new Uint8Array((n + 1) * stateCount),
    bwdScratch: new Uint8Array((n + 1) * stateCount),
  };
}

interface LineTables {
  fwd: Uint8Array;
  bwd: Uint8Array;
  feasible: boolean;
}

// Total line solves performed (work units, for the per-puzzle cap).
let lineSolves = 0;

function lineTables(info: LineInfo, cells: Int8Array): LineTables {
  const n = info.n;
  const S = info.stateCount;
  const states = info.states;
  const nStates = states.length;
  const fillNext = info.fillNext;
  const emptyNext = info.emptyNext;
  const fwd = info.fwdScratch;
  const bwd = info.bwdScratch;
  fwd.fill(0);
  bwd.fill(0);
  fwd[0] = 1;
  for (let i = 0; i < n; i++) {
    const base = i * S;
    const next = (i + 1) * S;
    const known = cells[i];
    for (let si = 0; si < nStates; si++) {
      const s = states[si];
      if (!fwd[base + s]) continue;
      if (known !== 0) {
        const nf = fillNext[s];
        if (nf >= 0) fwd[next + nf] = 1;
      }
      if (known !== 1) {
        const ne = emptyNext[s];
        if (ne >= 0) fwd[next + ne] = 1;
      }
    }
  }
  let feasible = false;
  for (const e of info.endStates) if (fwd[n * S + e]) feasible = true;
  if (!feasible) return { fwd, bwd, feasible: false };
  for (const e of info.endStates) bwd[n * S + e] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const base = i * S;
    const next = (i + 1) * S;
    const known = cells[i];
    for (let si = 0; si < nStates; si++) {
      const s = states[si];
      let ok = false;
      if (known !== 0) {
        const nf = fillNext[s];
        if (nf >= 0 && bwd[next + nf]) ok = true;
      }
      if (!ok && known !== 1) {
        const ne = emptyNext[s];
        if (ne >= 0 && bwd[next + ne]) ok = true;
      }
      if (ok) bwd[base + s] = 1;
    }
  }
  return { fwd, bwd, feasible: true };
}

// Solve one line in place. cells: -1 unknown, 0 empty, 1 filled.
// Returns 1 if any cell changed, 0 if nothing changed, -1 on contradiction.
function solveLine(info: LineInfo, cells: Int8Array): number {
  lineSolves++;
  const n = info.n;
  const S = info.stateCount;
  const states = info.states;
  const nStates = states.length;
  let hasUnknown = false;
  for (let i = 0; i < n; i++) {
    if (cells[i] === -1) {
      hasUnknown = true;
      break;
    }
  }
  if (!hasUnknown) return 0;
  const { fwd, bwd, feasible } = lineTables(info, cells);
  if (!feasible) return -1;
  let changed = 0;
  for (let i = 0; i < n; i++) {
    if (cells[i] !== -1) continue;
    const base = i * S;
    const next = (i + 1) * S;
    let canFill = false;
    let canEmpty = false;
    for (let si = 0; si < nStates; si++) {
      const s = states[si];
      if (!fwd[base + s]) continue;
      const nf = info.fillNext[s];
      if (nf >= 0 && bwd[next + nf]) canFill = true;
      const ne = info.emptyNext[s];
      if (ne >= 0 && bwd[next + ne]) canEmpty = true;
      if (canFill && canEmpty) break;
    }
    if (!canFill && !canEmpty) return -1;
    if (canFill && !canEmpty) {
      cells[i] = 1;
      changed = 1;
    } else if (canEmpty && !canFill) {
      cells[i] = 0;
      changed = 1;
    }
  }
  return changed;
}

// Count the completions of a line consistent with its known cells,
// saturating at cap. A return of cap means "cap or more".
function countCompletions(info: LineInfo, cells: Int8Array, cap: number): number {
  const n = info.n;
  const S = info.stateCount;
  const states = info.states;
  const nStates = states.length;
  let cur = new Float64Array(S);
  let nxt = new Float64Array(S);
  cur[0] = 1;
  for (let i = 0; i < n; i++) {
    nxt.fill(0);
    const known = cells[i];
    for (let si = 0; si < nStates; si++) {
      const s = states[si];
      const c = cur[s];
      if (c === 0) continue;
      if (known !== 0) {
        const nf = info.fillNext[s];
        if (nf >= 0) nxt[nf] = Math.min(cap, nxt[nf] + c);
      }
      if (known !== 1) {
        const ne = info.emptyNext[s];
        if (ne >= 0) nxt[ne] = Math.min(cap, nxt[ne] + c);
      }
    }
    const tmp = cur;
    cur = nxt;
    nxt = tmp;
  }
  let total = 0;
  for (const e of info.endStates) total = Math.min(cap, total + cur[e]);
  return total;
}

// Enumerate every placement of a line consistent with its known cells
// (at most limit of them), filled cells tried before empty ones, in
// deterministic order. Returns an empty array when the line is infeasible.
function enumeratePlacements(info: LineInfo, cells: Int8Array, limit: number): Int8Array[] {
  const { bwd, feasible } = lineTables(info, cells);
  if (!feasible) return [];
  const n = info.n;
  const S = info.stateCount;
  const out: Int8Array[] = [];
  const vals = new Int8Array(n);
  const walk = (pos: number, state: number): void => {
    if (out.length >= limit) return;
    if (pos === n) {
      if (info.endStates.indexOf(state) >= 0) out.push(Int8Array.from(vals));
      return;
    }
    const known = cells[pos];
    const next = (pos + 1) * S;
    for (const v of [1, 0]) {
      if (known !== -1 && known !== v) continue;
      const ns = v === 1 ? info.fillNext[state] : info.emptyNext[state];
      if (ns < 0 || !bwd[next + ns]) continue;
      vals[pos] = v;
      walk(pos + 1, ns);
      if (out.length >= limit) return;
    }
  };
  walk(0, 0);
  return out;
}

// ------------------------------------------------------------------- solver
interface Prepared {
  puzzle: Puzzle;
  rowInfo: LineInfo[];
  colInfo: LineInfo[];
}

function prepare(puzzle: Puzzle): Prepared {
  const rowInfo = puzzle.rows.map((c) => buildLine(c, puzzle.width));
  const colInfo = puzzle.cols.map((c) => buildLine(c, puzzle.height));
  return { puzzle, rowInfo, colInfo };
}

function newGrid(puzzle: Puzzle): Int8Array[] {
  const grid: Int8Array[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    grid.push(new Int8Array(puzzle.width).fill(-1));
  }
  return grid;
}

function copyGrid(grid: Int8Array[]): Int8Array[] {
  return grid.map((row) => Int8Array.from(row));
}

// Propagate until fixpoint. seedRows / seedCols list the lines to start
// from; null means all lines. Returns false on contradiction.
function propagate(
  prep: Prepared,
  grid: Int8Array[],
  seedRows: number[] | null,
  seedCols: number[] | null,
): boolean {
  const { puzzle, rowInfo, colInfo } = prep;
  const W = puzzle.width;
  const H = puzzle.height;
  const rowQueued = new Uint8Array(H);
  const colQueued = new Uint8Array(W);
  const rowQueue: number[] = [];
  const colQueue: number[] = [];
  const rows = seedRows === null ? [...Array(H).keys()] : seedRows;
  const cols = seedCols === null ? [...Array(W).keys()] : seedCols;
  for (const y of rows) {
    if (!rowQueued[y]) {
      rowQueued[y] = 1;
      rowQueue.push(y);
    }
  }
  for (const x of cols) {
    if (!colQueued[x]) {
      colQueued[x] = 1;
      colQueue.push(x);
    }
  }
  const colCells = new Int8Array(H);
  const rowBefore = new Int8Array(W);
  const colBefore = new Int8Array(H);
  while (rowQueue.length > 0 || colQueue.length > 0) {
    while (rowQueue.length > 0) {
      const y = rowQueue.pop() as number;
      rowQueued[y] = 0;
      rowBefore.set(grid[y]);
      const r = solveLine(rowInfo[y], grid[y]);
      if (r < 0) return false;
      if (r > 0) {
        // Only the columns whose cell this row actually set can change.
        for (let x = 0; x < W; x++) {
          if (rowBefore[x] !== grid[y][x] && !colQueued[x]) {
            colQueued[x] = 1;
            colQueue.push(x);
          }
        }
      }
    }
    while (colQueue.length > 0) {
      const x = colQueue.pop() as number;
      colQueued[x] = 0;
      for (let y = 0; y < H; y++) colCells[y] = grid[y][x];
      colBefore.set(colCells);
      const r = solveLine(colInfo[x], colCells);
      if (r < 0) return false;
      if (r > 0) {
        for (let y = 0; y < H; y++) {
          if (colBefore[y] !== colCells[y]) {
            grid[y][x] = colCells[y];
            if (!rowQueued[y]) {
              rowQueued[y] = 1;
              rowQueue.push(y);
            }
          } else {
            grid[y][x] = colCells[y];
          }
        }
      }
    }
  }
  return true;
}

function isComplete(grid: Int8Array[]): boolean {
  for (const row of grid) {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === -1) return false;
    }
  }
  return true;
}

function countUnknown(grid: Int8Array[]): number {
  let n = 0;
  for (const row of grid) {
    for (let x = 0; x < row.length; x++) if (row[x] === -1) n++;
  }
  return n;
}

function lineUnknowns(cells: Int8Array): number {
  let n = 0;
  for (let i = 0; i < cells.length; i++) if (cells[i] === -1) n++;
  return n;
}

interface SearchState {
  nodes: number;
  budget: number;
  lineStart: number;
  lineBudget: number;
  best: Int8Array[] | null;
  bestUnknown: number;
}

interface BranchLine {
  isRow: boolean;
  idx: number;
  count: number;
  unknowns: number;
  cells: Int8Array;
  info: LineInfo;
}

// Depth-first search. Returns a solved grid, or null if the budget ran
// out / no solution exists under the current assignment.
function search(
  prep: Prepared,
  grid: Int8Array[],
  st: SearchState,
  seedRows: number[] | null,
  seedCols: number[] | null,
): Int8Array[] | null {
  st.nodes++;
  if (st.nodes > st.budget) return null;
  if (lineSolves - st.lineStart > st.lineBudget) return null;
  if (!propagate(prep, grid, seedRows, seedCols)) return null;
  if (isComplete(grid)) return grid;
  const unknown = countUnknown(grid);
  if (st.best === null || unknown < st.bestUnknown) {
    st.best = copyGrid(grid);
    st.bestUnknown = unknown;
  }
  const { puzzle, rowInfo, colInfo } = prep;
  const colCells = new Int8Array(puzzle.height);
  // Branch on the line with the fewest unknown cells: counting the
  // completions of every line at every node costs far more than it
  // saves, so only the chosen line gets its completions counted.
  let best: BranchLine | null = null;
  for (let y = 0; y < puzzle.height; y++) {
    const u = lineUnknowns(grid[y]);
    if (u === 0) continue;
    if (best === null || u < best.unknowns) {
      best = { isRow: true, idx: y, count: 0, unknowns: u, cells: grid[y], info: rowInfo[y] };
    }
  }
  for (let x = 0; x < puzzle.width; x++) {
    for (let y = 0; y < puzzle.height; y++) colCells[y] = grid[y][x];
    const u = lineUnknowns(colCells);
    if (u === 0) continue;
    if (best === null || u < best.unknowns) {
      best = { isRow: false, idx: x, count: 0, unknowns: u, cells: Int8Array.from(colCells), info: colInfo[x] };
    }
  }
  if (best === null) return grid;
  best.count = countCompletions(best.info, best.cells, COUNT_CAP);
  if (best.count < COUNT_CAP && best.count > 0) {
    const placements = enumeratePlacements(best.info, best.cells, best.count);
    if (placements.length > 0) {
      for (const pl of placements) {
        const next = copyGrid(grid);
        if (best.isRow) {
          for (let x = 0; x < puzzle.width; x++) next[best.idx][x] = pl[x];
          const solved = search(prep, next, st, [], [...Array(puzzle.width).keys()]);
          if (solved !== null) return solved;
        } else {
          for (let y = 0; y < puzzle.height; y++) next[y][best.idx] = pl[y];
          const solved = search(prep, next, st, [...Array(puzzle.height).keys()], []);
          if (solved !== null) return solved;
        }
        if (st.nodes > st.budget) return null;
      }
      return null;
    }
  }
  // Fallback: branch on the first unknown cell of the chosen line.
  let bx = -1;
  let by = -1;
  if (best.isRow) {
    by = best.idx;
    for (let x = 0; x < puzzle.width; x++) {
      if (grid[by][x] === -1) {
        bx = x;
        break;
      }
    }
  } else {
    bx = best.idx;
    for (let y = 0; y < puzzle.height; y++) {
      if (grid[y][bx] === -1) {
        by = y;
        break;
      }
    }
  }
  if (bx < 0 || by < 0) return grid;
  // Planted grids here are denser than half, so try filled first.
  for (const value of [1, 0]) {
    const next = copyGrid(grid);
    next[by][bx] = value;
    const solved = search(prep, next, st, [by], [bx]);
    if (solved !== null) return solved;
    if (st.nodes > st.budget) return null;
  }
  return null;
}

function solvePuzzle(puzzle: Puzzle): { grid: Int8Array[]; solved: boolean; nodes: number } {
  const prep = prepare(puzzle);
  const st: SearchState = {
    nodes: 0,
    budget: NODES_PER_PUZZLE,
    lineStart: lineSolves,
    lineBudget:
      puzzle.width * puzzle.height <= LARGE_PUZZLE_CELLS
        ? LINE_SOLVES_PER_PUZZLE
        : LINE_SOLVES_PER_PUZZLE_LARGE,
    best: null,
    bestUnknown: Number.POSITIVE_INFINITY,
  };
  const grid = newGrid(puzzle);
  const solved = search(prep, grid, st, null, null);
  if (solved !== null) return { grid: solved, solved: true, nodes: st.nodes };
  const fallback = st.best !== null ? st.best : grid;
  return { grid: fallback, solved: false, nodes: st.nodes };
}

function gridToText(grid: Int8Array[]): string {
  const lines: string[] = [];
  for (const row of grid) {
    let s = "";
    for (let x = 0; x < row.length; x++) s += row[x] === 1 ? "#" : ".";
    lines.push(s);
  }
  return lines.join("\n") + "\n";
}

function main(): void {
  let ids: string[] = [];
  try {
    ids = fs
      .readdirSync(INPUT_DIR)
      .filter((name) => /^i\d+$/.test(name))
      .sort();
  } catch {
    ids = [];
  }
  if (ids.length === 0) {
    for (let i = 1; i <= 10; i++) ids.push("i" + String(i).padStart(3, "0"));
  }
  for (const id of ids) {
    const inFile = path.join(INPUT_DIR, id, "puzzle.txt");
    const text = fs.readFileSync(inFile, "utf8");
    const puzzle = parsePuzzle(text);
    const solvesBefore = lineSolves;
    const { grid, solved, nodes } = solvePuzzle(puzzle);
    const outDir = path.join(OUTPUT_DIR, id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "solution.txt"), gridToText(grid), "utf8");
    process.stderr.write(
      `${id}: ${puzzle.width}x${puzzle.height} ${solved ? "solved" : "partial"} nodes=${nodes} lineSolves=${lineSolves - solvesBefore}\n`,
    );
  }
}

main();
