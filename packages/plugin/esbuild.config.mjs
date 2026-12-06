import esbuild from 'esbuild';
import builtins from 'builtin-modules';

const watch = process.argv.includes('--watch');

const ctx = await esbuild.context({
  entryPoints: ['src/main.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  outfile: 'main.js',
  sourcemap: watch ? 'inline' : false,
  minify: !watch,
  treeShaking: true,
  logLevel: 'info',
  external: ['obsidian', 'electron', '@codemirror/*', '@lezer/*', ...builtins],
  // Движок рассчитан на WebView без Node: если что-то потянуло node:*, сборка должна упасть здесь.
});

if (watch) await ctx.watch();
else { await ctx.rebuild(); await ctx.dispose(); }
