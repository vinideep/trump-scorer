'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeTotals,
  formatSigned,
  getRoundMeta,
  getWinners,
  ROUND_CARDS,
  scoreEntry,
  SUBTOTAL_CHECKPOINTS,
  type Direction,
  type GameRecord,
  type PlayerRef,
  type RoundRecord,
} from '@/lib/game-engine';

interface RosterPlayer {
  id: number;
  name: string;
  gamesPlayed: number;
  wins: number;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
}

type ViewMode = 'setup' | 'play' | 'history';
type RoundPhase = 'bid' | 'won';
type MobilePlayTab = 'scorer' | 'sheet';

function haptic(ms = 10) {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    navigator.vibrate(ms);
  }
}

export default function TrumpScorerPage() {
  const [view, setView] = useState<ViewMode>('setup');
  const [mobileTab, setMobileTab] = useState<MobilePlayTab>('scorer');
  const [roster, setRoster] = useState<RosterPlayer[]>([]);
  const [games, setGames] = useState<GameRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncState, setSyncState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [pendingRetry, setPendingRetry] = useState<{ game: GameRecord; rounds: RoundRecord[] } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Screen wake lock (optional convenience for table play)
  const [keepAwake, setKeepAwake] = useState(false);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);

  // Setup state
  const [seats, setSeats] = useState<(PlayerRef | null)[]>([null, null, null, null, null]);
  const [firstPlayerIdx, setFirstPlayerIdx] = useState<number>(0);
  const [initialDir, setInitialDir] = useState<Direction>('CW');
  const [newPlayerName, setNewPlayerName] = useState('');
  const [rosterFilter, setRosterFilter] = useState('');
  const [manageRoster, setManageRoster] = useState(false);

  // Active game state
  const [activeGame, setActiveGame] = useState<GameRecord | null>(null);
  const [phase, setPhase] = useState<RoundPhase>('bid');
  const [draftBids, setDraftBids] = useState<(number | null)[]>([null, null, null, null, null]);
  const [draftWon, setDraftWon] = useState<(number | null)[]>([null, null, null, null, null]);
  const [focusedTurnPos, setFocusedTurnPos] = useState<number>(0);
  const rowRefs = useRef<Record<number, HTMLDivElement | null>>({});

  // Modals
  const [showSchedule, setShowSchedule] = useState(false);
  const [editingRoundIdx, setEditingRoundIdx] = useState<number | null>(null);
  const [editBids, setEditBids] = useState<number[]>([0, 0, 0, 0, 0]);
  const [editWon, setEditWon] = useState<number[]>([0, 0, 0, 0, 0]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 2600);
  }, []);

  const loadAllData = useCallback(async () => {
    setLoading(true);
    try {
      const [pRes, gRes] = await Promise.all([fetch('/api/players'), fetch('/api/games')]);
      const pData = await pRes.json();
      const gData = await gRes.json();
      if (Array.isArray(pData.players)) setRoster(pData.players);
      if (Array.isArray(gData.games)) setGames(gData.games);
    } catch {
      showToast('Could not reach database. Check DATABASE_URL.');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadAllData();
  }, [loadAllData]);

  // Manage Screen Wake Lock
  const toggleWakeLock = async () => {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) {
      showToast('Keep-awake not supported on this browser');
      return;
    }
    if (keepAwake) {
      try {
        await wakeLockRef.current?.release();
      } catch {
        // ignore release error
      }
      wakeLockRef.current = null;
      setKeepAwake(false);
      showToast('Screen sleep restored');
      return;
    }
    try {
      wakeLockRef.current = await nav.wakeLock.request('screen');
      setKeepAwake(true);
      showToast('Screen will stay awake during play');
    } catch {
      showToast('Could not enable screen awake');
    }
  };

  useEffect(() => {
    return () => {
      wakeLockRef.current?.release().catch(() => {});
    };
  }, []);

  // --- Roster Management & 1-Tap Selection ---

  const filteredRoster = useMemo(() => {
    const q = rosterFilter.trim().toLowerCase();
    if (!q) return roster;
    return roster.filter((p) => p.name.toLowerCase().includes(q));
  }, [roster, rosterFilter]);

  const toggleRosterPlayer = (player: RosterPlayer) => {
    haptic(8);
    const existingSeat = seats.findIndex((s) => s?.id === player.id);
    if (existingSeat !== -1) {
      const next = [...seats];
      next[existingSeat] = null;
      setSeats(next);
      return;
    }
    const emptyIdx = seats.findIndex((s) => s === null);
    if (emptyIdx === -1) {
      showToast('All 5 seats are filled. Tap a player to unseat first.');
      return;
    }
    const next = [...seats];
    next[emptyIdx] = { id: player.id, name: player.name };
    setSeats(next);
  };

  const applyLastFivePlayers = () => {
    const lastGame = games[0];
    if (!lastGame || lastGame.players.length !== 5) return;
    haptic(12);
    setSeats(lastGame.players.map((p) => ({ id: p.id, name: p.name })));
    showToast('Loaded last game lineup');
  };

  const handleAddPlayer = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newPlayerName.trim();
    if (!trimmed || isSubmitting) return;

    setIsSubmitting(true);
    setSyncState('saving');
    try {
      const res = await fetch('/api/players', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Could not add player');
        setSyncState('error');
        return;
      }
      const created: RosterPlayer = data.player;
      setRoster((prev) =>
        [...prev, created].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
      );
      setNewPlayerName('');
      setSyncState('saved');

      const emptyIdx = seats.findIndex((s) => s === null);
      if (emptyIdx !== -1) {
        const next = [...seats];
        next[emptyIdx] = { id: created.id, name: created.name };
        setSeats(next);
      }
      showToast(`Added "${created.name}"`);
    } catch {
      setSyncState('error');
      showToast('Network error adding player');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeletePlayer = async (player: RosterPlayer) => {
    setSyncState('saving');
    try {
      const res = await fetch(`/api/players/${player.id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error();
      setRoster((prev) => prev.filter((p) => p.id !== player.id));
      setSeats((prev) => prev.map((s) => (s?.id === player.id ? null : s)));
      setSyncState('saved');
      showToast(`Removed "${player.name}"`);
    } catch {
      setSyncState('error');
      showToast('Failed to delete player');
    }
  };

  const swapSeats = (idxA: number, idxB: number) => {
    if (idxB < 0 || idxB > 4) return;
    haptic(8);
    const next = [...seats];
    [next[idxA], next[idxB]] = [next[idxB], next[idxA]];
    setSeats(next);
  };

  const allFiveSeated = seats.every((s) => s !== null);

  // --- Start / Resume / Sync Games ---

  const resetRoundDrafts = () => {
    setPhase('bid');
    setDraftBids([null, null, null, null, null]);
    setDraftWon([null, null, null, null, null]);
    setFocusedTurnPos(0);
  };

  const handleStartGame = async () => {
    if (!allFiveSeated || isSubmitting) return;
    haptic(15);
    setIsSubmitting(true);
    setSyncState('saving');
    try {
      const res = await fetch('/api/games', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          players: seats as PlayerRef[],
          first_player_idx: firstPlayerIdx,
          initial_dir: initialDir,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setActiveGame(data.game);
      setGames((prev) => [data.game, ...prev]);
      resetRoundDrafts();
      setMobileTab('scorer');
      setView('play');
      setSyncState('saved');
    } catch {
      setSyncState('error');
      showToast('Failed to create game in database');
    } finally {
      setIsSubmitting(false);
    }
  };

  const persistRounds = async (game: GameRecord, nextRounds: RoundRecord[]) => {
    const optimistic: GameRecord = {
      ...game,
      rounds: nextRounds,
      status: nextRounds.length >= 19 ? 'completed' : 'active',
      winner_names: getWinners(game.players, nextRounds),
    };
    setActiveGame(optimistic);
    setGames((prev) => prev.map((g) => (g.id === game.id ? optimistic : g)));
    setSyncState('saving');
    setPendingRetry(null);

    try {
      const res = await fetch(`/api/games/${game.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rounds: nextRounds }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error();
      setActiveGame(data.game);
      setGames((prev) => prev.map((g) => (g.id === game.id ? data.game : g)));
      setSyncState('saved');
      if (data.game.status === 'completed') {
        loadAllData();
      }
    } catch {
      setSyncState('error');
      setPendingRetry({ game, rounds: nextRounds });
      showToast('Save failed — tap Retry in top bar');
    }
  };

  const handleRetrySave = async () => {
    if (!pendingRetry || isSubmitting) return;
    setIsSubmitting(true);
    await persistRounds(pendingRetry.game, pendingRetry.rounds);
    setIsSubmitting(false);
  };

  const handleDeleteGame = async (gameId: number) => {
    try {
      await fetch(`/api/games/${gameId}`, { method: 'DELETE' });
      setGames((prev) => prev.filter((g) => g.id !== gameId));
      if (activeGame?.id === gameId) {
        setActiveGame(null);
        setView('setup');
      }
      showToast('Game deleted');
    } catch {
      showToast('Failed to delete game');
    }
  };

  const openGame = (game: GameRecord) => {
    setActiveGame(game);
    resetRoundDrafts();
    setMobileTab(game.status === 'completed' ? 'sheet' : 'scorer');
    setView('play');
  };

  // --- Active Round Calculations ---

  const currentRoundIdx = activeGame ? activeGame.rounds.length : 0;
  const isCompleted = activeGame ? activeGame.rounds.length >= 19 : false;

  const currentMeta = useMemo(() => {
    if (!activeGame || isCompleted) return null;
    return getRoundMeta(currentRoundIdx, activeGame.first_player_idx, activeGame.initial_dir);
  }, [activeGame, currentRoundIdx, isCompleted]);

  const liveTotals = useMemo(() => {
    if (!activeGame) return [0, 0, 0, 0, 0];
    return computeTotals(activeGame.rounds);
  }, [activeGame]);

  const topLiveScore = useMemo(() => Math.max(...liveTotals), [liveTotals]);

  const bidsEnteredCount = draftBids.filter((v) => v !== null).length;
  const sumBids = draftBids.reduce<number>((acc, v) => acc + (v ?? 0), 0);
  const allBidsEntered = bidsEnteredCount === 5;

  const wonEnteredCount = draftWon.filter((v) => v !== null).length;
  const sumWon = draftWon.reduce<number>((acc, v) => acc + (v ?? 0), 0);
  const allWonEntered = wonEnteredCount === 5;
  const remainingTricks = currentMeta ? currentMeta.cards - sumWon : 0;

  const singleUnfilledWonSeat = useMemo(() => {
    if (wonEnteredCount !== 4) return null;
    const idx = draftWon.findIndex((v) => v === null);
    return idx === -1 ? null : idx;
  }, [draftWon, wonEnteredCount]);

  const focusNextRow = (nextPos: number) => {
    setFocusedTurnPos(nextPos);
    const el = rowRefs.current[nextPos];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };

  const handlePickBid = (seatIdx: number, turnPos: number, val: number) => {
    haptic(8);
    const next = [...draftBids];
    next[seatIdx] = val;
    setDraftBids(next);
    if (turnPos < 4) focusNextRow(turnPos + 1);
  };

  const handlePickWon = (seatIdx: number, turnPos: number, val: number) => {
    haptic(8);
    const next = [...draftWon];
    next[seatIdx] = val;
    setDraftWon(next);
    if (turnPos < 4) focusNextRow(turnPos + 1);
  };

  const handleSetRemainingToZero = () => {
    haptic(10);
    setDraftWon((prev) => prev.map((v) => (v === null ? 0 : v)));
  };

  const handleAutoFillLastWon = () => {
    if (singleUnfilledWonSeat === null || remainingTricks < 0) return;
    haptic(12);
    setDraftWon((prev) => {
      const next = [...prev];
      next[singleUnfilledWonSeat] = remainingTricks;
      return next;
    });
  };

  const handleClearCurrentPhase = () => {
    haptic(8);
    if (phase === 'bid') {
      setDraftBids([null, null, null, null, null]);
    } else {
      setDraftWon([null, null, null, null, null]);
    }
    setFocusedTurnPos(0);
  };

  const handleConfirmRound = async () => {
    if (!activeGame || !currentMeta || isSubmitting) return;
    if (!allBidsEntered || !allWonEntered || sumWon !== currentMeta.cards) return;

    haptic(18);
    setIsSubmitting(true);
    const record: RoundRecord = {
      roundNumber: currentMeta.roundNumber,
      cards: currentMeta.cards,
      bids: draftBids as number[],
      won: draftWon as number[],
    };
    resetRoundDrafts();
    await persistRounds(activeGame, [...activeGame.rounds, record]);
    setIsSubmitting(false);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleUndoLastRound = async () => {
    if (!activeGame || activeGame.rounds.length === 0 || isSubmitting) return;
    haptic(14);
    setIsSubmitting(true);
    const nextRounds = activeGame.rounds.slice(0, -1);
    resetRoundDrafts();
    await persistRounds(activeGame, nextRounds);
    setIsSubmitting(false);
    showToast(`Undid Round ${activeGame.rounds.length}`);
  };

  // --- Inline Round Editor ---

  const openRoundEditor = (roundIdx: number) => {
    if (!activeGame) return;
    haptic(8);
    const r = activeGame.rounds[roundIdx];
    setEditingRoundIdx(roundIdx);
    setEditBids([...r.bids]);
    setEditWon([...r.won]);
  };

  const saveEditedRound = async () => {
    if (!activeGame || editingRoundIdx === null || isSubmitting) return;
    const cards = ROUND_CARDS[editingRoundIdx];
    const totalWon = editWon.reduce((a, b) => a + b, 0);
    if (totalWon !== cards) {
      showToast(`Total tricks won must equal ${cards} (currently ${totalWon})`);
      return;
    }
    setIsSubmitting(true);
    const nextRounds = activeGame.rounds.map((r, idx) =>
      idx === editingRoundIdx ? { ...r, bids: [...editBids], won: [...editWon] } : r
    );
    setEditingRoundIdx(null);
    await persistRounds(activeGame, nextRounds);
    setIsSubmitting(false);
    showToast(`Updated Round ${editingRoundIdx + 1}`);
  };

  // --- WhatsApp Summary Copy ---

  const copySummary = () => {
    if (!activeGame) return;
    const totals = computeTotals(activeGame.rounds);
    const ranked = activeGame.players
      .map((p, idx) => ({ name: p.name, score: totals[idx] }))
      .sort((a, b) => b.score - a.score);

    const lines = [
      `🃏 *Trump Game Result (${activeGame.rounds.length}/19 Rounds)*`,
      ...ranked.map((r, i) => `${i === 0 ? '🏆' : `${i + 1}.`} ${r.name}: ${formatSigned(r.score)}`),
    ];
    navigator.clipboard?.writeText(lines.join('\n'));
    showToast('Summary copied for WhatsApp!');
  };

  // Setup preview meta
  const r1Preview = getRoundMeta(0, firstPlayerIdx, initialDir);
  const r11Preview = getRoundMeta(10, firstPlayerIdx, initialDir);
  const activeSavedGame = games.find((g) => g.status === 'active');

  return (
    <div className="app-shell">
      {/* Top Navigation */}
      <header className="topbar">
        <div className="brand-group">
          <span className="brand">🃏 Trump</span>
          {syncState === 'saving' && <span className="sync-pill saving">Saving…</span>}
          {syncState === 'saved' && <span className="sync-pill">Saved ✓</span>}
          {syncState === 'error' && pendingRetry ? (
            <button className="sync-pill error" onClick={handleRetrySave}>
              Retry Save ↻
            </button>
          ) : (
            syncState === 'error' && <span className="sync-pill error">DB Error</span>
          )}
        </div>

        <div className="nav-actions">
          {view === 'play' && (
            <button
              className={`btn btn-sm ${keepAwake ? 'btn-amber' : ''}`}
              onClick={toggleWakeLock}
              title="Keep screen awake"
            >
              {keepAwake ? '☀️ Awake' : '🌙'}
            </button>
          )}
          <button
            className={`btn btn-sm ${view === 'setup' ? 'btn-blue' : ''}`}
            onClick={() => setView('setup')}
          >
            + New
          </button>
          {activeGame && (
            <button
              className={`btn btn-sm ${view === 'play' ? 'btn-blue' : ''}`}
              onClick={() => setView('play')}
            >
              Play ({activeGame.rounds.length}/19)
            </button>
          )}
          <button
            className={`btn btn-sm ${view === 'history' ? 'btn-blue' : ''}`}
            onClick={() => setView('history')}
          >
            History ({games.length})
          </button>
        </div>
      </header>

      {/* ==================== SETUP VIEW ==================== */}
      {view === 'setup' && (
        <>
          {activeSavedGame && activeSavedGame.id !== activeGame?.id && (
            <div className="card" style={{ borderColor: 'var(--amber)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <strong>Resume unfinished game?</strong>
                  <div className="muted">
                    {activeSavedGame.players.map((p) => p.name).join(', ')} • Round {activeSavedGame.rounds.length}/19
                  </div>
                </div>
                <button className="btn btn-primary btn-sm" onClick={() => openGame(activeSavedGame)}>
                  Resume →
                </button>
              </div>
            </div>
          )}

          {/* Step 1: Seats & Tap-to-Select Roster */}
          <section className="card">
            <div className="card-title">
              <span>1. Tap 5 Players in Seating Order</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {games.length > 0 && (
                  <button className="btn btn-sm btn-amber" onClick={applyLastFivePlayers}>
                    ⚡ Same 5 as Last
                  </button>
                )}
                <button
                  className="btn btn-sm"
                  onClick={() => setSeats([null, null, null, null, null])}
                >
                  Clear
                </button>
                <button
                  className={`btn btn-sm ${manageRoster ? 'btn-danger' : ''}`}
                  onClick={() => setManageRoster((v) => !v)}
                >
                  {manageRoster ? 'Done' : 'Edit Roster'}
                </button>
              </div>
            </div>

            {/* Compact 5 Seat Slots */}
            <div className="seats-strip">
              {seats.map((seat, idx) => (
                <div key={idx} className={`seat-card ${seat ? 'filled' : ''}`}>
                  <div className="seat-top">
                    <span className="seat-badge-num">{idx + 1}</span>
                    {seat && (
                      <div className="seat-controls">
                        <button
                          className="icon-btn"
                          disabled={idx === 0}
                          onClick={() => swapSeats(idx, idx - 1)}
                          title="Move left"
                        >
                          ◀
                        </button>
                        <button
                          className="icon-btn"
                          disabled={idx === 4}
                          onClick={() => swapSeats(idx, idx + 1)}
                          title="Move right"
                        >
                          ▶
                        </button>
                        <button
                          className="icon-btn"
                          onClick={() => {
                            const next = [...seats];
                            next[idx] = null;
                            setSeats(next);
                          }}
                          title="Remove"
                        >
                          ✕
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="seat-name">
                    {seat ? seat.name : <span className="muted">Tap below…</span>}
                  </div>
                </div>
              ))}
            </div>

            {/* Saved Player Database Chips */}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 8,
              }}
            >
              <span style={{ fontSize: '0.78rem', fontWeight: 800, color: 'var(--muted)' }}>
                SAVED ROSTER ({roster.length}) — TAP TO SEAT
              </span>
              {roster.length > 8 && (
                <input
                  className="text-input"
                  style={{ maxWidth: 160, padding: '6px 10px', fontSize: '0.8rem' }}
                  placeholder="Filter players…"
                  value={rosterFilter}
                  onChange={(e) => setRosterFilter(e.target.value)}
                />
              )}
            </div>

            {loading ? (
              <p className="muted">Loading players from database…</p>
            ) : filteredRoster.length === 0 ? (
              <p className="muted">
                {roster.length === 0
                  ? 'No saved players yet. Add your friends once below, then tap to select anytime.'
                  : 'No matching players.'}
              </p>
            ) : (
              <div className="roster-grid">
                {filteredRoster.map((player) => {
                  const seatIndex = seats.findIndex((s) => s?.id === player.id);
                  const isSelected = seatIndex !== -1;
                  return (
                    <div
                      key={player.id}
                      className={`roster-chip ${isSelected ? 'selected' : ''}`}
                      onClick={() => !manageRoster && toggleRosterPlayer(player)}
                      style={{ cursor: manageRoster ? 'default' : 'pointer' }}
                    >
                      {isSelected && <span className="chip-badge">#{seatIndex + 1}</span>}
                      <span>{player.name}</span>
                      {player.gamesPlayed > 0 && (
                        <span className="chip-meta">
                          {player.wins}W/{player.gamesPlayed}G
                        </span>
                      )}
                      {manageRoster && (
                        <button
                          className="chip-del"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeletePlayer(player);
                          }}
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* Add New Player to DB */}
            <form className="add-player-row" onSubmit={handleAddPlayer}>
              <input
                className="text-input"
                type="text"
                placeholder="Add new player name to database…"
                value={newPlayerName}
                onChange={(e) => setNewPlayerName(e.target.value)}
                maxLength={32}
              />
              <button className="btn btn-primary" type="submit" disabled={!newPlayerName.trim() || isSubmitting}>
                + Add
              </button>
            </form>
          </section>

          {/* Step 2: Round 1 Starter & Initial Direction */}
          <section className="card">
            <div className="card-title">2. Round 1 Starter & Direction</div>

            <div style={{ marginBottom: 12 }}>
              <div className="muted" style={{ marginBottom: 6 }}>
                Who plays 1st in Round 1?
              </div>
              <div className="pill-row">
                {seats.map((seat, idx) => (
                  <button
                    key={idx}
                    className={`pill-btn ${firstPlayerIdx === idx ? 'active' : ''}`}
                    onClick={() => {
                      haptic(8);
                      setFirstPlayerIdx(idx);
                    }}
                  >
                    {seat ? seat.name : `Seat ${idx + 1}`}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ marginBottom: 14 }}>
              <div className="muted" style={{ marginBottom: 6, fontWeight: 700 }}>
                INITIAL ROTATION DIRECTION
              </div>
              <div className="dir-segment">
                <button
                  className={`dir-btn ${initialDir === 'CW' ? 'active' : ''}`}
                  onClick={() => {
                    haptic(8);
                    setInitialDir('CW');
                  }}
                >
                  <span>↻ Clockwise</span>
                  <small>Flips to ↺ ACW after R10</small>
                </button>
                <button
                  className={`dir-btn ${initialDir === 'ACW' ? 'active' : ''}`}
                  onClick={() => {
                    haptic(8);
                    setInitialDir('ACW');
                  }}
                >
                  <span>↺ Anti-Clockwise</span>
                  <small>Flips to ↻ CW after R10</small>
                </button>
              </div>
            </div>

            <div className="preview-box" style={{ marginBottom: 14 }}>
              <div className="preview-header">
                <span>ROUND 1 PREVIEW (10 CARDS)</span>
                <span className="muted">
                  {r1Preview.activeDir === 'CW' ? '↻ Clockwise' : '↺ Anti-Clockwise'}
                </span>
              </div>

              <div className="preview-roles">
                <div className="role-card serving">
                  <span>🃏 Serving</span>
                  <strong>
                    {seats[r1Preview.serverIdx]?.name ?? `Seat ${r1Preview.serverIdx + 1}`}
                  </strong>
                </div>
                <div className="role-card starter">
                  <span>▶ 1st Player</span>
                  <strong>
                    {seats[r1Preview.starterIdx]?.name ?? `Seat ${r1Preview.starterIdx + 1}`}
                  </strong>
                </div>
              </div>

              <div className="order-strip">
                {r1Preview.turnOrder.map((i) => seats[i]?.name ?? `Player ${i + 1}`).join(' → ')}
              </div>

              <div className="reversal-note">
                🔄 Rotation reverses after Round 10 (1 card) → Round 11 (
                {r11Preview.activeDir === 'CW' ? '↻ Clockwise' : '↺ Anti-Clockwise'}): 🃏{' '}
                {seats[r11Preview.serverIdx]?.name ?? `Seat ${r11Preview.serverIdx + 1}`} serves to ▶{' '}
                {seats[r11Preview.starterIdx]?.name ?? `Seat ${r11Preview.starterIdx + 1}`}
              </div>
            </div>

            <button
              className="btn btn-primary"
              style={{ width: '100%', padding: '14px', fontSize: '1rem' }}
              disabled={!allFiveSeated || isSubmitting}
              onClick={handleStartGame}
            >
              {isSubmitting
                ? 'Starting…'
                : allFiveSeated
                ? 'Start 19-Round Game →'
                : `Select ${seats.filter((s) => !s).length} more player(s)`}
            </button>
          </section>
        </>
      )}

      {/* ==================== PLAY VIEW ==================== */}
      {view === 'play' && activeGame && (
        <>
          {/* Live Always-Visible 5-Player Standings Strip */}
          <div className="live-strip">
            {activeGame.players.map((p, idx) => {
              const score = liveTotals[idx];
              const isLeader = activeGame.rounds.length > 0 && score === topLiveScore;
              const isServing = currentMeta?.serverIdx === idx;
              const isStarter = currentMeta?.starterIdx === idx;
              return (
                <div key={p.id} className={`live-player-pill ${isLeader ? 'leader' : ''}`}>
                  <div className="live-player-name">
                    {isLeader ? '👑 ' : ''}
                    {p.name}
                  </div>
                  <div className={`live-player-score ${score > 0 ? 'pos' : score < 0 ? 'neg' : ''}`}>
                    {formatSigned(score)}
                  </div>
                  <div className="live-player-role">
                    {isServing && <span style={{ color: 'var(--gold-text)' }}>🃏 SERVE</span>}
                    {isStarter && <span style={{ color: 'var(--accent)' }}>▶ 1ST</span>}
                  </div>
                </div>
              );
            })}
          </div>

          {/* 19-Round Progress Bar with Round 10/11 Reversal Marker */}
          <div className="progress-track" title={`Completed ${activeGame.rounds.length} of 19 rounds`}>
            <div
              className="progress-fill"
              style={{ width: `${(activeGame.rounds.length / 19) * 100}%` }}
            />
            <div className="progress-mid-mark" title="Rotation Reverses after Round 10" />
          </div>

          {/* Mobile View Switcher (Hidden on Desktop >= 920px) */}
          <div className="mobile-tabs">
            <button
              className={`mobile-tab-btn ${mobileTab === 'scorer' ? 'active' : ''}`}
              onClick={() => setMobileTab('scorer')}
            >
              {isCompleted
                ? '🏆 Result'
                : `🎯 Round ${currentMeta?.roundNumber} (${currentMeta?.cards}c)`}
            </button>
            <button
              className={`mobile-tab-btn ${mobileTab === 'sheet' ? 'active' : ''}`}
              onClick={() => setMobileTab('sheet')}
            >
              📓 Score Sheet ({activeGame.rounds.length}/19)
            </button>
          </div>

          <div className="play-layout">
            {/* Left Column: Active Round Scorer OR Podium */}
            <div className={mobileTab === 'sheet' ? 'mobile-hidden' : ''}>
              {!isCompleted && currentMeta ? (
                <section className="card">
                  <div className="card-title">
                    <span>
                      Round {currentMeta.roundNumber}/19 •{' '}
                      <span style={{ color: 'var(--accent)' }}>
                        {currentMeta.cards} {currentMeta.cards === 1 ? 'Card' : 'Cards'}
                      </span>
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button className="btn btn-sm" onClick={() => setShowSchedule(true)}>
                        📅 Schedule
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        disabled={activeGame.rounds.length === 0 || isSubmitting}
                        onClick={handleUndoLastRound}
                      >
                        ↩ Undo
                      </button>
                    </div>
                  </div>

                  {currentMeta.roundNumber === 11 && (
                    <div className="reversal-banner">
                      🔄 Rotation Reversed! Now playing{' '}
                      {currentMeta.activeDir === 'CW' ? '↻ Clockwise' : '↺ Anti-Clockwise'}.
                    </div>
                  )}

                  <div className="role-banner">
                    <span className="badge badge-amber">
                      🃏 Serving: {activeGame.players[currentMeta.serverIdx].name}
                    </span>
                    <span className="badge badge-green">
                      ▶ 1st: {activeGame.players[currentMeta.starterIdx].name}
                    </span>
                    <span className="badge badge-blue">
                      {currentMeta.activeDir === 'CW' ? '↻ CW' : '↺ ACW'}
                    </span>
                  </div>

                  {/* Phase Switcher */}
                  <div className="phase-switch">
                    <button
                      className={`phase-btn ${phase === 'bid' ? 'active' : ''} ${
                        allBidsEntered && phase !== 'bid' ? 'done' : ''
                      }`}
                      onClick={() => setPhase('bid')}
                    >
                      1. Calls {allBidsEntered ? `✓ (${sumBids})` : `(${bidsEnteredCount}/5)`}
                    </button>
                    <button
                      className={`phase-btn ${phase === 'won' ? 'active' : ''}`}
                      disabled={!allBidsEntered}
                      onClick={() => {
                        setPhase('won');
                        setFocusedTurnPos(0);
                      }}
                    >
                      2. Won ({sumWon}/{currentMeta.cards})
                    </button>
                  </div>

                  {/* Quick Status & Helper Bar */}
                  <div className="quick-bar">
                    {phase === 'bid' ? (
                      <>
                        <span>
                          Total Called: <strong>{sumBids}</strong> / {currentMeta.cards} cards
                        </span>
                        {bidsEnteredCount > 0 && (
                          <button className="btn btn-sm btn-ghost" onClick={handleClearCurrentPhase}>
                            Clear Calls
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        <span>
                          Left to assign:{' '}
                          <strong
                            style={{
                              color: remainingTricks === 0 ? 'var(--accent)' : 'var(--amber)',
                            }}
                          >
                            {remainingTricks}
                          </strong>
                        </span>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {singleUnfilledWonSeat !== null && remainingTricks >= 0 && (
                            <button className="btn btn-sm btn-amber" onClick={handleAutoFillLastWon}>
                              ⚡ Fill {activeGame.players[singleUnfilledWonSeat].name} = {remainingTricks}
                            </button>
                          )}
                          {remainingTricks === 0 && !allWonEntered && singleUnfilledWonSeat === null && (
                            <button className="btn btn-sm btn-primary" onClick={handleSetRemainingToZero}>
                              Set rest to 0
                            </button>
                          )}
                          {wonEnteredCount > 0 && (
                            <button className="btn btn-sm btn-ghost" onClick={handleClearCurrentPhase}>
                              Reset
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </div>

                  {/* Phase 1: Bidding */}
                  {phase === 'bid' &&
                    currentMeta.turnOrder.map((seatIdx, turnPos) => {
                      const player = activeGame.players[seatIdx];
                      const val = draftBids[seatIdx];
                      return (
                        <div
                          key={seatIdx}
                          ref={(el) => {
                            rowRefs.current[turnPos] = el;
                          }}
                          className={`turn-row ${val !== null ? 'entered' : ''} ${
                            focusedTurnPos === turnPos ? 'active-focus' : ''
                          }`}
                          onClick={() => setFocusedTurnPos(turnPos)}
                        >
                          <div className="turn-row-head">
                            <div className="turn-name">
                              <span className="turn-index">{turnPos + 1}</span>
                              <span>{player.name}</span>
                              {seatIdx === currentMeta.starterIdx && (
                                <span className="badge badge-green">1st</span>
                              )}
                              {seatIdx === currentMeta.serverIdx && (
                                <span className="badge badge-amber">Serving</span>
                              )}
                            </div>
                            <span className="muted">
                              Call:{' '}
                              <strong style={{ color: val !== null ? 'var(--accent)' : undefined }}>
                                {val === null ? '—' : val}
                              </strong>
                            </span>
                          </div>
                          <div
                            className={`num-grid ${currentMeta.cards <= 5 ? 'compact-cols' : ''}`}
                          >
                            {Array.from({ length: currentMeta.cards + 1 }, (_, n) => (
                              <button
                                key={n}
                                className={`num-btn ${val === n ? 'selected' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handlePickBid(seatIdx, turnPos, n);
                                }}
                              >
                                {n}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}

                  {/* Phase 2: Tricks Won */}
                  {phase === 'won' &&
                    currentMeta.turnOrder.map((seatIdx, turnPos) => {
                      const player = activeGame.players[seatIdx];
                      const bid = draftBids[seatIdx] ?? 0;
                      const won = draftWon[seatIdx];
                      const otherWon = sumWon - (won ?? 0);
                      const maxAllowed = currentMeta.cards - otherWon;
                      const unfilledOthers = draftWon.filter(
                        (v, i) => i !== seatIdx && v === null
                      ).length;
                      const exactForLast = unfilledOthers === 0 ? maxAllowed : null;
                      const preview = won !== null ? scoreEntry(bid, won) : null;

                      return (
                        <div
                          key={seatIdx}
                          ref={(el) => {
                            rowRefs.current[turnPos] = el;
                          }}
                          className={`turn-row ${won !== null ? 'entered' : ''} ${
                            focusedTurnPos === turnPos ? 'active-focus' : ''
                          }`}
                          onClick={() => setFocusedTurnPos(turnPos)}
                        >
                          <div className="turn-row-head">
                            <div className="turn-name">
                              <span className="turn-index">{turnPos + 1}</span>
                              <span>{player.name}</span>
                              <span className="badge badge-blue">Called {bid}</span>
                            </div>
                            {preview ? (
                              <span
                                style={{
                                  fontWeight: 900,
                                  fontSize: '0.9rem',
                                  color: preview.hit ? 'var(--accent)' : 'var(--red)',
                                }}
                              >
                                {preview.notation} ({formatSigned(preview.delta)})
                              </span>
                            ) : (
                              <span className="muted">Blue bar = Call</span>
                            )}
                          </div>
                          <div
                            className={`num-grid ${currentMeta.cards <= 5 ? 'compact-cols' : ''}`}
                          >
                            {Array.from({ length: currentMeta.cards + 1 }, (_, n) => {
                              const disabled = n > maxAllowed;
                              const isExactHint = exactForLast === n && won !== n;
                              const isBidMatch = n === bid;
                              return (
                                <button
                                  key={n}
                                  disabled={disabled}
                                  className={`num-btn ${won === n ? 'selected' : ''} ${
                                    isBidMatch ? 'bid-marker' : ''
                                  } ${isExactHint ? 'exact-hint' : ''}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handlePickWon(seatIdx, turnPos, n);
                                  }}
                                >
                                  {n}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}

                  {/* Sticky Action Bar (Mobile thumb-reach, inline on Desktop) */}
                  <div className="sticky-action-bar">
                    <div className="sticky-action-inner">
                      <div className="sticky-meta">
                        {phase === 'bid' ? (
                          <>
                            <strong>Calls: {bidsEnteredCount}/5</strong>
                            <span className="muted">Sum: {sumBids}</span>
                          </>
                        ) : (
                          <>
                            <strong>
                              Tricks: {sumWon}/{currentMeta.cards}
                            </strong>
                            <span className="muted">
                              {remainingTricks === 0 ? 'Exact ✓' : `${remainingTricks} left`}
                            </span>
                          </>
                        )}
                      </div>

                      {phase === 'bid' ? (
                        <button
                          className="btn btn-primary sticky-cta"
                          disabled={!allBidsEntered}
                          onClick={() => {
                            haptic(12);
                            setPhase('won');
                            setFocusedTurnPos(0);
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                          }}
                        >
                          {allBidsEntered
                            ? `Lock Calls (${sumBids}) → Tricks Won`
                            : `Enter ${5 - bidsEnteredCount} more call(s)`}
                        </button>
                      ) : (
                        <button
                          className="btn btn-primary sticky-cta"
                          disabled={!allWonEntered || sumWon !== currentMeta.cards || isSubmitting}
                          onClick={handleConfirmRound}
                        >
                          {isSubmitting
                            ? 'Saving…'
                            : sumWon === currentMeta.cards && allWonEntered
                            ? `Save Round ${currentMeta.roundNumber} ✓`
                            : `Assign all ${currentMeta.cards} tricks (${sumWon}/${currentMeta.cards})`}
                        </button>
                      )}
                    </div>
                  </div>
                </section>
              ) : (
                /* Game Complete Podium */
                <section className="card">
                  <div className="card-title">
                    <span>🏆 Match Complete!</span>
                    <button
                      className="btn btn-sm btn-danger"
                      disabled={isSubmitting}
                      onClick={handleUndoLastRound}
                    >
                      ↩ Undo Round 19
                    </button>
                  </div>

                  {(() => {
                    const totals = computeTotals(activeGame.rounds);
                    const ranked = activeGame.players
                      .map((p, idx) => ({ name: p.name, score: totals[idx] }))
                      .sort((a, b) => b.score - a.score);
                    const topScore = ranked[0]?.score ?? 0;

                    return (
                      <div style={{ display: 'grid', gap: 8, marginBottom: 14 }}>
                        {ranked.map((r, i) => (
                          <div
                            key={r.name}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              padding: '12px 14px',
                              borderRadius: 12,
                              background:
                                r.score === topScore ? 'var(--accent-soft)' : 'var(--bg)',
                              border:
                                r.score === topScore
                                  ? '1.5px solid var(--accent)'
                                  : '1px solid var(--border)',
                              fontWeight: 800,
                            }}
                          >
                            <span>
                              {r.score === topScore ? '🏆' : `#${i + 1}`} {r.name}
                            </span>
                            <span>{formatSigned(r.score)}</span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button className="btn btn-primary" style={{ flex: 1 }} onClick={copySummary}>
                      📋 Copy Summary
                    </button>
                    <button
                      className="btn btn-blue"
                      style={{ flex: 1 }}
                      onClick={() => {
                        setSeats(activeGame.players);
                        setView('setup');
                      }}
                    >
                      Rematch (Same 5)
                    </button>
                  </div>
                </section>
              )}
            </div>

            {/* Right Column: Ruled Notebook Score Sheet */}
            <div className={mobileTab === 'scorer' ? 'mobile-hidden' : ''}>
              <div className="notebook">
                <div className="notebook-header">
                  <span>📓 Score Sheet (Tap row to edit)</span>
                  <span>{activeGame.rounds.length}/19</span>
                </div>
                <div className="notebook-scroll">
                  <table className="notebook-table">
                    <thead>
                      <tr>
                        {activeGame.players.map((p) => (
                          <th key={p.id}>{p.name}</th>
                        ))}
                        <th className="cell-cards">Cards</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeGame.rounds.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ padding: 24, color: '#64748b' }}>
                            No rounds completed yet.
                          </td>
                        </tr>
                      ) : (
                        activeGame.rounds.map((r, idx) => {
                          const showSubtotal = idx !== 18 && idx in SUBTOTAL_CHECKPOINTS;
                          const subtotals = showSubtotal
                            ? computeTotals(activeGame.rounds, idx + 1)
                            : null;
                          const isFinal = r.roundNumber === 19;
                          const finalTotals = isFinal ? computeTotals(activeGame.rounds) : null;

                          return (
                            <React.Fragment key={r.roundNumber}>
                              {r.roundNumber === 11 && (
                                <tr className="reversal-divider">
                                  <td colSpan={6}>
                                    🔄 ROTATION REVERSED (
                                    {activeGame.initial_dir === 'CW' ? 'CW → ACW' : 'ACW → CW'})
                                  </td>
                                </tr>
                              )}
                              <tr className="round-row" onClick={() => openRoundEditor(idx)}>
                                {r.bids.map((bid, pIdx) => {
                                  const res = scoreEntry(bid, r.won[pIdx]);
                                  return (
                                    <td
                                      key={pIdx}
                                      className={res.hit ? 'cell-hit' : 'cell-miss'}
                                    >
                                      {res.notation}
                                    </td>
                                  );
                                })}
                                <td className="cell-cards">{r.cards}</td>
                              </tr>
                              {subtotals && (
                                <tr className="subtotal-row">
                                  {subtotals.map((t, pIdx) => (
                                    <td key={pIdx}>{formatSigned(t)}</td>
                                  ))}
                                  <td className="cell-cards">Σ</td>
                                </tr>
                              )}
                              {finalTotals && (
                                <tr className="final-row">
                                  {finalTotals.map((t, pIdx) => (
                                    <td key={pIdx}>{formatSigned(t)}</td>
                                  ))}
                                  <td className="cell-cards">END</td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* ==================== HISTORY VIEW ==================== */}
      {view === 'history' && (
        <section className="card">
          <div className="card-title">
            <span>Saved Games</span>
            <button className="btn btn-sm" onClick={loadAllData}>
              ↻ Refresh
            </button>
          </div>

          {games.length === 0 ? (
            <p className="muted">No games recorded in the database yet.</p>
          ) : (
            games.map((g) => {
              const totals = computeTotals(g.rounds);
              return (
                <div key={g.id} className="history-item">
                  <div>
                    <div style={{ fontWeight: 800, marginBottom: 4 }}>
                      {g.status === 'completed' ? '🏆' : '🟢'} Game #{g.id} •{' '}
                      {g.rounds.length}/19 rounds
                      {g.winner_names.length > 0 && ` • Winner: ${g.winner_names.join(', ')}`}
                    </div>
                    <div className="muted">
                      {g.players
                        .map((p, idx) => `${p.name} (${formatSigned(totals[idx])})`)
                        .join(' • ')}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-sm btn-primary" onClick={() => openGame(g)}>
                      {g.status === 'completed' ? 'View Sheet' : 'Resume'}
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => handleDeleteGame(g.id)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </section>
      )}

      {/* ==================== 19-ROUND SCHEDULE MODAL ==================== */}
      {showSchedule && activeGame && (
        <div className="modal-backdrop" onClick={() => setShowSchedule(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="card-title">
              <span>19-Round Serving & Turn Schedule</span>
              <button className="btn btn-sm" onClick={() => setShowSchedule(false)}>
                Close
              </button>
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border)', color: 'var(--muted)' }}>
                  <th style={{ padding: 6 }}>Rd</th>
                  <th>Cards</th>
                  <th>Dir</th>
                  <th>🃏 Serving</th>
                  <th>▶ 1st Player</th>
                </tr>
              </thead>
              <tbody>
                {ROUND_CARDS.map((_, idx) => {
                  const m = getRoundMeta(idx, activeGame.first_player_idx, activeGame.initial_dir);
                  const isCurrent = idx === activeGame.rounds.length;
                  return (
                    <tr
                      key={idx}
                      style={{
                        borderBottom: '1px solid var(--border)',
                        background: isCurrent ? 'rgba(59,130,246,0.2)' : 'transparent',
                        textAlign: 'center',
                      }}
                    >
                      <td style={{ padding: 7, fontWeight: 800 }}>{m.roundNumber}</td>
                      <td>{m.cards}</td>
                      <td>{m.activeDir === 'CW' ? '↻' : '↺'}</td>
                      <td>{activeGame.players[m.serverIdx].name}</td>
                      <td>{activeGame.players[m.starterIdx].name}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ==================== EDIT ROUND MODAL ==================== */}
      {editingRoundIdx !== null && activeGame && (
        <div className="modal-backdrop" onClick={() => setEditingRoundIdx(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="card-title">
              <span>
                Edit Round {editingRoundIdx + 1} ({ROUND_CARDS[editingRoundIdx]} cards)
              </span>
              <button className="btn btn-sm" onClick={() => setEditingRoundIdx(null)}>
                Cancel
              </button>
            </div>

            {activeGame.players.map((p, idx) => (
              <div key={p.id} className="turn-row">
                <div style={{ fontWeight: 800, marginBottom: 6 }}>{p.name}</div>
                <div className="muted" style={{ marginBottom: 4 }}>
                  Bid:
                </div>
                <div
                  className={`num-grid ${ROUND_CARDS[editingRoundIdx] <= 5 ? 'compact-cols' : ''}`}
                  style={{ marginBottom: 8 }}
                >
                  {Array.from({ length: ROUND_CARDS[editingRoundIdx] + 1 }, (_, n) => (
                    <button
                      key={n}
                      className={`num-btn ${editBids[idx] === n ? 'selected' : ''}`}
                      onClick={() => {
                        haptic(8);
                        const next = [...editBids];
                        next[idx] = n;
                        setEditBids(next);
                      }}
                    >
                      {n}
                    </button>
                  ))}
                </div>
                <div className="muted" style={{ marginBottom: 4 }}>
                  Tricks Won:
                </div>
                <div
                  className={`num-grid ${ROUND_CARDS[editingRoundIdx] <= 5 ? 'compact-cols' : ''}`}
                >
                  {Array.from({ length: ROUND_CARDS[editingRoundIdx] + 1 }, (_, n) => (
                    <button
                      key={n}
                      className={`num-btn ${editWon[idx] === n ? 'selected' : ''}`}
                      onClick={() => {
                        haptic(8);
                        const next = [...editWon];
                        next[idx] = n;
                        setEditWon(next);
                      }}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
            ))}

            <button
              className="btn btn-primary"
              style={{ width: '100%', padding: 13, marginTop: 6 }}
              disabled={isSubmitting}
              onClick={saveEditedRound}
            >
              Save Changes (Won: {editWon.reduce((a, b) => a + b, 0)}/{ROUND_CARDS[editingRoundIdx]})
            </button>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
