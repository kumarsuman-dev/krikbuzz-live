import { inningsKey } from './innings.js';

const integer = value => Number.isSafeInteger(value) && value >= 0;

function legalBallCount(value) {
  const match = /^(\d+)(?:\.([0-5]))?$/.exec(String(value ?? ''));
  return match ? Number(match[1]) * 6 + Number(match[2] ?? 0) : null;
}

function deliveryOver(value) {
  // Provider ball labels must identify both the over and delivery position;
  // an integer alone is ambiguous and is therefore not projected.
  const match = /^(\d+)\.([1-6])$/.exec(String(value ?? ''));
  return match ? Number(match[1]) : null;
}

function deliveryPosition(value) {
  const match = /^(\d+)\.([1-6])$/.exec(String(value ?? ''));
  return match ? { over: Number(match[1]), ball: Number(match[2]) } : null;
}

function providerOverBase(balls) {
  const legal = balls.filter(ball => ball.legal);
  let base = null;
  for (const [index, ball] of legal.entries()) {
    const position = deliveryPosition(ball.over);
    if (!position) return null;
    const expectedZeroBasedOver = Math.floor(index / 6);
    if (base == null) {
      base = position.over - expectedZeroBasedOver;
      if (base !== 0 && base !== 1) return null;
    }
    if (position.over !== expectedZeroBasedOver + base || position.ball !== (index % 6) + 1) return null;
  }
  return base ?? 0;
}

/** Project only a fully reconciled live innings from effective archived deliveries. */
export function projectProviderMatchState({ fixture, deliveries, seq, observedAt = new Date().toISOString() }) {
  const providerMatchId = String(fixture?.id ?? '');
  const id = `sportmonks:${providerMatchId}`;
  const unavailable = reason => ({
    id, providerMatchId, source: 'sportmonks', available: false, stale: false,
    sourceComplete: false, reason, seq: Number.isSafeInteger(seq) ? seq : 0, observedAt
  });
  if (!/^\d+$/.test(providerMatchId)) return unavailable('invalid_provider_match_id');
  if (fixture.status !== 'live') return unavailable('match_not_live');
  const inningsRows = (fixture.innings ?? []).filter(row => {
    const key = inningsKey(row?.number);
    return key === '1' || key === '2';
  });
  const active = inningsRows.toSorted((a, b) => Number(inningsKey(a.number)) - Number(inningsKey(b.number))).at(-1);
  if (!active || !integer(active.runs) || !integer(active.wickets)) return unavailable('incomplete_scorecard');
  const officialLegalBalls = legalBallCount(active.overs);
  if (officialLegalBalls == null || officialLegalBalls > 120) return unavailable('invalid_official_overs');
  const innings = Number(inningsKey(active.number));
  const balls = deliveries.filter(ball => inningsKey(ball.innings) === String(innings));
  if (officialLegalBalls > 0 && !balls.length) return unavailable('missing_innings_deliveries');
  if (!balls.every(ball => integer(ball.totalRuns) && typeof ball.legal === 'boolean' &&
      [true, false, 0, 1].includes(ball.wicket) && deliveryOver(ball.over) != null)) {
    return unavailable('incomplete_delivery_facts');
  }
  const observedRuns = balls.reduce((sum, ball) => sum + ball.totalRuns, 0);
  const observedWickets = balls.reduce((sum, ball) => sum + Number(ball.wicket === true || ball.wicket === 1), 0);
  const observedLegalBalls = balls.reduce((sum, ball) => sum + Number(ball.legal), 0);
  if (observedRuns !== active.runs || observedWickets !== active.wickets || observedLegalBalls !== officialLegalBalls) {
    return unavailable('delivery_scorecard_mismatch');
  }
  const overBase = providerOverBase(balls);
  if (overBase == null || observedLegalBalls !== balls.filter(ball => ball.legal).length)
    return unavailable('ambiguous_delivery_over_labels');
  if (!Number.isSafeInteger(seq) || seq < 0) return unavailable('invalid_archive_sequence');
  const currentOver = Math.floor(officialLegalBalls / 6);
  const overRuns = officialLegalBalls % 6 === 0 ? 0 : balls
    .filter(ball => deliveryOver(ball.over) === currentOver + overBase)
    .reduce((sum, ball) => sum + ball.totalRuns, 0);
  const state = {
    id, providerMatchId, source: 'sportmonks', available: true, stale: false,
    sourceComplete: true, status: fixture.status, seq, innings,
    score: { runs: active.runs, wickets: active.wickets, legalBalls: observedLegalBalls },
    overRuns, observedAt,
    predictionLock: { supported: false, reason: 'Provider polling does not guarantee an exact over-start deadline' }
  };
  return state;
}

export function providerInternalMatchId(providerMatchId) {
  const value = String(providerMatchId ?? '');
  return /^\d+$/.test(value) ? `sportmonks:${value}` : null;
}

export function providerDeliveryOver(value) {
  return deliveryOver(value);
}

export function completedProviderOver({ fixture, deliveries, innings, over }) {
  if (!fixture || !Number.isInteger(innings) || !Number.isInteger(over) || over < 0 || over >= 20 ||
      /abandon|cancel|no result/i.test(String(fixture.statusText ?? ''))) return null;
  const inningsRows = (fixture.innings ?? []).filter(row => inningsKey(row?.number) === String(innings));
  const scorecard = inningsRows.at(-1);
  if (!scorecard || !integer(scorecard.runs) || !integer(scorecard.wickets)) return null;
  const officialLegalBalls = legalBallCount(scorecard.overs);
  if (officialLegalBalls == null) return null;
  const inningsBalls = deliveries.filter(ball => inningsKey(ball.innings) === String(innings));
  if (!inningsBalls.every(ball => integer(ball.totalRuns) && typeof ball.legal === 'boolean' &&
      [true, false, 0, 1].includes(ball.wicket))) return null;
  if (inningsBalls.reduce((sum, ball) => sum + ball.totalRuns, 0) !== scorecard.runs ||
      inningsBalls.reduce((sum, ball) => sum + Number(ball.legal), 0) !== officialLegalBalls ||
      inningsBalls.reduce((sum, ball) => sum + Number(ball.wicket === true || ball.wicket === 1), 0) !== scorecard.wickets) return null;
  const overBase = providerOverBase(inningsBalls);
  if (overBase == null) return null;
  const balls = deliveries.filter(ball => inningsKey(ball.innings) === String(innings) &&
    deliveryOver(ball.over) === over + overBase);
  if (!balls.length || !balls.every(ball => integer(ball.totalRuns) && typeof ball.legal === 'boolean')) return null;
  const legalBalls = balls.reduce((sum, ball) => sum + Number(ball.legal), 0);
  if (legalBalls !== 6) {
    const laterInnings = (fixture.innings ?? []).some(row => Number(inningsKey(row?.number)) > innings);
    const knownEnd = scorecard.wickets === 10 || officialLegalBalls === 120 || laterInnings ||
      (fixture.status === 'completed' && !/abandon|cancel|no result/i.test(String(fixture.statusText ?? '')));
    if (!knownEnd || over !== Math.floor(Math.max(0, officialLegalBalls - 1) / 6)) return null;
  }
  return balls.reduce((sum, ball) => sum + ball.totalRuns, 0);
}
