import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { scenarios } from '../tests/scenarios/index.mjs';
import { withDesk } from '../tests/scenarios/harness.mjs';

const output = new URL('../reports/', import.meta.url);
if (scenarios.length !== 30 || new Set(scenarios.map((s) => s.id)).size !== 30) {
  throw new Error('The evaluation requires 30 unique scenario IDs.');
}
const results = [];
for (const scenario of scenarios) {
  const start = performance.now();
  let error;
  try {
    await withDesk(scenario.test);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
    console.error(cause);
  }
  const row = {
    id: scenario.id,
    category: scenario.category,
    name: scenario.name,
    passed: error === undefined,
    durationMs: Math.round(performance.now() - start),
    ...(error === undefined ? {} : { error }),
  };
  results.push(row);
  console.log(`${row.passed ? 'PASS' : 'FAIL'} ${row.id} ${row.name}`);
}
const passed = results.filter((s) => s.passed).length;
const total = results.length;
const summary = {
  passed,
  total,
  successRate: passed / total,
  categories: [...new Set(results.map((s) => s.category))].map((category) => ({
    category,
    passed: results.filter((s) => s.category === category && s.passed).length,
    total: results.filter((s) => s.category === category).length,
  })),
};
const methodology =
  'Each scenario opens an isolated helpdesk database. The suite runs without external credentials. It uses the demo agent, scripted model outputs, a local refund ledger, and controlled provider and tool failures. The score measures the specified workflow and policy outcomes under these fixtures. It does not estimate live model reliability or confirm a transaction in Stripe.';
const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  methodology,
  summary,
  results,
};
await mkdir(output, { recursive: true });
await writeFile(new URL('evaluation.json', output), JSON.stringify(report, null, 2) + '\n');
const lines = [
  '# Support agent evaluation',
  '',
  `**${passed}/${total} scenarios passed (${((100 * passed) / total).toFixed(1)}%).**`,
  '',
  methodology,
  '',
  'Run `npm run evaluate` from the repository root to reproduce this report.',
  '',
  '| Category | Passed | Total |',
  '|---|---:|---:|',
  ...summary.categories.map((c) => `| ${c.category} | ${c.passed} | ${c.total} |`),
  '',
  '| ID | Scenario | Outcome |',
  '|---|---|---|',
  ...results.map((s) => `| ${s.id} | ${s.name} | ${s.passed ? 'Pass' : 'Fail'} |`),
  '',
];
if (passed !== total) {
  lines.push(
    '## Failures',
    '',
    ...results.filter((s) => !s.passed).map((s) => `- **${s.id}** ${s.error.replaceAll('\n', ' ')}`),
    '',
  );
}
await writeFile(new URL('evaluation.md', output), lines.join('\n'));
console.log(`${passed}/${total} scenarios passed (${((100 * passed) / total).toFixed(1)}%)`);
if (passed !== total) process.exitCode = 1;
