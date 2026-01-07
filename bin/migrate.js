#!/usr/bin/env node

import { program } from "commander";
import { format } from "date-fns";
import { Client } from "pg";
import fs from "fs";
import path from "path";
import readline from "readline";

// Configuration from environment variables
const DB_URL = process.env.DATABASE_URL;
const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR || "db/migrations";
const VIEWS_DIR = process.env.VIEWS_DIR || "db/views";
const MIGRATIONS_TABLE = process.env.MIGRATIONS_TABLE || "_migrations";

if (!DB_URL) {
  console.error("DATABASE_URL environment variable is required.");
  process.exit(1);
}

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

// Helper: Get DB client
async function getClient() {
  const client = new Client({ connectionString: DB_URL });
  await client.connect();
  return client;
}

// Helper: Prompt for input
function prompt(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// Command: create [name]
program
  .command("create [name]")
  .description("Create a new migration")
  .action(async (name) => {
    if (!name) {
      name = await prompt("Enter migration name: ");
      if (!name) {
        console.error("Migration name is required.");
        process.exit(1);
      }
    }
    const normalized = toSnakeCase(name);
    const timestamp = currentTimestamp();
    const folderName = `${timestamp}_${normalized}`;
    const dirPath = path.join(MIGRATIONS_DIR, folderName);

    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(path.join(dirPath, "up.sql"), "");
    fs.writeFileSync(path.join(dirPath, "down.sql"), "");

    console.log(`Created migration: ${dirPath}`);
  });

// Helper: Run migrations up
async function runUp() {
  const client = await getClient();
  try {
    // Ensure migrations table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL UNIQUE,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // Get applied migrations
    const { rows: applied } = await client.query(
      `SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY name`,
    );
    const appliedSet = new Set(applied.map((r) => r.name));

    // Get all migration folders
    if (!fs.existsSync(MIGRATIONS_DIR)) {
      console.log("No migrations directory found.");
      return;
    }
    const folders = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((item) =>
        fs.statSync(path.join(MIGRATIONS_DIR, item)).isDirectory(),
      )
      .sort();

    for (const folder of folders) {
      if (!appliedSet.has(folder)) {
        const upPath = path.join(MIGRATIONS_DIR, folder, "up.sql");
        if (!fs.existsSync(upPath)) {
          console.error(`Missing up.sql in ${folder}`);
          continue;
        }
        const sql = fs.readFileSync(upPath, "utf8");
        await client.query("BEGIN");
        try {
          await client.query(sql);
          await client.query(`INSERT INTO ${MIGRATIONS_TABLE} (name) VALUES ($1)`, [
            folder,
          ]);
          await client.query("COMMIT");
          console.log(`Applied: ${folder}`);
        } catch (err) {
          await client.query("ROLLBACK");
          console.error(`Failed on ${folder}: ${err.message}`);
          throw err;
        }
      }
    }
  } finally {
    client.end();
  }
}

// Helper: Run views
async function runViews() {
  const client = await getClient();
  try {
    if (!fs.existsSync(VIEWS_DIR)) {
      console.log("No views directory found.");
      return;
    }
    const files = fs
      .readdirSync(VIEWS_DIR)
      .filter((file) => file.endsWith(".sql"))
      .sort();

    if (files.length === 0) {
      console.log("No view files found.");
      return;
    }

    await client.query("BEGIN");
    try {
      for (const file of files) {
        const viewName = path.basename(file, ".sql");
        const sql = fs.readFileSync(path.join(VIEWS_DIR, file), "utf8").trim();
        const fullSql = `CREATE OR REPLACE VIEW ${viewName} AS ${sql};`;
        await client.query(fullSql);
        console.log(`Applied view: ${viewName}`);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(`Failed to apply views: ${err.message}`);
      throw err;
    }
  } finally {
    client.end();
  }
}

// Command: up
program
  .command("up")
  .description("Run pending migrations")
  .action(async () => {
    await runUp();
  });

// Command: all
program
  .command("all")
  .description("Run pending migrations then apply views")
  .action(async () => {
    await runUp();
    await runViews();
  });

// Command: down [name]
program
  .command("down [name]")
  .description("Rollback a migration (or latest if no name)")
  .action(async (name) => {
    const client = await getClient();
    try {
      let target = name;
      if (!target) {
        const { rows } = await client.query(
          `SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY applied_at DESC LIMIT 1`,
        );
        if (rows.length === 0) {
          console.log("No migrations to rollback.");
          return;
        }
        target = rows[0].name;
      }
      const confirm = await prompt(`Rollback ${target}? (y/N): `);
      if (!confirm.toLowerCase().startsWith("y")) {
        console.log("Aborted.");
        return;
      }

      const downPath = path.join(MIGRATIONS_DIR, target, "down.sql");
      if (!fs.existsSync(downPath)) {
        console.error(`Missing down.sql for ${target}`);
        return;
      }
      const sql = fs.readFileSync(downPath, "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(`DELETE FROM ${MIGRATIONS_TABLE} WHERE name = $1`, [target]);
        await client.query("COMMIT");
        console.log(`Rolled back: ${target}`);
      } catch (err) {
        await client.query("ROLLBACK");
        console.error(`Failed on rollback ${target}: ${err.message}`);
        throw err;
      }
    } finally {
      client.end();
    }
  });

// Command: views
program
  .command("views")
  .description("Apply views")
  .action(async () => {
    await runViews();
  });

// Command: list
program
  .command("list")
  .description("List applied and pending migrations")
  .action(async () => {
    const client = await getClient();
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
          id SERIAL PRIMARY KEY,
          name VARCHAR(255) NOT NULL UNIQUE,
          applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
      `);

      const { rows: applied } = await client.query(
        `SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY name`,
      );
      const appliedSet = new Set(applied.map((r) => r.name));

      let pending = [];
      if (fs.existsSync(MIGRATIONS_DIR)) {
        const folders = fs
          .readdirSync(MIGRATIONS_DIR)
          .filter((item) =>
            fs.statSync(path.join(MIGRATIONS_DIR, item)).isDirectory(),
          )
          .sort();
        pending = folders.filter((f) => !appliedSet.has(f));
      }

      console.log("Applied migrations:");
      applied.forEach((row) => console.log(`  ${row.name}`));
      console.log("\nPending migrations:");
      pending.forEach((p) => console.log(`  ${p}`));
    } finally {
      client.end();
    }
  });

// Command: config
program
  .command("config")
  .description("Show current configuration")
  .action(() => {
    console.log("Current configuration:");
    console.log(`  DATABASE_URL: ${DB_URL ? "✓ Set" : "✗ Not set"}`);
    console.log(`  MIGRATIONS_DIR: ${MIGRATIONS_DIR}`);
    console.log(`  VIEWS_DIR: ${VIEWS_DIR}`);
    console.log(`  MIGRATIONS_TABLE: ${MIGRATIONS_TABLE}`);
  });

program.parse(process.argv);
