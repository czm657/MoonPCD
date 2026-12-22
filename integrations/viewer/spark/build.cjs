'use strict';

const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const outdir = path.resolve(__dirname, '../../../_build/spark');
fs.mkdirSync(outdir, { recursive: true });
const worker = esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'surface-worker.js')],
  bundle: true, minify: true, write: false, target: 'es2022',
}).outputFiles[0].text;
esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'renderer.js')],
  outfile: path.join(outdir, 'spark.bundle.js'),
  format: 'iife',
  globalName: 'MoonPCDSpark',
  bundle: true,
  minify: true,
  define: { __MOON_SURFACE_WORKER__: JSON.stringify(worker) },
  legalComments: 'inline',
  target: 'es2022',
});
console.log('Bundled Spark and Three.js for the offline viewer');
