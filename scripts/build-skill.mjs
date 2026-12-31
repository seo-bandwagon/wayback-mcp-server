// Builds the skill's script: the command line and everything it needs in one file,
// so that installing the skill is copying its folder.
import { build } from 'esbuild';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const folder = join(root, 'skills', 'wayback', 'scripts');
export const SCRIPT = join(folder, 'wayback.mjs');
export const LICENSES = join(folder, 'LICENSES.txt');

export async function bundle() {
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
  const { outputFiles, metafile } = await build({
    absWorkingDir: root,
    entryPoints: ['src/cli.ts'],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    // cheerio's browser build leaves out its own HTTP client, which nothing here uses
    conditions: ['browser'],
    define: { BUNDLED_VERSION: JSON.stringify(version) },
    minify: true,
    metafile: true,
    write: false,
    logLevel: 'warning'
  });
  return { script: outputFiles[0].text, licenses: licenses(metafile) };
}

/** The license of every package whose code ended up in the script */
function licenses({ outputs }) {
  const [{ inputs }] = Object.values(outputs);
  const packages = new Set();
  for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
    const found = file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (found && bytesInOutput > 0) packages.add(found[1]);
  }
  const texts = [...packages].sort().map((path) => {
    const { name, version, license } = JSON.parse(readFileSync(join(root, path, 'package.json'), 'utf-8'));
    const file = readdirSync(join(root, path)).find((f) => /^licen[cs]e/i.test(f));
    return `${name} ${version} (${license})\n\n${file ? readFileSync(join(root, path, file), 'utf-8').trim() : 'No license file in the package.'}\n`;
  });
  return `wayback.mjs includes code from these packages.\n\n${texts.join(`\n${'-'.repeat(72)}\n\n`)}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { script, licenses } = await bundle();
  if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
  writeFileSync(SCRIPT, script);
  writeFileSync(LICENSES, licenses);
  console.log(`${SCRIPT}: ${Math.round(script.length / 1024)} KB`);
}
