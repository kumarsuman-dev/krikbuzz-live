import { completedInningsSummaries, inningsSummary } from '../matchqa.js';
import { partnershipHistory } from '../partnerships.js';
import { reconcileDeliveries } from '../reconciliation.js';
import { createTursoCommentaryQueue, enqueueTursoCommentary } from '../commentaryqueue.js';
import { getTursoRow, getTursoRows, withTursoWriteTransaction } from './client.js';
import { migrateTurso } from './migrate.js';
import { completedProviderOver, projectProviderMatchState } from '../provider-state.js';

const key = id => 'sportmonks:' + id;
const parse = value => JSON.parse(value);

/** Async provider archive with synchronous cache reads for existing API consumers. */
export async function openTursoScoreArchive({ client, env = process.env } = {}) {
  const db = client;
  if (!db) throw new Error('Turso archive requires the shared Turso client');
  await migrateTurso(db);
  const snapshots = new Map(), times = new Map(), deliveries = new Map(), eventLists = new Map();
  for (const row of await getTursoRows(db, 'SELECT fixture_id, payload FROM provider_snapshots')) snapshots.set(row.fixture_id, parse(row.payload));
  for (const row of await getTursoRows(db, 'SELECT fixture_id, observed_at FROM provider_snapshot_times')) times.set(row.fixture_id, row.observed_at);
  for (const row of await getTursoRows(db, 'SELECT fixture_id, delivery_id, seq, payload, revision FROM provider_deliveries ORDER BY fixture_id, seq')) {
    const list = deliveries.get(row.fixture_id) ?? [];
    list.push({ id: row.delivery_id, seq: Number(row.seq), ball: parse(row.payload), revision: Number(row.revision) });
    deliveries.set(row.fixture_id, list);
  }
  for (const row of await getTursoRows(db, 'SELECT fixture_id, seq, kind, delivery_seq, payload, revision FROM provider_events ORDER BY fixture_id, seq')) {
    const list = eventLists.get(row.fixture_id) ?? [];
    list.push({ type: row.kind, seq: Number(row.seq), deliverySeq: Number(row.delivery_seq), ball: parse(row.payload), revision: Number(row.revision) });
    eventLists.set(row.fixture_id, list);
  }
  const queue = createTursoCommentaryQueue(db);

  async function writeSnapshot(tx, fixture, archivedBalls, observedAt = new Date().toISOString()) {
    const current = { ...fixture };
    current.inningsSummaries = completedInningsSummaries(current);
    current.balls = archivedBalls.toSorted((a, b) => Number(a.id) - Number(b.id));
    current.partnerships = partnershipHistory(current.balls, current.status);
    current.deliveryReconciliation = reconcileDeliveries({ ...current, balls: archivedBalls });
    const active = new Set();
    for (const summary of current.inningsSummaries) {
      const innings = String(summary.innings);
      const payload = JSON.stringify({ summary: summary.summary, highlights: summary.highlights });
      active.add(innings);
      const saved = await tx.get('SELECT payload FROM innings_summary_results WHERE fixture_id = ? AND innings = ?', [current.id, innings]);
      if (saved?.payload === payload) {
        await tx.execute('DELETE FROM innings_summary_jobs WHERE fixture_id = ? AND innings = ?', [current.id, innings]);
      } else {
        await tx.execute(`INSERT INTO innings_summary_jobs(fixture_id, innings, payload) VALUES (?, ?, ?)
          ON CONFLICT(fixture_id, innings) DO UPDATE SET payload=excluded.payload, attempts=0, available_at=0
          WHERE innings_summary_jobs.payload != excluded.payload`, [current.id, innings, payload]);
      }
    }
    const pending = await tx.all('SELECT innings FROM innings_summary_jobs WHERE fixture_id = ?', [current.id]);
    for (const row of pending) if (!active.has(row.innings)) {
      await tx.execute('DELETE FROM innings_summary_jobs WHERE fixture_id = ? AND innings = ?', [current.id, row.innings]);
    }
    await tx.execute('INSERT INTO provider_snapshots(fixture_id, payload) VALUES (?, ?) ON CONFLICT(fixture_id) DO UPDATE SET payload=excluded.payload', [current.id, JSON.stringify(current)]);
    await tx.execute(`INSERT INTO provider_snapshot_times(fixture_id, observed_at) VALUES (?, ?)
      ON CONFLICT(fixture_id) DO UPDATE SET observed_at=excluded.observed_at`, [current.id, observedAt]);
    const fixtureKey = key(current.id);
    const last = await tx.get('SELECT COALESCE(MAX(seq), 0) AS seq FROM provider_events WHERE fixture_id = ?', [fixtureKey]);
    const projected = projectProviderMatchState({ fixture: current, deliveries: archivedBalls,
      seq: Number(last?.seq ?? 0), observedAt });
    const prior = await tx.get('SELECT state FROM match_state WHERE id = ?', [projected.id]);
    if (projected.available || prior) await tx.execute(`INSERT INTO match_state(id, seq, state) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET seq=excluded.seq, state=excluded.state`,
      [projected.id, projected.seq, JSON.stringify(projected)]);
    return { current, projection: projected };
  }

  async function ingestTx(tx, fixtureId, balls) {
    const fixtureKey = key(fixtureId);
    const saved = new Map((deliveries.get(fixtureKey) ?? []).map(item => [String(item.id), item]));
    const oldEvents = eventLists.get(fixtureKey) ?? [];
    let seq = oldEvents.reduce((max, event) => Math.max(max, event.seq), 0);
    const changes = [];
    const unique = new Map((balls ?? []).map(ball => [String(ball.id), ball]));
    for (const ball of [...unique.values()].sort((a, b) => Number(a.id) - Number(b.id))) {
      if (!ball.id || ball.id === 'null' || ball.id === 'undefined') continue;
      const previous = saved.get(String(ball.id));
      const effective = previous ? { ...previous.ball, ...Object.fromEntries(Object.entries(ball).filter(([, value]) => value != null)) } : ball;
      const payload = JSON.stringify(effective);
      if (!previous) {
        const deliverySeq = ++seq;
        await tx.execute('INSERT INTO provider_deliveries(fixture_id, delivery_id, seq, payload) VALUES (?, ?, ?, ?)', [fixtureKey, String(ball.id), deliverySeq, payload]);
        await tx.execute('INSERT INTO provider_events(fixture_id, seq, kind, delivery_seq, payload, revision) VALUES (?, ?, ?, ?, ?, ?)', [fixtureKey, seq, 'ball', deliverySeq, payload, 1]);
        await enqueueTursoCommentary(tx, fixtureKey, deliverySeq, ball);
        saved.set(String(ball.id), { id: String(ball.id), seq: deliverySeq, ball: effective, revision: 1 });
        changes.push({ seq, ball, correction: false });
      } else if (JSON.stringify(previous.ball) !== payload) {
        const revision = previous.revision + 1;
        await tx.execute('UPDATE provider_deliveries SET payload = ?, revision = ? WHERE fixture_id = ? AND delivery_id = ?', [payload, revision, fixtureKey, String(ball.id)]);
        await tx.execute('INSERT INTO provider_events(fixture_id, seq, kind, delivery_seq, payload, revision) VALUES (?, ?, ?, ?, ?, ?)', [fixtureKey, ++seq, 'correction', previous.seq, payload, revision]);
        await tx.execute('DELETE FROM ball_commentary WHERE match_id = ? AND seq = ?', [fixtureKey, previous.seq]);
        await enqueueTursoCommentary(tx, fixtureKey, previous.seq, effective);
        saved.set(String(ball.id), { ...previous, ball: effective, revision });
        changes.push({ seq, deliverySeq: previous.seq, ball: effective, correction: true });
      }
    }
    return { changes, saved: [...saved.values()].sort((a, b) => a.seq - b.seq), seq };
  }

  const archive = {
    async observe(fixture) {
      let result;
      await withTursoWriteTransaction(db, async tx => {
        result = await ingestTx(tx, fixture.id, fixture.balls ?? []);
        const savedBalls = result.saved.map(item => item.ball);
        const snapshot = await writeSnapshot(tx, fixture, savedBalls);
        result.snapshot = snapshot.current;
        result.projection = snapshot.projection;
      });
      const fixtureKey = key(fixture.id);
      deliveries.set(fixtureKey, result.saved);
      eventLists.set(fixtureKey, [ ...(eventLists.get(fixtureKey) ?? []), ...result.changes.map(change => ({
        type: change.correction ? 'correction' : 'ball', seq: change.seq,
        deliverySeq: change.deliverySeq ?? change.seq, ball: change.ball,
        revision: result.saved.find(item => item.seq === (change.deliverySeq ?? change.seq))?.revision ?? 1
      })) ]);
      snapshots.set(fixture.id, result.snapshot);
      times.set(fixture.id, result.projection.observedAt);
      fixture.balls = result.saved.map(item => item.ball);
      fixture.partnerships = result.snapshot.partnerships;
      fixture.deliveryReconciliation = result.snapshot.deliveryReconciliation;
      fixture.inningsSummaries = result.snapshot.inningsSummaries;
      return result.changes;
    },
    async saveSnapshot(fixture) {
      const saved = deliveries.get(key(fixture.id)) ?? [];
      let snapshot;
      await withTursoWriteTransaction(db, async tx => { snapshot = await writeSnapshot(tx, fixture, saved.map(item => item.ball)); });
      snapshots.set(fixture.id, snapshot.current);
      times.set(fixture.id, snapshot.projection.observedAt);
    },
    async touchSnapshot(id, observedAt) {
      await withTursoWriteTransaction(db, async tx => {
        await tx.execute(`INSERT INTO provider_snapshot_times(fixture_id, observed_at) VALUES (?, ?)
          ON CONFLICT(fixture_id) DO UPDATE SET observed_at=excluded.observed_at`, [id, observedAt]);
        const stateId = key(id);
        const row = await tx.get('SELECT state FROM match_state WHERE id = ?', [stateId]);
        if (row) {
          const state = parse(row.state);
          state.observedAt = observedAt;
          await tx.execute('UPDATE match_state SET state = ? WHERE id = ?', [JSON.stringify(state), stateId]);
        }
      });
      times.set(id, observedAt);
    },
    async markProviderStale(id, observedAt, reason = 'provider_unavailable') {
      const stateId = key(id);
      return withTursoWriteTransaction(db, async tx => {
        const row = await tx.get('SELECT state FROM match_state WHERE id = ?', [stateId]);
        if (!row) return false;
        const state = parse(row.state);
        state.available = false;
        state.stale = true;
        state.reason = reason;
        state.observedAt = observedAt;
        await tx.execute('UPDATE match_state SET state = ? WHERE id = ?', [JSON.stringify(state), stateId]);
        return true;
      });
    },
    async providerState(id) {
      const row = await getTursoRow(db, 'SELECT state FROM match_state WHERE id = ?', [key(id)]);
      return row ? parse(row.state) : null;
    },
    async completedOver(id, innings, over) {
      const fixture = await getTursoRow(db, 'SELECT payload FROM provider_snapshots WHERE fixture_id = ?', [String(id)]);
      if (!fixture) return null;
      const rows = await getTursoRows(db, 'SELECT payload FROM provider_deliveries WHERE fixture_id = ? ORDER BY seq', [key(id)]);
      return completedProviderOver({ fixture: parse(fixture.payload), deliveries: rows.map(row => parse(row.payload)),
        innings: Number(innings), over: Number(over) });
    },
    snapshots: () => [...snapshots.values()].map(value => structuredClone(value)),
    snapshotTime: id => times.get(id) ?? null,
    snapshot: id => {
      const val = snapshots.get(id) ?? snapshots.get(String(id)) ?? snapshots.get(Number(id));
      return val ? structuredClone(val) : null;
    },
    lastEvent: id => eventLists.get(key(id))?.at(-1)?.seq ?? 0,
    async latestEventAsync(id) {
      const row = await getTursoRow(db, 'SELECT COALESCE(MAX(seq), 0) AS seq FROM provider_events WHERE fixture_id = ?', [key(id)]);
      return Number(row?.seq ?? 0);
    },
    events: (id, since = 0) => (eventLists.get(key(id)) ?? []).filter(event => event.seq > since).map(event => structuredClone(event)),
    async eventsAsync(id, since = 0) {
      return (await getTursoRows(db, `SELECT seq, kind, delivery_seq, payload, revision FROM provider_events
        WHERE fixture_id = ? AND seq > ? ORDER BY seq`, [key(id), since])).map(row => ({
        type: row.kind, seq: Number(row.seq), deliverySeq: Number(row.delivery_seq), revision: Number(row.revision), ball: parse(row.payload)
      }));
    },
    async ingest(id, balls) {
      let result;
      await withTursoWriteTransaction(db, async tx => { result = await ingestTx(tx, id, balls); });
      const fixtureKey = key(id);
      deliveries.set(fixtureKey, result.saved);
      const pending = eventLists.get(fixtureKey) ?? [];
      eventLists.set(fixtureKey, [ ...pending, ...result.changes.map(change => ({
        type: change.correction ? 'correction' : 'ball', seq: change.seq,
        deliverySeq: change.deliverySeq ?? change.seq, ball: change.ball,
        revision: result.saved.find(item => item.seq === (change.deliverySeq ?? change.seq))?.revision ?? 1
      })) ]);
      return result.changes;
    },
    deliveries: (id, since = 0) => (deliveries.get(key(id)) ?? []).filter(item => item.seq > since).map(item => ({ seq: item.seq, ball: structuredClone(item.ball), revision: item.revision })),
    ...queue,
    recentCommentary(id) {
      return queue.recentMatchCommentary(key(id));
    },
    async inningsHighlights(id, number) {
      const match = snapshots.get(id);
      if (!match) return { summary: '', highlights: [] };
      const facts = inningsSummary(match, number);
      const row = await getTursoRow(db, 'SELECT payload, result FROM innings_summary_results WHERE fixture_id = ? AND innings = ?', [id, String(number)]);
      return row?.payload === JSON.stringify(facts) ? parse(row.result) : { ...facts, source: 'factual' };
    },
    async nextSummaryJob() {
      const row = await getTursoRow(db, `SELECT * FROM innings_summary_jobs WHERE available_at <= ?
        ORDER BY available_at, fixture_id, innings LIMIT 1`, [Date.now()]);
      return row ? { fixtureId: row.fixture_id, innings: row.innings, payload: row.payload,
        attempts: Number(row.attempts), data: parse(row.payload) } : null;
    },
    async deferSummaryJob(job, availableAt) {
      await db.execute(`UPDATE innings_summary_jobs SET attempts = attempts + 1, available_at = ?
        WHERE fixture_id = ? AND innings = ? AND payload = ?`, [availableAt, job.fixtureId, job.innings, job.payload]);
    },
    async completeSummaryJob(job, result) {
      return withTursoWriteTransaction(db, async tx => {
        const removed = await tx.write(`DELETE FROM innings_summary_jobs WHERE fixture_id = ? AND innings = ? AND payload = ?`,
          [job.fixtureId, job.innings, job.payload]);
        if (removed.rowsAffected) await tx.execute(`INSERT INTO innings_summary_results(fixture_id, innings, payload, result)
          VALUES (?, ?, ?, ?) ON CONFLICT(fixture_id, innings) DO UPDATE SET payload=excluded.payload, result=excluded.result`,
          [job.fixtureId, job.innings, job.payload, JSON.stringify(result)]);
        return Boolean(removed.rowsAffected);
      });
    },
    async commentary(id, seq) {
      return getTursoRow(db, 'SELECT text, source FROM ball_commentary WHERE match_id = ? AND seq = ?', [id, seq]);
    },
    async close() { /* Shared Turso client is closed by the application owner. */ }
  };
  return archive;
}
