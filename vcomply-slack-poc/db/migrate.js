/**
 * migrate.js
 * =========================================================================
 * Tiny convenience runner: executes db/schema.sql against DATABASE_URL.
 * Equivalent to: psql "$DATABASE_URL" -f db/schema.sql
 *
 * Usage:  node db/migrate.js
 *         node db/migrate.js --seed   (also loads db/seed.sql after)
 * =========================================================================
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const pool = require('./pool');

async function run() {
  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

  console.log('Applying schema.sql ...');
  await pool.query(schemaSql);
  console.log('Schema applied.');

  if (process.argv.includes('--seed')) {
    const seedSql = fs.readFileSync(path.join(__dirname, 'seed.sql'), 'utf8');
    console.log('Applying seed.sql ...');
    await pool.query(seedSql);
    console.log('Seed data applied.');
  }

  await pool.end();
}

run().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
