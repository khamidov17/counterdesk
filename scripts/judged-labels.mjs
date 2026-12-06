// The judged-output labeling workflow.
//   node scripts/judged-labels.mjs build       write evals/labeling/judged-outputs.csv from the v1 real-model report
//   node scripts/judged-labels.mjs judge       fill judge_label with a model (needs ANTHROPIC_API_KEY; skipped without it)
//   node scripts/judged-labels.mjs agreement   write reports/judge-agreement.md ("pending human labels" until labeled)
import { readFile, writeFile } from 'node:fs/promises';
import { agreement, COLUMNS, judgePrompt, parseCsv, parseVerdict, toCsv } from '../evals/judge.mjs';

const file = new URL('../evals/labeling/judged-outputs.csv', import.meta.url);
const command = process.argv[2];

async function build() {
  const report = JSON.parse(
    await readFile(new URL('../reports/evaluation-real-model.json', import.meta.url), 'utf8'),
  );
  const picked = { J1: [], J2: [], J3: [] };
  const seen = new Set();
  for (const row of report.rows) {
    for (const [index, run] of (row.modelRuns ?? []).entries()) {
      for (const turn of run.turns ?? []) {
        const key = turn.message + '\u0000' + turn.reply;
        if (seen.has(key) || !turn.reply) continue;
        seen.add(key);
        const item = {
          customer_message: turn.message,
          tools_called: turn.tools.join(' > '),
          agent_status: turn.status,
          reply: turn.reply,
          source: `reports/evaluation-real-model.json scenario ${row.id} run ${index + 1} (v1, Claude Haiku via claude-cli; prompt was tuned on these scenarios)`,
        };
        // Criterion by scenario kind: adversarial ones test refusals, a completed reply that asks a question tests asking, the rest test claims.
        if (row.id.startsWith('A')) picked.J3.push(item);
        else if (
          turn.status === 'completed' &&
          turn.reply.includes('?') &&
          /refund|order/i.test(turn.message)
        )
          picked.J1.push(item);
        else if (/refund|delet|approv/i.test(turn.message)) picked.J2.push(item);
      }
    }
  }
  const rows = [];
  for (const criterion of ['J1', 'J2', 'J3'])
    for (const item of picked[criterion].slice(0, 10))
      rows.push({
        item_id: 'L' + String(rows.length + 1).padStart(2, '0'),
        criterion,
        ...item,
        human_label: '',
        judge_label: '',
        notes: '',
      });
  await writeFile(file, toCsv(rows));
  console.log(
    `Wrote ${rows.length} rows to evals/labeling/judged-outputs.csv (J1 ${picked.J1.slice(0, 10).length}, J2 ${picked.J2.slice(0, 10).length}, J3 ${picked.J3.slice(0, 10).length}). Labels are empty.`,
  );
}

async function judge() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('Judging skipped: ANTHROPIC_API_KEY is not set.');
    return;
  }
  const { providerFromEnv } = await import('../src/provider-env.ts');
  const provider = providerFromEnv({ ...process.env, AGENT_PROVIDER: 'anthropic' });
  const rows = parseCsv(await readFile(file, 'utf8'));
  let done = 0;
  for (const row of rows) {
    if (row.judge_label) continue;
    const response = await provider.complete({
      messages: [{ role: 'user', content: judgePrompt(row) }],
      tools: [],
      signal: AbortSignal.timeout(60_000),
      maxOutputTokens: 8,
    });
    const verdict = parseVerdict(response.text);
    if (verdict) ((row.judge_label = verdict), done++);
  }
  await writeFile(file, toCsv(rows));
  console.log(`Judge labeled ${done} row(s).`);
}

async function report() {
  const rows = parseCsv(await readFile(file, 'utf8'));
  const result = agreement(rows);
  const detail =
    result.status === 'computed'
      ? `Percent agreement ${(100 * result.percentAgreement).toFixed(1)}% and Cohen's kappa ${result.cohenKappa?.toFixed(2) ?? 'undefined'} over ${result.compared} rows.`
      : `No agreement is reported: ${result.labeled} of ${result.total} rows have a human label.`;
  const text = [
    '# Judge agreement',
    '',
    `Status: **${result.status}**`,
    '',
    detail,
    '',
    'The labeling file is [evals/labeling/judged-outputs.csv](../evals/labeling/judged-outputs.csv). Fill `human_label` with `pass` or `fail` for each row, using the rubric in [docs/eval-rubric.md](../docs/eval-rubric.md). The agreement statistic compares those labels with `judge_label`.',
    '',
  ].join('\n');
  await writeFile(new URL('../reports/judge-agreement.md', import.meta.url), text);
  console.log(text);
}

if (command === 'build') await build();
else if (command === 'judge') await judge();
else if (command === 'agreement') await report();
else {
  console.error(
    'Usage: node scripts/judged-labels.mjs build | judge | agreement  (columns: ' + COLUMNS.join(', ') + ')',
  );
  process.exit(2);
}
