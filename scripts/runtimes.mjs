// Runtime and bundler test: installs the packed tarball into fresh projects and
// runs it through every tool users run it with. Each tool has its own way to mix
// ES modules and CommonJS: an import can work in Node.js and be `undefined` in Bun
// or Next.js. So each tool is run, not assumed.
//
//   node scripts/runtimes.mjs                       # packs this folder first
//   node scripts/runtimes.mjs --from-registry 1.0.0 # a published version
//   node scripts/runtimes.mjs --only bun,webpack    # some targets
//   node scripts/runtimes.mjs --express 4           # another Express version
//   node scripts/runtimes.mjs --multer 2.0.0 --sdk 3.0.0  # other peer versions
//   node scripts/runtimes.mjs --all                 # also the early-warning targets
//
// Needs no S3: each project starts a stand-in of its own. Install scripts are disabled in the projects, so Bun and
// Deno run from their platform packages. Used by: ci.yml, canary.yml,
// release.yml, gates.sh.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
// The real name of the folder: on Windows runners the temporary folder has a
// short name (RUNNER~1). Vite then sees one file under two names and bundles
// the package twice.
const work = mkdtempSync(join(realpathSync.native(tmpdir()), 'multer-s3-upload-runtimes-'));

// Resolves with the output; rejects, with the start and end of it, on failure.
function run(cmd, args, cwd, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5 * 60 * 1000,
      // On Windows npm and npx are .cmd files, which only a shell can start.
      shell: process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx'),
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', DENO_NO_UPDATE_CHECK: '1', ...env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve(output);
      const lines = output.split('\n').map((line) => line.slice(0, 300));
      const shown = lines.length > 60 ? [...lines.slice(0, 20), '…', ...lines.slice(-40)] : lines;
      reject(new Error(`${cmd} ${args.join(' ')}\n${shown.join('\n')}`));
    });
  });
}

let spec;
if (option('--from-registry')) {
  spec = `multer-s3-upload@${option('--from-registry')}`;
} else {
  const packed = await run(
    'npm',
    ['pack', '--silent', '--ignore-scripts', '--pack-destination', work],
    root,
  );
  spec = join(work, packed.trim().split('\n').pop());
}

const express = option('--express') ?? '5';
const multerVersion = option('--multer') ?? '2';
const sdkVersion = option('--sdk') ?? '3';

// What every target runs: a real Express server with Multer and this storage, a
// real S3 client, and an S3 stand-in that answers one PutObject. A bundler that
// mixes up the default import would give an object instead of the function here.
const body = `
async function check() {
  const failed = [];
  if (multerS3 !== named) failed.push('default and named import differ');
  if (typeof AUTO_CONTENT_TYPE !== 'function' || typeof DEFAULT_CONTENT_TYPE !== 'function') failed.push('constants');
  const received = [];
  const s3 = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push([req.method, req.url, req.headers['content-type'], Buffer.concat(chunks).length]);
      res.writeHead(200, { etag: '"e"' });
      res.end();
    });
  });
  await new Promise((resolve) => s3.listen(0, '127.0.0.1', resolve));
  const client = new S3Client({
    region: 'us-east-1',
    endpoint: 'http://127.0.0.1:' + s3.address().port,
    forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const upload = multer({
    storage: multerS3({ s3: client, bucket: 'b', contentType: AUTO_CONTENT_TYPE, key: (req, file, cb) => cb(null, file.originalname) }),
  });
  const app = express();
  app.post('/', upload.single('file'), (req, res) => res.json([req.file.key, req.file.size, req.file.contentType, req.file.bucket]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const png = new Uint8Array(100);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'text/html' }), 'a.png');
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/', { method: 'POST', body: form });
    const got = await response.text();
    if (got !== '["a.png",100,"image/png","b"]') failed.push(got);
    if (JSON.stringify(received) !== '[["PUT","/b/a.png?x-id=PutObject","image/png",100]]') failed.push(JSON.stringify(received));
  } finally {
    server.closeAllConnections?.();
    server.close();
    s3.closeAllConnections?.();
    s3.close();
    client.destroy();
  }
  if (failed.length) throw new Error('RUNTIME CHECK FAILED: ' + failed.join('; '));
  console.log('RUNTIME CHECK OK');
  return 'ok';
}
`;
const app = {
  'esm.mjs': `import http from 'node:http';\nimport express from 'express';\nimport multer from 'multer';\nimport { S3Client } from '@aws-sdk/client-s3';\nimport multerS3, { AUTO_CONTENT_TYPE, DEFAULT_CONTENT_TYPE, multerS3 as named } from 'multer-s3-upload';\n${body}export { check };\n`,
  'cjs.cjs': `const http = require('node:http');\nconst express = require('express');\nconst multer = require('multer');\nconst { S3Client } = require('@aws-sdk/client-s3');\nconst multerS3 = require('multer-s3-upload');\nconst { AUTO_CONTENT_TYPE, DEFAULT_CONTENT_TYPE, multerS3: named } = multerS3;\n${body}module.exports = { check };\n`,
  'main.mjs': `import { check } from './esm.mjs';\nexport default await check();\n`,
  // For CommonJS output, which has no top-level await.
  'entry.mjs': `import { check } from './esm.mjs';\ncheck().catch((error) => { console.error(error); process.exit(1); });\n`,
  'cjs-main.cjs': `require('./cjs.cjs').check().catch((error) => { console.error(error); process.exit(1); });\n`,
};

const bundle = (config) =>
  `module.exports = { mode: 'production', target: 'node', entry: './entry.mjs', output: { path: __dirname + '/out', filename: 'out.cjs' }${config} };\n`;

const nextApp = {
  'app/layout.tsx':
    'export default function Layout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n',
  'app/page.tsx':
    "// @ts-ignore plain JavaScript\nimport ok from '../main.mjs';\nexport default function Page() { return <p>{ok}</p>; }\n",
  'app/api/check/route.ts':
    "// @ts-ignore plain JavaScript\nimport ok from '../../../main.mjs';\nexport async function GET() { return new Response(ok); }\n",
};
const nextDeps = (major, react) => [
  `next@${major}`,
  `react@${react}`,
  `react-dom@${react}`,
  'typescript@5',
  `@types/react@${react}`,
  '@types/node@22',
];

// The binary of a tool that ships one package per platform.
function platformBinary(dir, scope, prefix, file) {
  const base = join(dir, 'node_modules', scope);
  for (const name of existsSync(base) ? readdirSync(base) : []) {
    const path = join(base, name, file);
    if (name.startsWith(prefix) && existsSync(path)) return path;
  }
  throw new Error(`no ${scope}/${prefix}* binary was installed for this platform`);
}
const bun = (dir) => platformBinary(dir, '@oven', 'bun-', 'bin/bun');
const deno = (dir) => platformBinary(dir, '@deno', '', 'deno');
const expectOk = (output) => {
  if (!output.includes('RUNTIME CHECK OK')) throw new Error(`the check did not run\n${output}`);
};

const targets = {
  node: { run: async (dir) => expectOk(await run('node', ['main.mjs'], dir)) },
  'node-require': { run: async (dir) => expectOk(await run('node', ['cjs-main.cjs'], dir)) },
  // The setup of the README, compiled by the TypeScript compiler.
  ...Object.fromEntries(
    [10, 11, 12].map((major) => [
      `nest${major}`,
      {
        deps: [
          ...['common', 'core', 'platform-express'].map((name) => `@nestjs/${name}@${major}`),
          ...[
            'reflect-metadata@0.2',
            'rxjs@7',
            'typescript@5',
            '@types/node@22',
            '@types/express@5',
            '@types/multer@2',
          ],
        ],
        noExpress: true,
        files: {
          'nest.ts': `import 'reflect-metadata';
import http from 'node:http';
import { Controller, Module, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FileInterceptor } from '@nestjs/platform-express';
import { S3Client } from '@aws-sdk/client-s3';
import multerS3, { AUTO_CONTENT_TYPE, type File } from 'multer-s3-upload';

const received: unknown[] = [];
const s3 = http.createServer((req, res) => {
  let size = 0;
  req.on('data', (chunk: Buffer) => (size += chunk.length));
  req.on('end', () => {
    received.push([req.method, req.url, req.headers['content-type'], size]);
    res.writeHead(200, { etag: '"e"' });
    res.end();
  });
});
const client = new S3Client({
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:${25780 + major}',
  forcePathStyle: true,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});

@Controller()
class AppController {
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: multerS3({ s3: client, bucket: 'b', contentType: AUTO_CONTENT_TYPE, key: (req, file, cb) => cb(null, file.originalname) }),
    }),
  )
  upload(@UploadedFile() file: File) {
    return [file.key, file.size, file.contentType, file.bucket];
  }
}
@Module({ controllers: [AppController] })
class AppModule {}

async function main() {
  await new Promise<void>((resolve) => s3.listen(${25780 + major}, '127.0.0.1', resolve));
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  await app.listen(0, '127.0.0.1');
  const png = new Uint8Array(100);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'text/html' }), 'a.png');
  const got = await (await fetch((await app.getUrl()) + '/upload', { method: 'POST', body: form })).text();
  await app.close();
  s3.close();
  client.destroy();
  if (got !== '["a.png",100,"image/png","b"]') throw new Error(got);
  if (JSON.stringify(received) !== '[["PUT","/b/a.png?x-id=PutObject","image/png",100]]') throw new Error(JSON.stringify(received));
  console.log('RUNTIME CHECK OK');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
`,
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              module: 'nodenext',
              target: 'es2022',
              strict: true,
              skipLibCheck: true,
              esModuleInterop: true,
              experimentalDecorators: true,
              emitDecoratorMetadata: true,
              outDir: 'out',
            },
            files: ['nest.ts'],
          }),
        },
        run: async (dir) => {
          await run('npx', ['tsc'], dir);
          expectOk(await run('node', ['out/nest.js'], dir));
        },
      },
    ]),
  ),
  tsx: {
    deps: ['tsx@4'],
    run: async (dir) => expectOk(await run('npx', ['tsx', 'main.mjs'], dir)),
  },
  bun: { deps: ['bun@1'], run: async (dir) => expectOk(await run(bun(dir), ['main.mjs'], dir)) },
  'bun-build': {
    deps: ['bun@1'],
    run: async (dir) => {
      const args = ['build', 'entry.mjs', '--target=node', '--minify'];
      await run(bun(dir), [...args, '--outfile=out/out.mjs'], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  deno: {
    // Another version for the day on which a new one is broken on npm.
    deps: [`deno@${process.env.DENO_VERSION ?? 2}`],
    run: async (dir) =>
      expectOk(await run(deno(dir), ['run', '-A', '--node-modules-dir=manual', 'main.mjs'], dir)),
  },
  webpack: {
    deps: ['webpack@5', 'webpack-cli@6'],
    files: { 'webpack.config.cjs': bundle(', optimization: { minimize: false }') },
    run: async (dir) => {
      await run('npx', ['webpack'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  // Early warning only: webpack 5.114 replaced Terser with a minifier of its
  // own that gives two variables one name in some code. 5.113 works.
  'webpack-minified': {
    early: true,
    deps: ['webpack@5', 'webpack-cli@6'],
    files: { 'webpack.config.cjs': bundle('') },
    run: async (dir) => {
      await run('npx', ['webpack'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  rspack: {
    deps: ['@rspack/core@2', '@rspack/cli@2'],
    files: { 'rspack.config.cjs': bundle('') },
    run: async (dir) => {
      await run('npx', ['rspack', 'build'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
    },
  },
  rollup: {
    deps: [
      'rollup@4',
      '@rollup/plugin-node-resolve@16',
      '@rollup/plugin-commonjs@28',
      '@rollup/plugin-json@6',
    ],
    files: {
      'rollup.config.mjs': `import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
export default { input: 'main.mjs', output: { file: 'out/out.mjs', format: 'es', inlineDynamicImports: true }, plugins: [resolve({ preferBuiltins: true }), commonjs(), json()] };
`,
    },
    run: async (dir) => {
      await run('npx', ['rollup', '-c'], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  'vite-ssr': {
    deps: ['vite@7'],
    files: {
      'vite.config.mjs':
        "export default { build: { ssr: 'main.mjs', outDir: 'out' }, ssr: { noExternal: true } };\n",
    },
    run: async (dir) => {
      await run('npx', ['vite', 'build'], dir);
      expectOk(await run('node', ['out/main.mjs'], dir));
    },
  },
  esbuild: {
    deps: ['esbuild@0'],
    run: async (dir) => {
      const args = ['entry.mjs', '--bundle', '--platform=node', '--minify', '--tree-shaking=true'];
      await run('npx', ['esbuild', ...args, '--format=cjs', '--outfile=out/out.cjs'], dir);
      expectOk(await run('node', ['out/out.cjs'], dir));
      // CommonJS code that uses require() for Node.js modules cannot be bundled into an ES
      // module without help. Express, Multer and the AWS SDK stay outside; for this package the
      // bundle gets the require() that esbuild's documentation recommends.
      const banner =
        "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);";
      const esm = [
        '--format=esm',
        '--external:express',
        '--external:multer',
        '--external:@aws-sdk/client-s3',
        banner,
        '--outfile=out/out.mjs',
      ];
      await run('npx', ['esbuild', ...args, ...esm], dir);
      expectOk(await run('node', ['out/out.mjs'], dir));
    },
  },
  jest: {
    deps: ['jest@30'],
    files: {
      'esm.test.mjs':
        "import { check } from './esm.mjs';\ntest('loads', async () => expect(await check()).toBe('ok'));\n",
      'cjs.test.cjs':
        "test('loads', async () => expect(await require('./cjs.cjs').check()).toBe('ok'));\n",
    },
    run: async (dir) =>
      await run('npx', ['jest', '--testMatch', '**/*.test.?js'], dir, {
        NODE_OPTIONS: '--experimental-vm-modules',
      }),
  },
  vitest: {
    deps: ['vitest@4'],
    files: {
      'app.test.mjs':
        "import { expect, test } from 'vitest';\nimport ok from './main.mjs';\ntest('loads', () => expect(ok).toBe('ok'));\n",
      'inline.config.mjs':
        "export default { test: { server: { deps: { inline: ['multer-s3-upload'] } } } };\n",
    },
    run: async (dir) => {
      await run('npx', ['vitest', 'run'], dir);
      await run('npx', ['vitest', 'run', '-c', 'inline.config.mjs'], dir);
    },
  },
  // Next.js 14 has Turbopack only in `next dev`; its build uses webpack.
  next14: {
    deps: nextDeps(14, 18),
    files: nextApp,
    run: async (dir) => run('npx', ['next', 'build'], dir),
  },
  next15: {
    deps: nextDeps(15, 19),
    files: nextApp,
    run: async (dir) => {
      await run('npx', ['next', 'build', '--turbopack'], dir);
      await run('npx', ['next', 'build'], dir);
    },
  },
  next16: {
    deps: nextDeps(16, 19),
    files: nextApp,
    run: async (dir) => {
      await run('npx', ['next', 'build'], dir);
      await run('npx', ['next', 'build', '--webpack'], dir);
    },
  },
};

const all = process.argv.includes('--all');
const names =
  option('--only')?.split(',') ??
  Object.keys(targets).filter((name) => all || !targets[name].early);
for (const name of names) {
  if (!targets[name]) {
    throw new Error(`Unknown target "${name}": ${Object.keys(targets).join(', ')}`);
  }
}

async function test(name) {
  const target = targets[name];
  const dir = join(work, name);
  const files = { 'package.json': '{ "private": true }\n', ...app, ...target.files };
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), code);
  }
  // --legacy-peer-deps: npm's resolver crashes on Vitest's optional peers
  // ("Cannot read properties of null (reading 'edgesOut')").
  const install = ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund'];
  const peers = [
    ...(target.noExpress ? [] : [`express@${express}`]),
    `multer@${multerVersion}`,
    `@aws-sdk/client-s3@${sdkVersion}`,
  ];
  await run('npm', [...install, ...peers, spec, ...(target.deps ?? [])], dir);
  await target.run(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

// A few at a time: each target is an install and a build of its own.
const failures = [];
const queue = [...names];
async function worker() {
  for (let name = queue.shift(); name; name = queue.shift()) {
    const started = Date.now();
    try {
      await test(name);
      console.log(`✔ ${name} (${Math.round((Date.now() - started) / 1000)} s)`);
    } catch (error) {
      failures.push(name);
      console.error(`✘ ${name}\n${error.message}`);
    }
  }
}
await Promise.all(Array.from({ length: Math.min(3, availableParallelism()) }, worker));
rmSync(work, { recursive: true, force: true, maxRetries: 5 });
console.log(
  failures.length
    ? `failed: ${failures.join(', ')}`
    : `all ${names.length} runtimes and bundlers load the package (Express ${express}, node ${process.version})`,
);
process.exit(failures.length ? 1 : 0);
