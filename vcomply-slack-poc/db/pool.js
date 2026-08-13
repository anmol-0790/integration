/**
 * pool.js
 * =========================================================================
 * Single shared `pg` connection pool for the whole app.
 *
 * Every query anywhere in this codebase MUST go through this pool using
 * parameterized queries ($1, $2, ...) — never string-concatenate user
 * input into SQL. The `pg` driver sends parameters separately from the
 * query text over the wire, so this is what actually prevents SQL
 * injection (not escaping/sanitizing strings by hand).
 * =========================================================================
 */

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Most managed Postgres providers (RDS, Supabase, Render, etc.) require
  // SSL. Set PGSSLMODE=require in .env when connecting to one of those.
  ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : false,
  max: parseInt(process.env.PG_POOL_MAX || '10', 10)
});

pool.on('error', (err) => {
  // Fired on idle client errors (e.g. connection dropped by the server) —
  // log and let the process supervisor decide whether to restart.
  console.error('[pg pool] Unexpected error on idle client:', err.message);
});

module.exports = pool;
