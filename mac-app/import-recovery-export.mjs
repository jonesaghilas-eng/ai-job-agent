import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const exportDir = process.argv[2];
if (!exportDir) throw new Error('Usage: node mac-app/import-recovery-export.mjs <export-dir>');

const databaseUrl = process.env.DATABASE_URL ?? 'postgresql://nexus:nexus@127.0.0.1:54329/nexus';
const manifest = JSON.parse(fs.readFileSync(path.join(exportDir, 'manifest.json'), 'utf8'));
const client = new pg.Client({ connectionString: databaseUrl });

function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    if (value.__nexusType === 'bigint') return value.value;
    if (value.__nexusType === 'bytes') return Buffer.from(value.value, 'base64');
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
  }
  return value;
}

function quote(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function insertRows(table, rows, jsonColumns) {
  if (!rows.length) return;
  const columns = Object.keys(rows[0]);
  const batchSize = 50;
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    const values = [];
    const tuples = batch.map((row) => {
      const placeholders = columns.map((column) => {
        const value = decode(row[column]);
        values.push(jsonColumns.has(column) && value !== null ? JSON.stringify(value) : value);
        return `$${values.length}`;
      });
      return `(${placeholders.join(',')})`;
    });
    await client.query(
      `INSERT INTO ${quote(table)} (${columns.map(quote).join(',')}) VALUES ${tuples.join(',')} ON CONFLICT DO NOTHING`,
      values,
    );
  }
}

await client.connect();
try {
  const exportedTables = Object.keys(manifest.tables);
  const { rows: localTableRows } = await client.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
  );
  const localTables = new Set(localTableRows.map((row) => row.tablename));
  const { rows: jsonColumnRows } = await client.query(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type IN ('json', 'jsonb')`,
  );
  const jsonColumnsByTable = new Map();
  for (const row of jsonColumnRows) {
    const columns = jsonColumnsByTable.get(row.table_name) ?? new Set();
    columns.add(row.column_name);
    jsonColumnsByTable.set(row.table_name, columns);
  }
  const tables = exportedTables.filter((table) => localTables.has(table));
  const deferredTables = exportedTables.filter((table) => !localTables.has(table));
  if (deferredTables.length) {
    console.log(`Deferred until workflow initialization: ${deferredTables.join(', ')}`);
  }
  await client.query('BEGIN');
  await client.query('SET LOCAL session_replication_role = replica');
  for (const table of [...tables].reverse()) {
    await client.query(`TRUNCATE TABLE ${quote(table)} CASCADE`);
  }
  for (const table of tables) {
    const rows = JSON.parse(fs.readFileSync(path.join(exportDir, `${table}.json`), 'utf8'));
    await insertRows(table, rows, jsonColumnsByTable.get(table) ?? new Set());
    const { rows: countRows } = await client.query(`SELECT count(*)::int AS count FROM ${quote(table)}`);
    if (countRows[0].count !== rows.length) {
      throw new Error(`${table}: imported ${countRows[0].count}, expected ${rows.length}`);
    }
    console.log(`${table}: ${rows.length}`);
  }
  await client.query('COMMIT');
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
