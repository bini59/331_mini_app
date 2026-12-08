import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import {
  chord,
  generateBoard,
  openCell,
  scan as scanEngine,
  scanCost,
  toggleFlag,
  type ForcedZone,
} from '@/lib/engine/board'
import { CONSTRAINTS, isFlagBlockedAt, mimicRectTooLarge, resolveMimics } from '@/lib/engine/constraints'
import {
  breakContract as breakContractEngine,
  contractsMultiplier,
  newlyClearedContracts,
  resolveContracts,
  signContract as signContractEngine,
  type Contract,
  type Rect,
  type SignRequest,
} from '@/lib/engine/contract'
import { cumulativeMultiplier, openedSafeCount } from '@/lib/engine/multiplier'
import type { Board } from '@/lib/engine/types'
import { BEGINNER, type BoardParams } from '@/lib/engine/presets'
import type { RoundEvent } from '@/lib/game/death-summary'
import { emptyStats, recordCashout, recordSettle, recordSign, type Stats } from '@/lib/game/stats'

export const START_BALANCE = 1000
export const STORAGE_KEY = 'app:mine-six:points'

interface GameState {
  board: Board
  params: BoardParams
  balance: number
  bet: number
  cashedOut: boolean
  contracts: Contract[]
  // Transient: index of the last flag attempt blocked by a no-flag zone (UI flash).
  flagBlockedAt: number | null
  // Transient: contracts cleared by the last open/chord (clear FX #9).
  // `at` forces effect re-runs when the same zone value repeats.
  lastClear: { rects: Rect[]; combo: number; multiplier: number; at: number } | null
  // Round-scoped choice log for the death summary (#10). Reset on newGame, never persisted.
  history: RoundEvent[]
  // Lifetime play stats (#11). Persisted alongside the balance.
  stats: Stats
  newGame: (params: BoardParams, bet?: number) => void
  placeBet: (amount: number) => void
  open: (x: number, y: number) => void
  flag: (x: number, y: number) => void
  chord: (x: number, y: number) => void
  cashout: () => void
  refill: () => void
  scan: (x: number, y: number) => void
  signContract: (request: SignRequest) => void
  breakContract: (id: number) => void
}

function clampBet(amount: number, balance: number): number {
  if (!Number.isFinite(amount)) return 0
  return Math.max(0, Math.min(Math.floor(amount), balance))
}

// Bet is deducted up-front, so a mine click needs no settlement — the loss
// already happened. Win pays like a cashout at full board.
// Payout multiplier = base curve × contract factors (cleared/broken), see contract.ts.
function settle(
  state: Pick<GameState, 'bet' | 'balance' | 'contracts' | 'board' | 'stats'>,
  board: Board,
): Partial<GameState> {
  const contracts = resolveContracts(board, state.contracts)
  // Stats count only the playing→finished transition — repeat no-op settles
  // on an already-finished board must not double-count the round (#11).
  const finished = state.board.status === 'playing' && board.status !== 'playing'
  const stats = finished ? recordSettle(state.stats, board.status as 'won' | 'lost') : state.stats
  if (board.status === 'won' && state.bet > 0) {
    const payout = Math.round(state.bet * cumulativeMultiplier(board) * contractsMultiplier(contracts))
    return { board, contracts, stats, bet: 0, balance: state.balance + payout }
  }
  if (board.status === 'lost') return { board, contracts, stats, bet: 0 }
  return { board, contracts, stats }
}

// Mimic lies are assigned lazily once mines exist (true adjacents needed).
// Applied after settle on every board-changing action.
function withMimics(partial: Partial<GameState>, rng: () => number): Partial<GameState> {
  const { board, contracts } = partial
  if (!board?.minesPlaced || !contracts) return partial
  return { ...partial, contracts: resolveMimics(board, contracts, rng) }
}

// Clear FX transient (#9): only the settle path (open/chord) can clear contracts,
// so only there does lastClear get set. Every other action resets it to null.
function withClearFx(prev: readonly Contract[], partial: Partial<GameState>): Partial<GameState> {
  const cleared = partial.contracts ? newlyClearedContracts(prev, partial.contracts) : []
  if (cleared.length === 0) return { ...partial, lastClear: null }
  return {
    ...partial,
    lastClear: {
      rects: cleared.map((c) => c.rect),
      combo: cleared.length,
      // The real payout factor this clear added: contracts multiplier after ÷ before.
      // Matches actual settlement math (incl. nesting decay), unlike a naive product.
      multiplier: contractsMultiplier(partial.contracts!) / contractsMultiplier(prev),
      at: Date.now(),
    },
  }
}

// Refund an unresolved mid-round stake on reload: the board isn't persisted,
// so a persisted bet has no round to resolve into — give it back.
export function mergePersisted<T extends { balance: number; bet: number; stats: Stats }>(
  persisted: unknown,
  current: T,
): T {
  const p = (persisted ?? {}) as Partial<{ balance: number; bet: number; stats: Partial<Stats> }>
  const balance = typeof p.balance === 'number' ? p.balance : current.balance
  const bet = typeof p.bet === 'number' ? p.bet : 0
  // Old persisted blobs predate stats — fall back to zeros, spread guards missing keys.
  const stats = typeof p.stats?.rounds === 'number' ? { ...emptyStats(), ...p.stats } : current.stats
  return { ...current, balance: balance + bet, bet: 0, stats }
}

// generateBoard is deterministic before the first click, so SSR/client hydration matches
export const useGameStore = create<GameState>()(
  persist(
    (set) => ({
      board: generateBoard(BEGINNER),
      params: BEGINNER,
      balance: START_BALANCE,
      bet: 0,
      cashedOut: false,
      contracts: [],
      flagBlockedAt: null,
      lastClear: null,
      history: [],
      stats: emptyStats(),
      newGame: (params, bet = 0) =>
        set((s) => {
          const b = clampBet(bet, s.balance)
          return {
            board: generateBoard(params),
            params,
            bet: b,
            balance: s.balance - b,
            cashedOut: false,
            contracts: [],
            flagBlockedAt: null,
            lastClear: null,
            history: [],
          }
        }),
      placeBet: (amount) =>
        set((s) => {
          if (openedSafeCount(s.board) > 0 || s.bet > 0 || s.board.status !== 'playing' || s.cashedOut) return s
          const b = clampBet(amount, s.balance)
          return { bet: b, balance: s.balance - b, history: [...s.history, { type: 'bet' as const }] }
        }),
      open: (x, y) =>
        set((s) => {
          if (s.cashedOut) return s
          // Active density-up zones force their extra mines at lazy placement time.
          const zones: ForcedZone[] = s.board.minesPlaced
            ? []
            : s.contracts
                .filter((c) => c.status === 'active' && c.constraintId === 'density-up' && c.extraMines)
                .map((c) => ({ rect: c.rect, count: c.extraMines as number }))
          const next = withClearFx(s.contracts, withMimics(settle(s, openCell(s.board, x, y, Math.random, zones)), Math.random))
          // Engine no-op (already open / out of bounds / finished) leaves no history.
          if (next.board === s.board) return { ...next, flagBlockedAt: null }
          return {
            ...next,
            flagBlockedAt: null,
            // Multiplier recorded from the post-settle board — the value this open reached.
            history: [...s.history, { type: 'open' as const, x, y, multiplier: cumulativeMultiplier(next.board as Board) }],
          }
        }),
      flag: (x, y) =>
        set((s) => {
          if (s.cashedOut) return s
          const index = y * s.board.width + x
          // ponytail: active 계약만 enforce — break/clear는 파생 판정이라 자동 해제
          if (isFlagBlockedAt(index, s.contracts, s.board.width)) return { flagBlockedAt: index, lastClear: null }
          const board = toggleFlag(s.board, x, y)
          if (board === s.board) return { flagBlockedAt: null, lastClear: null }
          return {
            board,
            flagBlockedAt: null,
            lastClear: null,
            history: [...s.history, { type: 'flag' as const, x, y }],
          }
        }),
      chord: (x, y) =>
        set((s) => {
          if (s.cashedOut) return s
          const next = withClearFx(s.contracts, withMimics(settle(s, chord(s.board, x, y)), Math.random))
          if (next.board === s.board) return { ...next, flagBlockedAt: null }
          return {
            ...next,
            flagBlockedAt: null,
            history: [...s.history, { type: 'chord' as const, x, y, multiplier: cumulativeMultiplier(next.board as Board) }],
          }
        }),
      cashout: () =>
        set((s) => {
          if (s.board.status !== 'playing' || s.bet <= 0 || s.cashedOut) return s
          // Invariant: contracts are resolved only in settle() (i.e. after board
          // changes). Do NOT resolve here — cashout must pay only already-cleared
          // contracts, or sign-over-open zones would earn at cashout time.
          const multiplier = cumulativeMultiplier(s.board) * contractsMultiplier(s.contracts)
          return {
            balance: s.balance + Math.round(s.bet * multiplier),
            bet: 0,
            cashedOut: true,
            flagBlockedAt: null,
            lastClear: null,
            history: [...s.history, { type: 'cashout' as const, multiplier }],
            stats: recordCashout(s.stats, multiplier),
          }
        }),
      signContract: (request) =>
        set((s) => {
          if (s.board.status !== 'playing' || s.cashedOut) return s
          const def = CONSTRAINTS.find((c) => c.id === request.constraintId)
          if (def?.preStartOnly && s.board.minesPlaced) return s
          if (request.constraintId === 'mimic' && mimicRectTooLarge(request.rect)) return s
          // M05 tuning: cap the density claim at what the zone can physically
          // hold (one cell must stay safe) and recompute the bonus from the
          // capped count — otherwise a 1×1 zone could claim +3 mines' bonus.
          if (request.constraintId === 'density-up') {
            const cap = Math.max(0, request.rect.w * request.rect.h - 1)
            const extra = Math.min(request.extraMines ?? 0, cap)
            request = { ...request, extraMines: extra, multiplierBonus: extra * (def?.extraMinesBonus ?? 0.2) }
          }
          try {
            const contract = signContractEngine(s.board, s.contracts, request)
            // mineCount bumps once at signing so the multiplier curve, win check
            // and HUD counter all see the extra mines coherently. Actual placement
            // (and any exemption cap) reconciles mineCount inside openCell.
            // Invariant: only safe because preStartOnly guarantees opened === 0 here —
            // cumulativeMultiplier reprices from mineCount, so a mid-game bump would
            // retroactively reprice already-opened cells (exploit).
            const extra = contract.constraintId === 'density-up' ? (contract.extraMines ?? 0) : 0
            return {
              contracts: [...s.contracts, contract],
              board: extra > 0 ? { ...s.board, mineCount: s.board.mineCount + extra } : s.board,
              flagBlockedAt: null,
              lastClear: null,
              history: [...s.history, { type: 'sign' as const, constraintId: request.constraintId, rect: request.rect }],
              stats: recordSign(s.stats),
            }
          } catch {
            // ponytail: invalid sign (out of bounds / nesting cap) is a no-op — UI (#6) pre-validates
            return s
          }
        }),
      breakContract: (id) =>
        set((s) => {
          if (s.board.status !== 'playing' || s.cashedOut) return s
          const target = s.contracts.find((c) => c.id === id && c.status === 'active')
          return {
            contracts: breakContractEngine(s.contracts, id),
            flagBlockedAt: null,
            lastClear: null,
            // Only an actual active→broken transition is a choice worth logging.
            ...(target && {
              history: [...s.history, { type: 'break' as const, constraintId: target.constraintId }],
            }),
          }
        }),
      // ponytail: free refill, no cooldown — virtual points only (PRD 2.2)
      refill: () => set((s) => (s.balance <= 0 && s.bet === 0 ? { balance: START_BALANCE } : s)),
      // Scan (#12): buy-and-use, no inventory. Engine no-op (pre-placement /
      // not hidden / already scanned / finished) must not charge.
      scan: (x, y) =>
        set((s) => {
          if (s.cashedOut) return s
          const board = scanEngine(s.board, x, y)
          if (board === s.board) return s
          const cost = scanCost(s.board, s.bet)
          if (s.balance < cost) return s
          return {
            board,
            balance: s.balance - cost,
            flagBlockedAt: null,
            lastClear: null,
            history: [...s.history, { type: 'scan' as const, x, y }],
          }
        }),
    }),
    {
      name: STORAGE_KEY,
      // Persist the bet too: the board isn't persisted, so an unresolved
      // mid-round stake is refunded on reload instead of silently burned.
      partialize: (s) => ({ balance: s.balance, bet: s.bet, stats: s.stats }),
      merge: mergePersisted,
    },
  ),
)
