import { spawnSync } from 'node:child_process';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const rootDir = process.cwd();
const probeFile = path.join(rootDir, 'src', 'metering', '__forbidden_import_probe__.ts');

const depcruiseBin = path.join(
  rootDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'depcruise.cmd' : 'depcruise',
);

try {
  // Forbidden deep import bypassing src/pricing/index.ts.
  await writeFile(
    probeFile,
    "import { priceUnits } from '../pricing/pricing.js';\nexport const probe = priceUnits;\n",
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
  if (result.status === 0) {
    console.error('ERROR: Expected boundary check to fail on forbidden deep import, but it passed!');
    process.exit(1);
  }

  if (!output.includes('no-cross-module-deep-import')) {
    console.error('ERROR: Boundary check failed, but not for no-cross-module-deep-import:');
    console.error(output);
    process.exit(1);
  }

  console.log('PASS: Forbidden deep import was rejected by dependency-cruiser:');
  console.log(output.trim());
} finally {
  await unlink(probeFile).catch(() => {});
}
