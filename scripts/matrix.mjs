// The tests on every supported combination: Node.js x Multer x AWS SDK, each in a fresh copy
// of the project so the working tree is never changed.
//
//   node scripts/matrix.mjs            # all combinations
//   node scripts/matrix.mjs --quick    # oldest and newest of each only
//
// Node.js versions come from nvm (~/.nvm/versions/node). A version that is not installed is
// reported as "missing" and makes the run fail, so a gap cannot pass unseen.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const quick = process.argv.includes('--quick');
const NODES = quick ? ['20', '26'] : ['20', '22', '24', '26'];
const MULTERS = quick
  ? ['2.0.0', 'latest']
  : ['2.0.0', '2.1.0', '2.2.0', '2.3.0', '2.4.0', 'latest'];
const SDKS = quick
  ? ['3.0.0', 'latest']
  : ['3.0.0', '3.100.0', '3.300.0', '3.600.0', '3.800.0', '3.1000.0', 'latest'];

function nodeBinary(major) {
  const root = join(homedir(), '.nvm', 'versions', 'node');
  if (!existsSync(root)) return undefined;
  const versions = readdirSync(root)
    .filter((name) => name.startsWith(`v${major}.`))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return versions.length ? join(root, versions.at(-1), 'bin') : undefined;
}

const work = mkdtempSync(join(tmpdir(), 'multer-s3-upload-matrix-'));
for (const entry of [
  'index.js',
  'index.mjs',
  'index.d.ts',
  'index.d.mts',
  'lib',
  'test',
  'package.json',
]) {
  cpSync(entry, join(work, entry), { recursive: true });
}
const run = (bin, command, args) =>
  execFileSync(join(bin, command), args, {
    cwd: work,
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });

const results = [];
let failed = false;
try {
  for (const node of NODES) {
    const bin = nodeBinary(node);
    if (!bin) {
      results.push([`Node ${node}`, 'missing']);
      failed = true;
      continue;
    }
    rmSync(join(work, 'node_modules'), { recursive: true, force: true });
    run(bin, 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund']);
    for (const multer of MULTERS) {
      for (const sdk of SDKS) {
        // Every Multer version with the newest SDK and every SDK version with the newest Multer,
        // plus the oldest pair: the two do not know each other.
        if (multer !== 'latest' && sdk !== 'latest' && !(multer === MULTERS[0] && sdk === SDKS[0]))
          continue;
        const label = `Node ${node}, multer ${multer}, @aws-sdk/client-s3 ${sdk}`;
        try {
          run(bin, 'npm', [
            'install',
            '--no-save',
            '--ignore-scripts',
            '--no-audit',
            '--no-fund',
            '--legacy-peer-deps',
            `multer@${multer}`,
            `@aws-sdk/client-s3@${sdk}`,
          ]);
          // The comparison with multer-s3 needs the SDK that multer-s3's own dependency asks for.
          const files = [
            'test/detect.test.js',
            'test/upload.test.js',
            'test/express.test.js',
            ...(sdk === 'latest' ? ['test/compat.test.js'] : []),
          ];
          const output = run(bin, 'node', ['--test', '--test-reporter=tap', ...files]);
          const count = (name) =>
            Number(output.match(new RegExp(`^# ${name} (\\d+)`, 'm'))?.[1] ?? -1);
          results.push([label, `pass ${count('pass')}, skipped ${count('skipped')}`]);
        } catch (error) {
          failed = true;
          const output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
          results.push([
            label,
            `FAILED ${output.match(/^not ok .*$/m)?.[0] ?? output.trim().split('\n').at(-1)}`,
          ]);
        }
        console.log(results.at(-1).join(': '));
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(
  `\n${results.length} combinations, ${results.filter(([, r]) => r.startsWith('pass')).length} passed`,
);
process.exit(failed ? 1 : 0);
