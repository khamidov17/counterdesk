import { stripTypeScriptTypes } from 'node:module';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const { version } = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
await mkdir(new URL('dist/', root), { recursive: true });
for (const name of ['tools', 'server', 'cli']) {
  const source = await readFile(new URL(`src/${name}.ts`, root), 'utf8');
  const out = new URL(`dist/${name}.js`, root);
  await writeFile(
    out,
    stripTypeScriptTypes(source, { mode: 'strip' }).replace(
      /["']__PACKAGE_VERSION__["']/,
      JSON.stringify(version),
    ),
  );
  if (name === 'cli') await chmod(out, 0o755);
}
