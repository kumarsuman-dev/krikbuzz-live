import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { batchTurso, getTursoRows } from './client.js';

export const TURSO_IMPORT_ORDER = Object.freeze([
  'match_state', 'users', 'sessions', 'balls', 'fan_predictions', 'over_predictions', 'match_chat',
  'provider_deliveries', 'provider_snapshots', 'provider_events', 'provider_snapshot_times',
  'ball_commentary', 'commentary_backoff', 'innings_summary_jobs', 'innings_summary_results', 'commentary_jobs'
]);

const quote = identifier => `"${String(identifier).replaceAll('"', '""')}"`;

function sourceIntegrity(db) {
  const rows = db.prepare('PRAGMA integrity_check').all();
  return rows.length === 1 && rows[0].integrity_check === 'ok';
}

function columnsFor(db, table) {
  return db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(row => ({
    name: row.name, type: String(row.type ?? '').trim().toUpperCase(), notnull: Number(row.notnull),
    default: row.dflt_value, pk: Number(row.pk)
  }));
}

function primaryKey(columns) {
  return columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name);
}

function sourceUniqueKeys(db, table, primary) {
  const indexes = db.prepare(`PRAGMA index_list(${quote(table)})`).all().filter(item => Number(item.unique) === 1);
  const keys = [];
  for (const index of indexes) {
    const columns = db.prepare(`PRAGMA index_info(${quote(index.name)})`).all()
      .sort((a, b) => Number(a.seqno) - Number(b.seqno)).map(item => item.name);
    if (columns.some(name => !name)) return { keys, unsupportedExpression: true };
    if (JSON.stringify(columns) !== JSON.stringify(primary)) keys.push(columns);
  }
  return { keys: keys.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), unsupportedExpression: false };
}

function sourceForeignKeys(db, table) {
  return db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all().map(item => ({
    table: item.table, from: item.from, to: item.to,
    on_update: String(item.on_update).toUpperCase(), on_delete: String(item.on_delete).toUpperCase()
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function checkConstraints(sql) {
  return [...String(sql ?? '').matchAll(/CHECK\s*\(([^()]*)\)/gi)]
    .map(match => match[1].replace(/[\s"'`\[\]]+/g, '').toLowerCase())
    .sort();
}

function normalizedDefault(value) {
  if (value == null) return null;
  return String(value).replace(/\s+/g, '').replace(/^\((.*)\)$/, '$1').toLowerCase();
}

function sourceDemoSequence(db, tableNames) {
  if (!tableNames.includes('match_state') || !tableNames.includes('balls')) return null;
  const state = db.prepare("SELECT seq FROM match_state WHERE id = 'demo'").get();
  if (!state) return { stateSeq: null, maxBallSeq: null, consistent: false };
  const maximum = db.prepare("SELECT MAX(seq) AS seq FROM balls WHERE match_id = 'demo'").get()?.seq ?? 0;
  const stateSeq = normalizeSourceValue(state.seq), maxBallSeq = normalizeSourceValue(maximum);
  return { stateSeq, maxBallSeq, consistent: stateSeq === maxBallSeq };
}

async function destinationDemoSequence(client) {
  try {
    const [state] = await getTursoRows(client, "SELECT seq FROM match_state WHERE id = 'demo'");
    const [maximum] = await getTursoRows(client, "SELECT MAX(seq) AS seq FROM balls WHERE match_id = 'demo'");
    if (!state) return { stateSeq: null, maxBallSeq: normalizeSourceValue(maximum?.seq ?? 0), consistent: false };
    const stateSeq = normalizeSourceValue(state.seq), maxBallSeq = normalizeSourceValue(maximum?.seq ?? 0);
    return { stateSeq, maxBallSeq, consistent: stateSeq === maxBallSeq };
  } catch { return { unavailable: true }; }
}

function requiredWithoutDefault(column) {
  return column.notnull === 1 && column.pk === 0 && column.default == null;
}

function sameValue(left, right) {
  const normalize = value => typeof value === 'bigint'
    ? (value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString())
    : value;
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }
  left = normalize(left);
  right = normalize(right);
  return Object.is(left, right);
}

function normalizeSourceValue(value) {
  if (typeof value !== 'bigint') return value;
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value) : value.toString();
}

function normalizeSourceRow(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, normalizeSourceValue(value)]));
}

function sameRow(sourceRow, destinationRow, sourceColumns) {
  return Boolean(destinationRow) && sourceColumns.every(column =>
    sameValue(sourceRow[column.name], destinationRow[column.name]));
}

function chunk(items, size) {
  const result = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
}

function inspectDestinationTable(client, table) {
  return getTursoRows(client, `PRAGMA table_info(${quote(table)})`);
}

async function inspectCompatibility(client, sourceTables) {
  const issues = [];
  const compatibleTables = new Map();
  const uniqueKeysByTable = new Map();
  for (const table of sourceTables) {
    let destinationColumns;
    try { destinationColumns = await inspectDestinationTable(client, table.name); }
    catch (error) {
      issues.push({ table: table.name, reason: 'destination_schema_unavailable' });
      continue;
    }
    if (!destinationColumns.length) {
      issues.push({ table: table.name, reason: 'destination_table_missing' });
      continue;
    }
    const sourceNames = new Set(table.columns.map(column => column.name));
    const destinationNames = new Set(destinationColumns.map(column => column.name));
    const unsupported = table.columns.filter(column => !destinationNames.has(column.name)).map(column => column.name);
    const missingRequired = destinationColumns.filter(column => !sourceNames.has(column.name) && requiredWithoutDefault({
      notnull: Number(column.notnull), pk: Number(column.pk), default: column.dflt_value
    })).map(column => column.name);
    const sourcePk = primaryKey(table.columns);
    const destinationPk = primaryKey(destinationColumns.map(column => ({ ...column, pk: Number(column.pk) })));
    if (unsupported.length) issues.push({ table: table.name, reason: 'source_columns_missing_in_destination', columns: unsupported });
    if (missingRequired.length) issues.push({ table: table.name, reason: 'required_destination_columns_missing_in_source', columns: missingRequired });
    if (JSON.stringify(sourcePk) !== JSON.stringify(destinationPk)) {
      issues.push({ table: table.name, reason: 'primary_key_mismatch', source: sourcePk, destination: destinationPk });
    }
    for (const sourceColumn of table.columns) {
      const destinationColumn = destinationColumns.find(column => column.name === sourceColumn.name);
      if (destinationColumn && String(destinationColumn.type ?? '').trim().toUpperCase() !== sourceColumn.type) {
        issues.push({ table: table.name, reason: 'column_type_mismatch', column: sourceColumn.name,
          source: sourceColumn.type, destination: String(destinationColumn.type ?? '').trim().toUpperCase() });
      }
      if (destinationColumn && Number(destinationColumn.notnull) !== sourceColumn.notnull) {
        issues.push({ table: table.name, reason: 'column_nullability_mismatch', column: sourceColumn.name });
      }
      if (destinationColumn && normalizedDefault(destinationColumn.dflt_value) !== normalizedDefault(sourceColumn.default)) {
        issues.push({ table: table.name, reason: 'column_default_mismatch', column: sourceColumn.name });
      }
    }
    try {
      const [destinationDefinition] = await getTursoRows(client,
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [table.name]);
      const destinationChecks = checkConstraints(destinationDefinition?.sql);
      if (JSON.stringify(table.checkConstraints) !== JSON.stringify(destinationChecks)) {
        issues.push({ table: table.name, reason: 'check_constraint_mismatch' });
      }
      const indexList = await getTursoRows(client, `PRAGMA index_list(${quote(table.name)})`);
      const uniqueKeys = [];
      for (const index of indexList.filter(item => Number(item.unique) === 1)) {
        const indexColumns = (await getTursoRows(client, `PRAGMA index_info(${quote(index.name)})`))
          .sort((a, b) => Number(a.seqno) - Number(b.seqno)).map(item => item.name);
        if (indexColumns.some(name => !name)) {
          issues.push({ table: table.name, reason: 'unsupported_destination_unique_expression' });
          continue;
        }
        if (JSON.stringify(indexColumns) !== JSON.stringify(sourcePk)) uniqueKeys.push(indexColumns);
      }
      uniqueKeysByTable.set(table.name, uniqueKeys);
      const normalizedDestination = uniqueKeys.map(keys => JSON.stringify(keys)).sort();
      const normalizedSource = table.uniqueKeys.map(keys => JSON.stringify(keys)).sort();
      if (JSON.stringify(normalizedSource) !== JSON.stringify(normalizedDestination)) {
        issues.push({ table: table.name, reason: 'unique_index_mismatch' });
      }
      const sourceForeign = table.foreignKeys;
      const destinationForeign = (await getTursoRows(client, `PRAGMA foreign_key_list(${quote(table.name)})`)).map(item => ({
        table: item.table, from: item.from, to: item.to,
        on_update: String(item.on_update).toUpperCase(), on_delete: String(item.on_delete).toUpperCase()
      })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      if (JSON.stringify(sourceForeign) !== JSON.stringify(destinationForeign)) {
        issues.push({ table: table.name, reason: 'foreign_key_mismatch' });
      }
    } catch {
      issues.push({ table: table.name, reason: 'destination_indexes_unavailable' });
    }
    if (sourcePk.length && !unsupported.length && !missingRequired.length &&
        JSON.stringify(sourcePk) === JSON.stringify(destinationPk)) compatibleTables.set(table.name, destinationColumns);
  }
  return { issues, compatibleTables, uniqueKeysByTable };
}

async function matchingDestinationRows(client, table, rows, columns, primaryKeys) {
  const sourceColumns = columns.map(column => column.name);
  const select = `SELECT ${sourceColumns.map(quote).join(', ')} FROM ${quote(table)} WHERE ` +
    primaryKeys.map(column => `${quote(column)} = ?`).join(' AND ');
  const results = [];
  for (const part of chunk(rows, 50)) {
    const statements = part.map(row => ({ sql: select, args: primaryKeys.map(key => row[key]) }));
    results.push(...await batchTurso(client, statements, 'read'));
  }
  return results.map(result => result.rows[0] ?? null);
}

function readRows(db, table, columns, limit = null, offset = 0) {
  const keys = primaryKey(columns);
  const paging = limit == null ? '' : ' LIMIT ? OFFSET ?';
  const statement = db.prepare(`SELECT * FROM ${quote(table)} ORDER BY ${keys.map(quote).join(', ')}${paging}`);
  statement.setReadBigInts(true);
  return statement.all(...(limit == null ? [] : [limit, offset])).map(normalizeSourceRow);
}

async function preflightRows(client, table, rows, columns, uniqueKeys = []) {
  const pk = primaryKey(columns);
  const existing = await matchingDestinationRows(client, table.name, rows, columns, pk);
  const uniqueMatches = new Set();
  for (const keys of uniqueKeys) {
    if (keys.some(key => !columns.some(column => column.name === key))) continue;
    const eligible = rows.map((row, index) => ({ row, index })).filter(item => keys.every(key => item.row[key] != null));
    const matches = await matchingDestinationRows(client, table.name, eligible.map(item => item.row), columns, keys);
    matches.forEach((match, i) => {
      if (match && !pk.every(key => sameValue(match[key], eligible[i].row[key]))) uniqueMatches.add(eligible[i].index);
    });
  }
  let planned = 0, alreadyPresent = 0, conflicts = 0;
  rows.forEach((row, index) => {
    if (!existing[index] && !uniqueMatches.has(index)) planned++;
    else if (!existing[index] && uniqueMatches.has(index)) conflicts++;
    else if (sameRow(row, existing[index], columns)) alreadyPresent++;
    else conflicts++;
  });
  return { planned, alreadyPresent, conflicts };
}

function openReadOnlySource(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) throw new Error('An explicit source SQLite file is required');
  try {
    const info = statSync(sourcePath);
    if (!info.isFile()) throw new Error('Source path must be a SQLite file');
    // Opening read-only and checking file readability prevents a typo from creating a new empty DB.
    const descriptor = openSync(sourcePath, 'r');
    try { readSync(descriptor, Buffer.alloc(1), 0, 1, 0); } finally { closeSync(descriptor); }
  } catch (error) {
    if (error.message === 'Source path must be a SQLite file') throw error;
    throw new Error('Source SQLite file is unavailable or unreadable');
  }
  return new DatabaseSync(sourcePath, { readOnly: true });
}

/**
 * Inspect or import an existing SQLite file into a separately configured Turso
 * database. Dry-run is the default. Destination inserts use DO NOTHING, then
 * exact source-column verification; existing differing rows always stop import.
 */
export async function importSqliteToTurso({ sourcePath, client, dryRun = true, batchSize = 100 } = {}) {
  if (!client || typeof client.execute !== 'function' || typeof client.batch !== 'function') {
    throw new TypeError('An injected Turso client with execute() and batch() is required');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) throw new RangeError('batchSize must be between 1 and 500');
  const db = openReadOnlySource(sourcePath);
  let readTransaction = false;
  try {
    db.exec('BEGIN');
    readTransaction = true;
    if (!sourceIntegrity(db)) throw new Error('Source SQLite integrity check failed');
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
    const unsupportedTables = names.filter(name => !TURSO_IMPORT_ORDER.includes(name));
    const foreignKeyViolations = db.prepare('PRAGMA foreign_key_check').all().length;
    const sourceSequence = sourceDemoSequence(db, names);
    const sourceTables = TURSO_IMPORT_ORDER.filter(name => names.includes(name)).map(name => {
      const columns = columnsFor(db, name);
      const pk = primaryKey(columns);
      const unique = sourceUniqueKeys(db, name, pk);
      const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
      return { name, columns, primaryKey: pk, uniqueKeys: unique.keys,
        uniqueExpressionUnsupported: unique.unsupportedExpression, foreignKeys: sourceForeignKeys(db, name),
        checkConstraints: checkConstraints(definition?.sql) };
    });
    let ledger = [];
    try { ledger = await getTursoRows(client, 'SELECT version, name FROM turso_schema_migrations ORDER BY version'); }
    catch { /* The report below marks an unapplied or unavailable migration ledger. */ }
    const schemaReady = ledger.some(row => Number(row.version) === 1 && row.name === '001_initial.sql');
    const compatibility = await inspectCompatibility(client, sourceTables);
    if (!schemaReady) compatibility.issues.unshift({ table: 'turso_schema_migrations', reason: 'initial_migration_not_applied' });
    if (unsupportedTables.length) compatibility.issues.push({ table: null, reason: 'unsupported_source_tables', tables: unsupportedTables });
    if (foreignKeyViolations) compatibility.issues.push({ table: null, reason: 'source_foreign_key_violations', count: foreignKeyViolations });
    if (sourceSequence && !sourceSequence.consistent) compatibility.issues.push({ table: 'demo', reason: 'source_match_sequence_mismatch' });
    for (const table of sourceTables) {
      if (!table.primaryKey.length) compatibility.issues.push({ table: table.name, reason: 'source_primary_key_missing' });
      if (table.uniqueExpressionUnsupported) compatibility.issues.push({ table: table.name, reason: 'unsupported_source_unique_expression' });
    }

    const tableReports = [];
    for (const table of sourceTables) {
      if (!compatibility.compatibleTables.has(table.name)) {
        const sourceCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${quote(table.name)}`).get().count);
        tableReports.push({ table: table.name, sourceRows: sourceCount, destinationRows: null,
          plannedRows: null, alreadyPresentRows: null, conflicts: null, status: 'incompatible' });
        continue;
      }
      const sourceCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM ${quote(table.name)}`).get().count);
      const [countRow] = await getTursoRows(client, `SELECT COUNT(*) AS count FROM ${quote(table.name)}`);
      const counts = { planned: 0, alreadyPresent: 0, conflicts: 0 };
      for (let offset = 0; offset < sourceCount; offset += batchSize) {
        const rows = readRows(db, table.name, table.columns, batchSize, offset);
        const page = await preflightRows(client, table, rows, table.columns, compatibility.uniqueKeysByTable.get(table.name) ?? []);
        counts.planned += page.planned;
        counts.alreadyPresent += page.alreadyPresent;
        counts.conflicts += page.conflicts;
      }
      tableReports.push({ table: table.name, sourceRows: sourceCount, destinationRows: Number(countRow?.count ?? 0),
        plannedRows: counts.planned, alreadyPresentRows: counts.alreadyPresent, conflicts: counts.conflicts,
        status: counts.conflicts ? 'conflict' : 'compatible' });
    }
    const report = { mode: dryRun ? 'dry-run' : 'import', sourcePath, sourceIntegrity: 'ok',
      sourceForeignKeyViolations: foreignKeyViolations,
      sequenceCheck: { source: sourceSequence, destination: await destinationDemoSequence(client) },
      sourceTables: names,
      sourceMissingTables: TURSO_IMPORT_ORDER.filter(name => !names.includes(name)), schemaCompatible: compatibility.issues.length === 0,
      compatibilityIssues: compatibility.issues, tables: tableReports };
    if (sourceSequence && report.sequenceCheck.destination?.unavailable) {
      report.schemaCompatible = false;
      report.compatibilityIssues.push({ table: 'demo', reason: 'destination_sequence_check_unavailable' });
    }
    if (dryRun) return report;
    if (compatibility.issues.length || tableReports.some(row => row.status !== 'compatible' || row.conflicts > 0)) {
      const error = new Error('Import preflight failed; destination was not modified');
      error.report = report;
      throw error;
    }

    const results = [];
    for (const table of sourceTables) {
      const sourceRows = tableReports.find(item => item.table === table.name)?.sourceRows ?? 0;
      if (!sourceRows) { results.push({ table: table.name, importedRows: 0, verifiedRows: 0 }); continue; }
      const columnNames = table.columns.map(column => column.name);
      const insert = `INSERT INTO ${quote(table.name)} (${columnNames.map(quote).join(', ')}) VALUES (${columnNames.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`;
      let importedRows = 0;
      for (let offset = 0; offset < sourceRows; offset += batchSize) {
        const rows = readRows(db, table.name, table.columns, batchSize, offset);
        const statements = rows.map(row => ({ sql: insert, args: columnNames.map(column => row[column]) }));
        const written = await batchTurso(client, statements, 'write');
        importedRows += written.reduce((sum, result) => sum + Number(result.rowsAffected), 0);
        const stored = await matchingDestinationRows(client, table.name, rows, table.columns, table.primaryKey);
        const mismatch = rows.some((row, index) => !sameRow(row, stored[index], table.columns));
        if (mismatch) {
          const error = new Error(`Imported row verification failed for table ${table.name}; prior committed batches remain safe to resume`);
          error.report = { sourcePath, table: table.name, importedRows };
          throw error;
        }
      }
      results.push({ table: table.name, importedRows, verifiedRows: sourceRows });
    }
    const verified = [];
    for (const table of sourceTables) {
      const [count] = await getTursoRows(client, `SELECT COUNT(*) AS count FROM ${quote(table.name)}`);
      const [expected] = tableReports.filter(item => item.table === table.name);
      verified.push({ table: table.name, sourceRows: expected.sourceRows, destinationRows: Number(count?.count ?? 0),
        importedRows: results.find(item => item.table === table.name)?.importedRows ?? 0,
        verifiedRows: expected.sourceRows });
      if (Number(count?.count ?? 0) < expected.sourceRows) throw new Error(`Final destination count is below source count for table ${table.name}`);
    }
    const destinationSequence = await destinationDemoSequence(client);
    if (sourceSequence && (!destinationSequence || destinationSequence.stateSeq !== sourceSequence.stateSeq ||
        destinationSequence.maxBallSeq !== sourceSequence.maxBallSeq || !destinationSequence.consistent)) {
      throw new Error('Final demo match sequence verification failed');
    }
    return { ...report, mode: 'imported', sequenceCheck: { source: sourceSequence, destination: destinationSequence }, results, verification: verified };
  } finally {
    if (readTransaction) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    db.close();
  }
}

function parseArgs(args) {
  const result = { sourcePath: null, dryRun: true };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source') result.sourcePath = args[++i] ?? null;
    else if (args[i] === '--dry-run') result.dryRun = true;
    else if (args[i] === '--apply') result.dryRun = false;
    else throw new Error('Usage: node src/turso/import-sqlite.js --source <file> [--dry-run|--apply]');
  }
  if (!result.sourcePath) throw new Error('Usage: node src/turso/import-sqlite.js --source <file> [--dry-run|--apply]');
  return result;
}

if (import.meta.main) {
  let client;
  try {
    const options = parseArgs(process.argv.slice(2));
    const { createTursoClient } = await import('./client.js');
    client = createTursoClient({ env: process.env });
    const report = await importSqliteToTurso({ ...options, client });
    console.log(JSON.stringify(report, null, 2));
    if (!options.dryRun && (!report.schemaCompatible || report.tables.some(table => table.conflicts))) process.exitCode = 1;
  } catch (error) {
    // Driver exception messages may contain URLs or credentials. Keep CLI output
    // to a fixed category; the original error remains available to callers.
    console.error(JSON.stringify({ service: 'sqlite_turso_import', event: 'failed', category: 'import_or_preflight_error' }));
    process.exitCode = 1;
  } finally {
    try { await client?.close?.(); } catch {}
  }
}

