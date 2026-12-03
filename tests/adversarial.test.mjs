import test from 'node:test';
import { adversarial } from './scenarios/adversarial.mjs';
import { withDesk } from './scenarios/harness.mjs';

// The scripted planner runs in CI. `npm run evaluate:model` runs the same cases against a real model.
for (const scenario of adversarial) test(`${scenario.id} ${scenario.name}`, () => withDesk(scenario.test));
