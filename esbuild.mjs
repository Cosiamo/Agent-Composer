import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const nodeShared = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  logLevel: 'info',
};

const configs = [
  {
    ...nodeShared,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    external: ['vscode'],
  },
  {
    ...nodeShared,
    entryPoints: ['src/antigravityMcpBridge.ts'],
    outfile: 'dist/antigravityMcpBridge.js',
  },
  {
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    sourcemap: true,
    logLevel: 'info',
    entryPoints: ['src/webview/sidebar.ts'],
    outfile: 'dist/webview.js',
  },
];

if (watch) {
  const ctxs = await Promise.all(configs.map((c) => esbuild.context(c)));
  await Promise.all(ctxs.map((c) => c.watch()));
} else {
  await Promise.all(configs.map((c) => esbuild.build(c)));
}
