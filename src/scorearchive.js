import { DatabaseSync } from 'node:sqlite';
import { completedInningsSummaries, inningsSummary } from './matchqa.js';
import { initializeCommentaryQueue, enqueueCommentary } from './commentaryqueue.js';
import { reconcileDeliveries } from './reconciliation.js';
import { partnershipHistory } from './partnerships.js';
import { completedProviderOver, projectProviderMatchState } from './provider-state.js';

export function openScoreArchive(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_deliveries (
      fixture_id TEXT NOT NULL, delivery_id TEXT NOT NULL, seq INTEGER NOT NULL,
      payload TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(fixture_id, delivery_id), UNIQUE(fixture_id, seq)
    );
    CREATE TABLE IF NOT EXISTS provider_snapshots (
      fixture_id TEXT PRIMARY KEY, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS provider_events (
      fixture_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
      delivery_seq INTEGER NOT NULL, payload TEXT NOT NULL, revision INTEGER NOT NULL,
      PRIMARY KEY(fixture_id, seq)
    );
    CREATE TABLE IF NOT EXISTS provider_snapshot_times (
      fixture_id TEXT PRIMARY KEY, observed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS match_state (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL, state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ball_commentary (
      match_id TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL,
      source TEXT NOT NULL, PRIMARY KEY(match_id, seq)
    );
  `);
  initializeCommentaryQueue(db);
  // Existing delivery archives predate the event log. Preserve their cursors.
  db.exec(`INSERT OR IGNORE INTO provider_events
    SELECT fixture_id, seq, 'ball', seq, payload, revision FROM provider_deliveries`);
  const lookup = db.prepare('SELECT seq, payload, revision FROM provider_deliveries WHERE fixture_id = ? AND delivery_id = ?');
  const max = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM provider_events WHERE fixture_id = ?');
  const insert = db.prepare('INSERT INTO provider_deliveries(fixture_id, delivery_id, seq, payload) VALUES (?, ?, ?, ?)');
  const update = db.prepare('UPDATE provider_deliveries SET payload = ?, revision = revision + 1 WHERE fixture_id = ? AND delivery_id = ?');
  const read = db.prepare('SELECT seq, payload, revision FROM provider_deliveries WHERE fixture_id = ? AND seq > ? ORDER BY seq');
  const comment = db.prepare('INSERT OR REPLACE INTO ball_commentary VALUES (?, ?, ?, ?)');
  const getComment = db.prepare('SELECT text, source FROM ball_commentary WHERE match_id = ? AND seq = ?');
  const addEvent = db.prepare('INSERT INTO provider_events VALUES (?, ?, ?, ?, ?, ?)');
  const events = db.prepare('SELECT * FROM provider_events WHERE fixture_id = ? AND seq > ? ORDER BY seq');
  const snapshotWrite = db.prepare('INSERT OR REPLACE INTO provider_snapshots VALUES (?, ?)');
  const timeWrite = db.prepare('INSERT OR REPLACE INTO provider_snapshot_times VALUES (?, ?)');
  function writeSnapshot(fixture, archivedBalls=fixture.balls ?? [], observedAt = new Date().toISOString()) {
    fixture.inningsSummaries = completedInningsSummaries(fixture);
    const active=new Set();
    for (const summary of fixture.inningsSummaries) {
      const innings=String(summary.innings), payload=JSON.stringify({
        summary:summary.summary, highlights:summary.highlights
      });
      active.add(innings);
      const saved=db.prepare('SELECT payload FROM innings_summary_results WHERE fixture_id = ? AND innings = ?')
        .get(fixture.id, innings);
      if (saved?.payload===payload) {
        db.prepare('DELETE FROM innings_summary_jobs WHERE fixture_id = ? AND innings = ?').run(fixture.id, innings);
        continue;
      }
      db.prepare(`INSERT INTO innings_summary_jobs(fixture_id, innings, payload) VALUES (?, ?, ?)
        ON CONFLICT(fixture_id, innings) DO UPDATE SET payload=excluded.payload, attempts=0, available_at=0
        WHERE innings_summary_jobs.payload != excluded.payload`).run(fixture.id, innings, payload);
    }
    for (const row of db.prepare('SELECT innings FROM innings_summary_jobs WHERE fixture_id = ?').all(fixture.id)) {
      if (!active.has(row.innings))
        db.prepare('DELETE FROM innings_summary_jobs WHERE fixture_id = ? AND innings = ?').run(fixture.id, row.innings);
    }
    fixture.deliveryReconciliation = reconcileDeliveries({...fixture,balls:archivedBalls});
    snapshotWrite.run(fixture.id, JSON.stringify(fixture));
    timeWrite.run(fixture.id, observedAt);
    const fixtureKey = 'sportmonks:' + fixture.id;
    const currentSeq = max.get(fixtureKey).seq;
    const projected = projectProviderMatchState({ fixture, deliveries: archivedBalls, seq: currentSeq, observedAt });
    const saved = db.prepare('SELECT state FROM match_state WHERE id = ?').get(projected.id);
    // Do not create a prediction state from incomplete provider data. If a
    // previously usable projection becomes uncertain, persist that fact so it
    // cannot be mistaken for a current state.
    if (projected.available || saved) {
      db.prepare(`INSERT INTO match_state(id, seq, state) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET seq=excluded.seq, state=excluded.state`)
        .run(projected.id, projected.seq, JSON.stringify(projected));
    }
    return projected;
  }
  function ingest(fixtureId, balls) {
    const id = 'sportmonks:' + fixtureId;
    let seq = max.get(id).seq;
    const changes = [];
    const unique=new Map(balls.map(ball=>[ball.id,ball]));
    for (const ball of [...unique.values()].sort((a,b)=>Number(a.id)-Number(b.id))) {
      if (!ball.id || ball.id === 'null' || ball.id === 'undefined') continue;
      const previous = lookup.get(id, ball.id);
      // An omitted provider field is unknown. It cannot erase a previously
      // observed value without an explicit replacement.
      const effective = previous ? {...JSON.parse(previous.payload),
        ...Object.fromEntries(Object.entries(ball).filter(([,value])=>value!=null))} : ball;
      const payload = JSON.stringify(effective);
      if (!previous) {
        const deliverySeq = ++seq;
        insert.run(id, ball.id, deliverySeq, payload);
        addEvent.run(id, seq, 'ball', deliverySeq, payload, 1);
        enqueueCommentary(db, id, deliverySeq, ball);
        changes.push({seq, ball, correction:false});
      } else if (previous.payload !== payload) {
        update.run(payload, id, ball.id);
        addEvent.run(id, ++seq, 'correction', previous.seq, payload, previous.revision + 1);
        db.prepare('DELETE FROM ball_commentary WHERE match_id = ? AND seq = ?').run(id, previous.seq);
        enqueueCommentary(db, id, previous.seq, effective);
        changes.push({seq, deliverySeq:previous.seq, ball:effective, correction:true});
      }
    }
    return changes;
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result=fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return {
    saveSnapshot(fixture) {
      return transaction(()=>writeSnapshot(fixture));
    },
    observe(fixture) {
      const observed = transaction(()=>{
        const changes=ingest(fixture.id, fixture.balls ?? []);
        const archived=read.all('sportmonks:' + fixture.id,0).map(row=>JSON.parse(row.payload));
        // A provider response can omit older deliveries. Retain observed history;
        // absence alone does not establish that a delivery was withdrawn.
        fixture.balls=archived.toSorted((a,b)=>Number(a.id)-Number(b.id));
        fixture.partnerships=partnershipHistory(fixture.balls,fixture.status);
        const observedAt = new Date().toISOString();
        const projection = writeSnapshot(fixture,archived,observedAt);
        return { changes, projection };
      });
      return observed.changes;
    },
    snapshotTime(id) {
      return db.prepare('SELECT observed_at FROM provider_snapshot_times WHERE fixture_id = ?').get(id)?.observed_at ?? null;
    },
    touchSnapshot(id, observedAt) {
      timeWrite.run(id, observedAt);
      const row = db.prepare('SELECT seq, state FROM match_state WHERE id = ?').get('sportmonks:' + id);
      if (row) {
        const state = JSON.parse(row.state);
        state.observedAt = observedAt;
        state.stale = false;
        db.prepare('UPDATE match_state SET state = ? WHERE id = ?').run(JSON.stringify(state), 'sportmonks:' + id);
      }
    },
    providerState(id) {
      const row = db.prepare('SELECT state FROM match_state WHERE id = ?').get('sportmonks:' + id);
      return row ? JSON.parse(row.state) : null;
    },
    markProviderStale(id, observedAt, reason = 'provider_unavailable') {
      const key = 'sportmonks:' + id;
      const row = db.prepare('SELECT state FROM match_state WHERE id = ?').get(key);
      if (!row) return false;
      const state = JSON.parse(row.state);
      state.available = false;
      state.stale = true;
      state.reason = reason;
      state.observedAt = observedAt;
      db.prepare('UPDATE match_state SET state = ? WHERE id = ?').run(JSON.stringify(state), key);
      return true;
    },
    completedOver(id, innings, over) {
      const fixture = db.prepare('SELECT payload FROM provider_snapshots WHERE fixture_id = ?').get(String(id));
      if (!fixture) return null;
      const rows = db.prepare('SELECT payload FROM provider_deliveries WHERE fixture_id = ? ORDER BY seq')
        .all('sportmonks:' + id).map(row => JSON.parse(row.payload));
      return completedProviderOver({ fixture: JSON.parse(fixture.payload), deliveries: rows, innings: Number(innings), over: Number(over) });
    },
    snapshots() {
      return db.prepare('SELECT payload FROM provider_snapshots').all().map(row=>JSON.parse(row.payload));
    },
    events(fixtureId, since=0) {
      return events.all('sportmonks:' + fixtureId, since).map(row=>({
        type:row.kind, seq:row.seq, deliverySeq:row.delivery_seq, revision:row.revision, ball:JSON.parse(row.payload)
      }));
    },
    lastEvent(fixtureId) { return max.get('sportmonks:' + fixtureId).seq; },
    snapshot(fixtureId) {
      const row = db.prepare('SELECT payload FROM provider_snapshots WHERE fixture_id = ?').get(fixtureId);
      return row ? JSON.parse(row.payload) : null;
    },
    ingest(fixtureId, balls) {
      return transaction(()=>ingest(fixtureId, balls));
    },
    deliveries(fixtureId, since = 0) {
      return read.all('sportmonks:' + fixtureId, since).map(r=>({seq:r.seq, ball:JSON.parse(r.payload), revision:r.revision}));
    },
    saveCommentary(id, seq, text, source) { comment.run(id, seq, text, source); },
    queueCommentary(id, seq, ball) { enqueueCommentary(db, id, seq, ball); },
    nextCommentaryJob() {
      const job = db.prepare('SELECT * FROM commentary_jobs WHERE available_at <= ? ORDER BY rowid LIMIT 1').get(Date.now());
      return job ? { id:job.match_id, seq:job.seq, version:job.version, attempts:job.attempts, ball:JSON.parse(job.payload) } : null;
    },
    nextCommentaryTime() {
      return db.prepare(`SELECT MIN(available_at) AS time FROM (
        SELECT available_at FROM commentary_jobs UNION ALL SELECT available_at FROM innings_summary_jobs
      )`).get().time;
    },
    nextSummaryJob() {
      const row=db.prepare('SELECT * FROM innings_summary_jobs WHERE available_at <= ? ORDER BY rowid LIMIT 1').get(Date.now());
      return row ? {fixtureId:row.fixture_id, innings:row.innings, payload:row.payload,
        attempts:row.attempts, data:JSON.parse(row.payload)} : null;
    },
    deferSummaryJob(job, availableAt) {
      db.prepare(`UPDATE innings_summary_jobs SET attempts=attempts+1, available_at=?
        WHERE fixture_id=? AND innings=? AND payload=?`).run(availableAt, job.fixtureId, job.innings, job.payload);
    },
    completeSummaryJob(job, result) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const removed=db.prepare('DELETE FROM innings_summary_jobs WHERE fixture_id=? AND innings=? AND payload=?')
          .run(job.fixtureId, job.innings, job.payload).changes;
        if (removed) db.prepare('INSERT OR REPLACE INTO innings_summary_results VALUES (?, ?, ?, ?)')
          .run(job.fixtureId, job.innings, job.payload, JSON.stringify(result));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    inningsHighlights(id, number) {
      const row=db.prepare('SELECT payload FROM provider_snapshots WHERE fixture_id = ?').get(id);
      if (!row) return {summary:'', highlights:[]};
      const match=JSON.parse(row.payload), facts=inningsSummary(match, number);
      const saved=db.prepare('SELECT payload, result FROM innings_summary_results WHERE fixture_id=? AND innings=?')
        .get(id, String(number));
      return saved?.payload===JSON.stringify(facts) ? JSON.parse(saved.result) : {...facts, source:'factual'};
    },
    commentaryCooldown() {
      return db.prepare('SELECT until_ms FROM commentary_backoff WHERE id = 1').get()?.until_ms ?? 0;
    },
    setCommentaryCooldown(until) {
      db.prepare(`INSERT INTO commentary_backoff VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)`).run(until);
    },
    deferCommentaryJob(job, text, availableAt) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const changed=db.prepare(`UPDATE commentary_jobs SET attempts = attempts + 1, available_at = ?
          WHERE match_id = ? AND seq = ? AND version = ?`).run(availableAt, job.id, job.seq, job.version).changes;
        if (changed) comment.run(job.id, job.seq, text, 'factual');
        db.exec('COMMIT');
        return Boolean(changed);
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    completeCommentaryJob(job, text, source) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const removed = db.prepare('DELETE FROM commentary_jobs WHERE match_id = ? AND seq = ? AND version = ?')
          .run(job.id, job.seq, job.version).changes;
        if (removed) comment.run(job.id, job.seq, text, source);
        db.exec('COMMIT');
        return Boolean(removed);
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    commentary(id, seq) { return getComment.get(id, seq) ?? null; },
    recentMatchCommentary(id) {
      return db.prepare('SELECT seq, text, source FROM ball_commentary WHERE match_id = ? ORDER BY seq DESC LIMIT 20').all(id);
    },
    recentCommentary(fixtureId) {
      return db.prepare(`SELECT d.seq, c.text, c.source FROM provider_deliveries d
        JOIN ball_commentary c ON c.match_id = ? AND c.seq = d.seq
        WHERE d.fixture_id = ? ORDER BY d.seq DESC LIMIT 20`)
        .all('sportmonks:' + fixtureId, 'sportmonks:' + fixtureId);
    },
    close() { db.close(); }
  };
}
