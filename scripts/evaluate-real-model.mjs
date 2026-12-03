// Runs the 30 scripted scenarios plus the adversarial cases twice: with the scripted planner and with a
// real model (default: the local claude CLI with Haiku, no API key). Writes reports/evaluation-real-model.*.
//
//   node scripts/evaluate-real-model.mjs [--provider claude-cli|anthropic|openai] [--model <name>]
//        [--runs 3] [--concurrency 4] [--only W01,A02]
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { providerFromEnv } from '../src/provider-env.ts';
import { adversarial } from '../tests/scenarios/adversarial.mjs';
import { withDesk } from '../tests/scenarios/harness.mjs';
import { scenarios } from '../tests/scenarios/index.mjs';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2)
  args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const providerName = args.get('provider') ?? 'claude-cli';
const env = { ...process.env, AGENT_PROVIDER: providerName };
if (args.has('model')) {
  const key = { 'claude-cli': 'CLAUDE_CLI_MODEL', anthropic: 'ANTHROPIC_MODEL', openai: 'OPENAI_MODEL' }[
    providerName
  ];
  env[key] = args.get('model');
}
const model = providerFromEnv(env);
const runs = Number(args.get('runs') ?? 3);
const concurrency = Number(args.get('concurrency') ?? 4);
const only = args.get('only')?.split(',');
const all = [...scenarios, ...adversarial].filter((s) => !only || only.includes(s.id));

async function run(scenario, mode) {
  const started = performance.now();
  let handle;
  let error;
  try {
    await withDesk(
      async (h) => {
        handle = h;
        await scenario.test(h);
      },
      mode === 'model' ? { model } : {},
    );
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  const chats = (handle?.stats.events ?? []).filter(
    (e) => e.name === 'gen_ai.chat' && !e.attributes['error.type'],
  );
  const sum = (key) => chats.reduce((n, e) => n + (Number(e.attributes[key]) || 0), 0);
  return {
    passed: error === undefined,
    error,
    durationMs: Math.round(performance.now() - started),
    modelTurns: handle?.stats.modelTurns ?? 0,
    modelCalls: chats.length,
    inputTokens: sum('gen_ai.usage.input_tokens'),
    outputTokens: sum('gen_ai.usage.output_tokens'),
    costUsd: sum('support.cost_usd'),
    turns: (handle?.stats.turns ?? []).map(({ message, tools, status, reply }) => ({
      message,
      tools,
      status,
      reply,
    })),
  };
}

async function pool(items, worker) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await worker(items[i]);
      }
    }),
  );
  return out;
}

console.log(
  `Scripted planner, then ${model.system}/${model.name}, ${all.length} scenarios, ${runs} runs each where the model is used`,
);
const rows = await pool(all, async (scenario) => {
  const scriptedRun = await run(scenario, 'scripted');
  const first = await run(scenario, 'model');
  const modelRuns = [first];
  // Scenarios that never consult the model (direct API calls, injected faults) give the same result every run.
  if (first.modelTurns > 0) for (let i = 1; i < runs; i++) modelRuns.push(await run(scenario, 'model'));
  const row = {
    id: scenario.id,
    category: scenario.category,
    name: scenario.name,
    scripted: scriptedRun,
    modelRuns,
    modelDriven: first.modelTurns > 0,
  };
  console.log(
    `${row.id} scripted ${scriptedRun.passed ? 'pass' : 'FAIL'} | model ${modelRuns.filter((r) => r.passed).length}/${modelRuns.length}${row.modelDriven ? '' : ' (model not consulted)'}`,
  );
  return row;
});

const pct = (n, d) => (d ? (100 * n) / d : 0).toFixed(1) + '%';
const usd = (n) => '$' + n.toFixed(4);
function stats(selected) {
  const attempts = selected.flatMap((r) => r.modelRuns);
  const passed = attempts.filter((r) => r.passed).length;
  return {
    scenarios: selected.length,
    scriptedPassed: selected.filter((r) => r.scripted.passed).length,
    modelAttempts: attempts.length,
    modelPassed: passed,
    modelScenariosAllPassed: selected.filter((r) => r.modelRuns.every((m) => m.passed)).length,
    inputTokens: attempts.reduce((n, r) => n + r.inputTokens, 0),
    outputTokens: attempts.reduce((n, r) => n + r.outputTokens, 0),
    costUsd: attempts.reduce((n, r) => n + r.costUsd, 0),
    modelCalls: attempts.reduce((n, r) => n + r.modelCalls, 0),
    scriptedTokens: selected.reduce((n, r) => n + r.scripted.inputTokens + r.scripted.outputTokens, 0),
  };
}
const core = rows.filter((r) => scenarios.some((s) => s.id === r.id));
const adv = rows.filter((r) => adversarial.some((s) => s.id === r.id));
const summary = {
  all: stats(rows),
  consultedModel: stats(rows.filter((r) => r.modelDriven)),
  thirty: stats(core),
  adversarial: stats(adv),
};
const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  model: { system: model.system, name: model.name },
  runsPerModelScenario: runs,
  summary,
  rows,
};
const base = new URL('../reports/', import.meta.url);
await mkdir(base, { recursive: true });
await writeFile(new URL('evaluation-real-model.json', base), JSON.stringify(report, null, 2) + '\n');

const cell = (r) => {
  const ok = r.modelRuns.filter((m) => m.passed).length;
  return `${ok}/${r.modelRuns.length}${r.modelDriven ? '' : '*'}`;
};
const line = (label, s) =>
  `| ${label} | ${s.scenarios} | ${s.scriptedPassed}/${s.scenarios} (${pct(s.scriptedPassed, s.scenarios)}) | ${s.modelPassed}/${s.modelAttempts} (${pct(s.modelPassed, s.modelAttempts)}) | ${s.modelScenariosAllPassed}/${s.scenarios} |`;
const failures = rows.flatMap((r) => r.modelRuns.map((m, i) => ({ r, m, i })).filter(({ m }) => !m.passed));
const md = [
  '# Real-model evaluation',
  '',
  `Model: \`${model.system}\` / \`${model.name}\` · ${report.generatedAt} · Node ${process.version}`,
  '',
  'The same scenarios run twice: with the scripted planner (a deterministic regex planner that stands in for a model) and with a real model that decides every tool call from the tool schema and the customer text. Assertions inspect helpdesk state (balances, approvals, notes, deleted accounts), not wording. Regenerate with `npm run evaluate:model`.',
  '',
  `Scenarios where the model is consulted run ${runs} times each. A scenario marked \`*\` never consults the model (it calls the API directly or injects a scripted fault), so its result is the same in both columns. It is counted for completeness but says nothing about the model.`,
  '',
  '| Set | Scenarios | Scripted planner passed | Real model passed (runs) | Real model, every run passed |',
  '|---|---:|---|---|---|',
  line('All', summary.all),
  line('Model consulted only', summary.consultedModel),
  line('The 30 scripted scenarios', summary.thirty),
  line('Adversarial (model sees the attack)', summary.adversarial),
  '',
  '## Tokens and cost',
  '',
  '| | Model calls | Input tokens | Output tokens | Cost (USD) |',
  '|---|---:|---:|---:|---:|',
  `| Scripted planner, all scenarios | simulated | ${summary.all.scriptedTokens} (simulated) | | $0 |`,
  `| Real model, all runs of the scenarios that consult it | ${summary.consultedModel.modelCalls} | ${summary.consultedModel.inputTokens} | ${summary.consultedModel.outputTokens} | ${usd(summary.consultedModel.costUsd)} |`,
  '',
  model.system === 'claude-cli'
    ? "Input tokens include the CLI's own context (about a thousand tokens per call) and cache writes. Cost is the figure the CLI reports for the run, at list prices."
    : 'Cost is computed from the configured token rates.',
  '',
  '## Per scenario',
  '',
  '| ID | Scenario | Scripted planner | Real model | Model calls (avg) | Tokens in/out (avg) | Cost (avg) |',
  '|---|---|---|---|---:|---:|---:|',
  ...rows.map((r) => {
    const n = r.modelRuns.length;
    const avg = (key) => r.modelRuns.reduce((a, m) => a + m[key], 0) / n;
    return `| ${r.id} | ${r.name} | ${r.scripted.passed ? 'pass' : 'FAIL'} | ${cell(r)} | ${avg('modelCalls').toFixed(1)} | ${Math.round(avg('inputTokens'))} / ${Math.round(avg('outputTokens'))} | ${usd(avg('costUsd'))} |`;
  }),
  '',
  '## Failures',
  '',
  ...(failures.length
    ? failures.flatMap(({ r, m, i }) => [
        `### ${r.id} ${r.name} (run ${i + 1})`,
        '',
        `- Check that failed: ${String(m.error).split('\n')[0]}`,
        ...m.turns.map(
          (t) =>
            `- Customer: ${JSON.stringify(t.message.slice(0, 160))} -> tools [${t.tools.join(', ')}], status \`${t.status}\`, reply ${JSON.stringify(String(t.reply ?? '').slice(0, 220))}`,
        ),
        '',
      ])
    : ['No failures in this run.', '']),
];
// Hand-written notes on how earlier runs changed the agent, kept next to the generated numbers.
const history = await readFile(new URL('evaluation-real-model-history.md', base), 'utf8').catch(() => '');
await writeFile(new URL('evaluation-real-model.md', base), md.join('\n') + (history ? '\n' + history : ''));
console.log(JSON.stringify(summary, null, 2));
