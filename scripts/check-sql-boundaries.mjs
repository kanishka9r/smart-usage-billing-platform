import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const KNOWN_SCHEMAS = new Set([
  'platform',
  'pricing',
  'metering',
  'ledger',
  'invoicing',
  'budget_guard',
  'notifications',
]);

function moduleToSchema(moduleName) {
  return moduleName.replaceAll('-', '_');
}

function stripTsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

function stripSqlComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '');
}

async function listFilesRecursive(dir, ext) {
  const results = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(full, ext)));
    } else if (entry.name.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

export async function checkSqlBoundaries(rootDir = process.cwd()) {
  const violations = [];
  const srcDir = path.join(rootDir, 'src');
  const migrationsDir = path.join(rootDir, 'migrations');

  // Rule 1: No module reads or writes another module's tables in SQL.
  // Rule 3 (bonus): No Date.now() or SQL now() in business logic.
  const srcEntries = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
  for (const entry of srcEntries) {
    if (!entry.isDirectory()) continue;
    const moduleName = entry.name;
    const ownSchema = moduleToSchema(moduleName);
    const files = await listFilesRecursive(path.join(srcDir, moduleName), '.ts');

    for (const file of files) {
      const raw = await readFile(file, 'utf8');
      const code = stripTsComments(raw);
      const rel = path.relative(rootDir, file).replaceAll('\\', '/');

      // Match SQL table references so JS property accesses like `pricing.calculate()` do not false-positive.
      const schemaRefRegex = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES|TRUNCATE)\s+([a-z][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b/gi;
      let match;
      while ((match = schemaRefRegex.exec(code)) !== null) {
        const schema = match[1].toLowerCase();
        const table = match[2].toLowerCase();
        if (KNOWN_SCHEMAS.has(schema) && schema !== ownSchema) {
          violations.push(
            `[cross-module-table-access] ${rel}: module "${moduleName}" references "${schema}.${table}"`,
          );
        }
      }

      if (/\bDate\.now\s*\(/.test(code)) {
        violations.push(`[forbidden-wall-clock] ${rel}: uses Date.now(); inject Clock instead`);
      }

      // Ignore TS method calls (`clock.now()`) and declarations (`now(): Date`, `now() {`).
      if (/(?<!\.)\bNOW\s*\(\s*\)(?!\s*[:{])/i.test(code)) {
        violations.push(`[forbidden-sql-now] ${rel}: uses SQL now(); pass Clock.now() instead`);
      }
    }
  }

  // Rule 2: Only cross-schema foreign keys allowed are references to platform.customers.
  // Rule 3 (bonus): No SQL now() in migrations.
  const migrationEntries = await readdir(migrationsDir, { withFileTypes: true }).catch(() => []);
  for (const entry of migrationEntries) {
    if (!entry.isDirectory()) continue;
    const moduleName = entry.name;
    const ownSchema = moduleToSchema(moduleName);
    const files = await listFilesRecursive(path.join(migrationsDir, moduleName), '.sql');

    for (const file of files) {
      const raw = await readFile(file, 'utf8');
      const sql = stripSqlComments(raw);
      const rel = path.relative(rootDir, file).replaceAll('\\', '/');

      const fkRegex = /\bREFERENCES\s+([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b/gi;
      let match;
      while ((match = fkRegex.exec(sql)) !== null) {
        const targetSchema = match[1].toLowerCase();
        const targetTable = match[2].toLowerCase();
        const isAllowedCrossSchema = targetSchema === 'platform' && targetTable === 'customers';
        if (targetSchema !== ownSchema && !isAllowedCrossSchema) {
          violations.push(
            `[forbidden-cross-schema-fk] ${rel}: module "${moduleName}" cannot reference "${targetSchema}.${targetTable}" (only platform.customers is allowed)`,
          );
        }
      }

      if (/\bNOW\s*\(\s*\)/i.test(sql)) {
        violations.push(`[forbidden-sql-now] ${rel}: uses SQL now(); pass timestamps explicitly`);
      }
    }
  }

  return violations;
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const violations = await checkSqlBoundaries(process.cwd());
  if (violations.length > 0) {
    console.error('SQL & clock boundary check failed:');
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log('SQL & clock boundary checks passed.');
}
