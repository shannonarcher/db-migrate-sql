import { format } from "date-fns";
import { Client } from "pg";
import fs from "fs";
import path from "path";

// Helper: Normalize name to snake_case
function toSnakeCase(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function currentTimestamp() {
  return format(new Date(), "yyyyMMddHHmmss");
}

/**
 * Get a PostgreSQL client
 * @param {string} databaseUrl - PostgreSQL connection string
 * @returns {Promise<Client>}
 */
async function getClient(databaseUrl) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  return client;
}

/**
 * Create a new migration
 * @param {Object} options
 * @param {string} options.name - Migration name
 * @param {string} [options.migrationsDir='db/migrations'] - Directory for migrations
 * @returns {Promise<string>} Path to created migration folder
 */
export async function createMigration({ name, migrationsDir = "db/migrations" }) {
  const normalized = toSnakeCase(name);
  const timestamp = currentTimestamp();
  const folderName = `${timestamp}_${normalized}`;
  const dirPath = path.join(migrationsDir, folderName);

  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, "up.sql"), "");
  fs.writeFileSync(path.join(dirPath, "down.sql"), "");

  return dirPath;
}

/**
 * Run all pending migrations
 * @param {Object} options
 * @param {string} options.databaseUrl - PostgreSQL connection string
 * @param {string} [options.migrationsDir='db/migrations'] - Directory containing migrations
 * @param {string} [options.migrationsTable='_migrations'] - Table name for tracking migrations
 * @returns {Promise<string[]>} List of applied migration names
 */
export async function runMigrations({
  databaseUrl,
  migrationsDir = "db/migrations",
  migrationsTable = "_migrations",
}) {
  const client = await getClient(databaseUrl);
  const appliedMigrations = [];

  try {
    // Ensure migrations table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${migrationsTable} (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Get applied migrations
    const { rows: applied } = await client.query(
      `SELECT name FROM ${migrationsTable} ORDER BY name`,
    );
    const appliedSet = new Set(applied.map((r) => r.name));

    // Get all migration folders
    if (!fs.existsSync(migrationsDir)) {
      return appliedMigrations;
    }

    const folders = fs
      .readdirSync(migrationsDir)
      .filter((item) =>
        fs.statSync(path.join(migrationsDir, item)).isDirectory(),
      )
      .sort();

    for (const folder of folders) {
      if (!appliedSet.has(folder)) {
        const upPath = path.join(migrationsDir, folder, "up.sql");
        if (!fs.existsSync(upPath)) {
          throw new Error(`Missing up.sql in ${folder}`);
        }

        const sql = fs.readFileSync(upPath, "utf8");
        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query(
            `INSERT INTO ${migrationsTable} (name) VALUES ($1)`,
            [folder],
          );
          await client.query("COMMIT");
          appliedMigrations.push(folder);
        } catch (err) {
          await client.query("ROLLBACK");
          throw new Error(`Failed on ${folder}: ${err.message}`);
        }
      }
    }
  } finally {
    client.end();
  }

  return appliedMigrations;
}

/**
 * Rollback a migration
 * @param {Object} options
 * @param {string} options.databaseUrl - PostgreSQL connection string
 * @param {string} options.name - Migration name to rollback
 * @param {string} [options.migrationsDir='db/migrations'] - Directory containing migrations
 * @param {string} [options.migrationsTable='_migrations'] - Table name for tracking migrations
 * @returns {Promise<void>}
 */
export async function rollbackMigration({
  databaseUrl,
  name,
  migrationsDir = "db/migrations",
  migrationsTable = "_migrations",
}) {
  const client = await getClient(databaseUrl);

  try {
    const downPath = path.join(migrationsDir, name, "down.sql");
    if (!fs.existsSync(downPath)) {
      throw new Error(`Missing down.sql for ${name}`);
    }

    const sql = fs.readFileSync(downPath, "utf8");
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query(`DELETE FROM ${migrationsTable} WHERE name = $1`, [
        name,
      ]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw new Error(`Failed on rollback ${name}: ${err.message}`);
    }
  } finally {
    client.end();
  }
}

/**
 * Apply database views
 * @param {Object} options
 * @param {string} options.databaseUrl - PostgreSQL connection string
 * @param {string} [options.viewsDir='db/views'] - Directory containing view SQL files
 * @returns {Promise<string[]>} List of applied view names
 */
export async function applyViews({
  databaseUrl,
  viewsDir = "db/views",
}) {
  const client = await getClient(databaseUrl);
  const appliedViews = [];

  try {
    if (!fs.existsSync(viewsDir)) {
      return appliedViews;
    }

    const files = fs
      .readdirSync(viewsDir)
      .filter((file) => file.endsWith(".sql"))
      .sort();

    if (files.length === 0) {
      return appliedViews;
    }

    await client.query("BEGIN");
    try {
      for (const file of files) {
        const viewName = path.basename(file, ".sql");
        const sql = fs.readFileSync(path.join(viewsDir, file), "utf8").trim();
        const fullSql = `CREATE OR REPLACE VIEW ${viewName} AS ${sql};`;
        await client.query(fullSql);
        appliedViews.push(viewName);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw new Error(`Failed to apply views: ${err.message}`);
    }
  } finally {
    client.end();
  }

  return appliedViews;
}

/**
 * List applied and pending migrations
 * @param {Object} options
 * @param {string} options.databaseUrl - PostgreSQL connection string
 * @param {string} [options.migrationsDir='db/migrations'] - Directory containing migrations
 * @param {string} [options.migrationsTable='_migrations'] - Table name for tracking migrations
 * @returns {Promise<{applied: string[], pending: string[]}>}
 */
export async function listMigrations({
  databaseUrl,
  migrationsDir = "db/migrations",
  migrationsTable = "_migrations",
}) {
  const client = await getClient(databaseUrl);

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${migrationsTable} (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    const { rows: applied } = await client.query(
      `SELECT name FROM ${migrationsTable} ORDER BY name`,
    );
    const appliedSet = new Set(applied.map((r) => r.name));

    let pending = [];
    if (fs.existsSync(migrationsDir)) {
      const folders = fs
        .readdirSync(migrationsDir)
        .filter((item) =>
          fs.statSync(path.join(migrationsDir, item)).isDirectory(),
        )
        .sort();
      pending = folders.filter((f) => !appliedSet.has(f));
    }

    return {
      applied: applied.map((r) => r.name),
      pending,
    };
  } finally {
    client.end();
  }
}
