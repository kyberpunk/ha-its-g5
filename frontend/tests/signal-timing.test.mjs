import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('../src/signal-timing.ts', import.meta.url));
const { outputFiles } = await build({ entryPoints: [path], bundle: true, write: false, format: 'esm' });
const { predictionText, predictionWindow, predictionScale, senderClock } =
  await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

test('timing text rounds in the correct direction and keeps open bounds and small estimates distinct', () => {
  assert.equal(predictionText({ earliest_ms: 9000, likely_ms: 12000, latest_ms: 15000 }, 'en'), 'Likely in 12 s');
  assert.equal(predictionWindow({ earliest_ms: 9100, latest_ms: 15001 }, 'en'), '9–16 s');
  assert.equal(predictionText({ earliest_ms: 400, latest_ms: 800 }, 'en'), '0.4–0.8 s');
  assert.equal(predictionText({ earliest_ms: 100, latest_ms: 100 }, 'en'), 'Under 1 s');
  assert.equal(predictionText({ earliest_ms: 0, latest_ms: 0 }, 'en'), 'Due at report time');
  assert.equal(predictionText({ earliest_ms: 0, latest_ms: 4000 }, 'en'), 'Within 4 s');
  assert.equal(predictionText({ earliest_ms: 8001 }, 'en'), 'At least 8 s');
  assert.equal(predictionText(undefined, 'en'), '—');
  assert.equal(predictionScale([{ earliest_ms: 8, latest_ms: 50000 }, { earliest_ms: 150000, latest_ms: 200000 }]), 60000);
});

test('sender dates are inferred with UTC rollover, valid leap years and an uncertainty limit', () => {
  const received = value => Date.parse(value) * 1000;
  assert.equal(senderClock({ moy: 525599, ms_in_minute: 58500 }, received('2027-01-01T00:00:02Z')).generatedUs,
    received('2026-12-31T23:59:58.500Z'));
  assert.equal(senderClock({ moy: 527039, ms_in_minute: 1000 }, received('2029-01-01T00:00:00Z')).generatedUs,
    received('2028-12-31T23:59:01Z'));
  assert.equal(senderClock({ moy: 527039, ms_in_minute: 1000 }, received('2027-01-01T00:00:00Z')).generatedUs, undefined);
  assert.equal(senderClock({ moy: 0, ms_in_minute: 10 }, received('2026-12-31T23:59:58Z')).generatedUs,
    received('2027-01-01T00:00:00.010Z'));
  assert.equal(senderClock({ moy: 0, ms_in_minute: 60001 }, received('2027-01-01T00:00:00Z')), undefined);
});
