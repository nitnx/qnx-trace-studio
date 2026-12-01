/** Regenerates samples/*.trace|csv|json from the deterministic scenarios. `npm run samples` */
import { mkdirSync, writeFileSync } from 'node:fs';
import { toCsv, toJson, toText } from '../engine/parser';
import { brakingTrace, ipcTrace, surgicalTrace } from '../engine/scenarios';

mkdirSync('samples', { recursive: true });
const out: [string, () => string][] = [
  ['samples/braking.trace', () => toText(brakingTrace(false))],
  ['samples/braking-inversion.json', () => toJson(brakingTrace(false))],
  ['samples/braking_fixed.trace', () => toText(brakingTrace(true))],
  ['samples/surgical_robot.csv', () => toCsv(surgicalTrace())],
  ['samples/ipc_bottleneck.json', () => toJson(ipcTrace())],
];
for (const [f, g] of out) {
  writeFileSync(f, g());
  console.log(`wrote ${f}`);
}
