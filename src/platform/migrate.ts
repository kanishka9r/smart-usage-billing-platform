import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SystemClock, type Clock } from './clock.js';
import { createPool } from './db.js';

export interface MigrationResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

function orderModules(modules: string[]): string[] {
  // platform must always migrate first because other modules may reference platform.customers.
  const sorted = [...modules].sort((a, b) => a.localeCompare(b));
  const platformIndex = sorted.indexOf('platform');
  if (platformIndex > 0) {
    sorted.splice(platformIndex, 1);
    sorted.unshift('platform');
  }
  return sorted;
}

export async function runMigrations(
  databaseUrl: string,
  migrationsDir: string,
  clock: Clock = new SystemClock(),
): Promise<MigrationResult> {
  const pool = createPool(databaseUrl);
  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    // Bootstrap tracking table inside the platform schema without SQL now().
    await client.query('CREATE SCHEMA IF NOT EXISTS platform');
    await client.query(`
      CREATE TABLE IF NOT EXISTS platform.schema_migrations (
        module     TEXT NOT NULL,
        filename   TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (module, filename)
      )
    `);

    const entries = await readdir(migrationsDir, { withFileTypes: true });
    const modules = orderModules(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));

    for (const moduleName of modules) {
      const moduleDir = path.join(migrationsDir, moduleName);
      const files = (await readdir(moduleDir))
        .filter((file) => file.endsWith('.sql'))
        .sort((a, b) => a.localeCompare(b));

      for (const filename of files) {
        const key = `${moduleName}/${filename}`;
        const existing = await client.query<{ filename: string }>(
          `SELECT filename
           FROM platform.schema_migrations
           WHERE module = $1 AND filename = $2`,
          [moduleName, filename],
        );

        if (existing.rowCount && existing.rowCount > 0) {
          skipped.push(key);
          continue;
        }

        const sql = await readFile(path.join(moduleDir, filename), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(
            `INSERT INTO platform.schema_migrations (module, filename, applied_at)
             VALUES ($1, $2, $3)`,
            [moduleName, filename, clock.now()],
          );
          await client.query('COMMIT');
          applied.push(key);
        } catch (error) {
          await client.query('ROLLBACK');
          throw new Error(`Migration failed for ${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    return { applied, skipped };
  } finally {
    client.release();
    await pool.end();
  }
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL environment variable is required to run migrations');
  }

  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const result = await runMigrations(databaseUrl, migrationsDir, new SystemClock());
  console.log(
    `Migrations complete: ${result.applied.length} applied, ${result.skipped.length} skipped`,
  );
  for (const item of result.applied) {
    console.log(`  applied: ${item}`);
  }
  for (const item of result.skipped) {
    console.log(`  skipped: ${item}`);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
