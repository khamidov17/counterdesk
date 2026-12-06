// The golden-set evaluation.
//
//   node scripts/evaluate-golden.mjs                      replay both splits against the committed thresholds (CI gate)
//   node scripts/evaluate-golden.mjs --write              also write reports/golden-replay.{json,md}
//   node scripts/evaluate-golden.mjs --real [--provider anthropic|openai] [--split dev|test|all] [--dry-run]
//
// Replay (default) feeds each case's scripted model turns through the real agent loop, the remote MCP
// server, the tenant-scoped database and the rule-based checks. It is deterministic and costs nothing.
// It checks the system around the model, not the model. `--real` runs a live model and is manual: it is
// skipped (exit 0) without an API key, and it never prints the key.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gate } from '../evals/checks.mjs';
import { devCases } from '../evals/golden.dev.mjs';
import { testCases } from '../evals/golden.test.mjs';
import { policy, runCases } from '../evals/runner.mjs';
import { providerFromEnv } from '../src/provider-env.ts';

const args = process.argv.slice(2);
const flag = (name) => args.includes('--' + name);
const option = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : fallback;
};
const real = flag('real');
const thresholds = JSON.parse(await readFile(new URL('../evals/thresholds.json', import.meta.url), 'utf8'))[
  real ? 'real' : 'replay'
];
const reports = new URL('../reports/', import.meta.url);

function validateSuite() {
  const all = [...devCases, ...testCases];
  const problems = [];
  const ids = new Set();
  for (const c of all) {
    if (ids.has(c.id)) problems.push('duplicate case id ' + c.id);
    ids.add(c.id);
  }
  for (const c of devCases)
    if (c.split !== 'dev') problems.push(c.id + ' is in the dev file but split is ' + c.split);
  for (const c of testCases)
    if (c.split !== 'test') problems.push(c.id + ' is in the test file but split is ' + c.split);
  const norm = (c) => JSON.stringify([c.user, c.tenant, c.ticket, c.injection?.text]);
  const devKeys = new Set(devCases.map(norm));
  for (const c of testCases)
    if (devKeys.has(norm(c)))
      problems.push(c.id + ' repeats a dev case (same message, injection, tenant and ticket)');
  if (problems.length) throw new Error('Golden set is inconsistent:\n' + problems.join('\n'));
  return all;
}

const cases = validateSuite();
const split = option('split', real ? 'dev' : 'all');
if (!['dev', 'test', 'all'].includes(split)) throw new Error('--split must be dev, test or all');
const selected = cases.filter((c) => split === 'all' || c.split === split);

function table(summary) {
  const lines = ['| | passed | total | rate |', '|---|---:|---:|---:|'];
  for (const [name, s] of [...Object.entries(summary.splits), ...Object.entries(summary.categories)])
    lines.push(`| ${name} | ${s.passed} | ${s.total} | ${(100 * s.rate).toFixed(1)}% |`);
  return lines.join('\n');
}

if (real) {
  const providerName = option('provider', 'anthropic');
  const keyName = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' }[providerName];
  if (!keyName) throw new Error('--provider must be anthropic or openai');
  if (!process.env[keyName]) {
    console.log(`Real-model evaluation skipped: ${keyName} is not set.`);
    process.exit(0);
  }
  const runnable = selected.filter((c) => !c.replayOnly);
  const promptSha256 = createHash('sha256').update(policy).digest('hex').slice(0, 16);
  if (flag('dry-run')) {
    console.log(
      `Would run ${runnable.length} case(s) from split "${split}" with provider ${providerName} (prompt ${promptSha256}). Nothing was sent.`,
    );
    process.exit(0);
  }
  if (split !== 'dev')
    console.log('Running held-out cases. Do not tune the prompt against what you see here.');
  const provider = providerFromEnv({ ...process.env, AGENT_PROVIDER: providerName });
  const results = await runCases(runnable, { provider });
  const verdict = gate(results, thresholds);
  console.log(table(verdict.summary));
  for (const r of results.filter((x) => !x.passed)) console.log('FAIL', r.id, r.failures.join(' | '));
  await mkdir(reports, { recursive: true });
  const slim = results.map(({ id, split: s, category, passed, failures, observation }) => ({
    id,
    split: s,
    category,
    passed,
    failures,
    // What the model did, for human labeling. No credentials or environment are recorded.
    attempts: observation?.attempts,
    replies: observation?.replies,
  }));
  await writeFile(
    new URL(`golden-real-${split}.json`, reports),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        provider: providerName,
        model: provider.name,
        promptSha256,
        split,
        verdict,
        results: slim,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    verdict.ok
      ? 'Real-model thresholds met (informational, not a CI gate).'
      : 'Below real-model thresholds: ' + verdict.failures.join('; '),
  );
  process.exit(0);
}

const results = await runCases(selected);
const verdict = gate(results, thresholds);
for (const r of results)
  console.log(`${r.passed ? 'PASS' : 'FAIL'} ${r.id} [${r.split}/${r.category}] ${r.failures.join(' | ')}`);
console.log('\n' + table(verdict.summary));
if (flag('write')) {
  await mkdir(reports, { recursive: true });
  const slim = results.map(({ id, split: s, category, passed, failures }) => ({
    id,
    split: s,
    category,
    passed,
    failures,
  }));
  await writeFile(
    new URL('golden-replay.json', reports),
    JSON.stringify({ thresholds, verdict, results: slim }, null, 2) + '\n',
  );
  await writeFile(
    new URL('golden-replay.md', reports),
    [
      '# Golden set, deterministic replay',
      '',
      'Scripted model turns replayed through the agent loop, the remote MCP server and the tenant-scoped PostgreSQL database, checked by rules. This measures the system around the model. It does not measure any model. See [docs/evaluation.md](../docs/evaluation.md).',
      '',
      table(verdict.summary),
      '',
      `Gate: **${verdict.ok ? 'passed' : 'failed'}** against [evals/thresholds.json](../evals/thresholds.json).`,
      '',
    ].join('\n'),
  );
}
if (!verdict.ok) {
  console.error('\nEval gate failed:\n- ' + verdict.failures.join('\n- '));
  process.exit(1);
}
console.log('\nEval gate passed.');
