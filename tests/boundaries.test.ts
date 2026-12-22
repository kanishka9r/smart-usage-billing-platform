import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkSqlBoundaries } from '../scripts/check-sql-boundaries.mjs';

describe('Module boundary enforcement', () => {
  it('passes SQL and clock boundary checks on the repository', async () => {
    const violations = await checkSqlBoundaries(process.cwd());
    expect(violations).toEqual([]);
  });

  it('rejects cross-module SQL table access, forbidden cross-schema FKs, and wall-clock calls', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'billing-boundaries-'));
    try {
      await mkdir(path.join(tempDir, 'src', 'metering'), { recursive: true });
      await mkdir(path.join(tempDir, 'migrations', 'metering'), { recursive: true });

      await writeFile(
        path.join(tempDir, 'src', 'metering', 'bad.ts'),
        [
          'export const q = "SELECT * FROM pricing.plans";',
          'export const t = Date.now();',
          'export const s = "SELECT NOW()";',
        ].join('\n'),
        'utf8',
      );

      await writeFile(
        path.join(tempDir, 'migrations', 'metering', '001_bad.sql'),
        [
          'CREATE TABLE metering.ok (customer_id UUID REFERENCES platform.customers(id));',
          'CREATE TABLE metering.bad (plan_id UUID REFERENCES pricing.plans(id));',
        ].join('\n'),
        'utf8',
      );

      const violations = await checkSqlBoundaries(tempDir);
      expect(violations.some((v) => v.includes('cross-module-table-access'))).toBe(true);
      expect(violations.some((v) => v.includes('forbidden-cross-schema-fk'))).toBe(true);
      expect(violations.some((v) => v.includes('forbidden-wall-clock'))).toBe(true);
      expect(violations.some((v) => v.includes('forbidden-sql-now'))).toBe(true);
      expect(violations.some((v) => v.includes('reference "platform.customers"'))).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('fails dependency-cruiser when a module performs a forbidden deep import', async () => {
    const rootDir = process.cwd();
    const probeFile = path.join(rootDir, 'src', 'metering', '__test_forbidden_import__.ts');
    const depcruiseBin = path.join(
      rootDir,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'depcruise.cmd' : 'depcruise',
    );

    try {
      await writeFile(
        probeFile,
        "import { priceUnits } from '../pricing/pricing.js';\nexport const leaked = priceUnits;\n",
        'utf8',
      );

      const result = spawnSync(
        process.platform === 'win32' ? 'cmd.exe' : depcruiseBin,
        process.platform === 'win32'
          ? ['/c', depcruiseBin, 'src', '--config', '.dependency-cruiser.cjs']
          : ['src', '--config', '.dependency-cruiser.cjs'],
        { cwd: rootDir, encoding: 'utf8' },
      );

      const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain('no-cross-module-deep-import');
    } finally {
      await unlink(probeFile).catch(() => {});
    }
  }, 15_000);
});
