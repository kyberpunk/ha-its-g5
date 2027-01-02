import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('../src/intersection-replay.ts', import.meta.url));
const { outputFiles } = await build({ entryPoints: [path], bundle: true, write: false, format: 'esm' });
const { signalAt } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);

test('replay honors packet ties, expires on the exact microsecond and stops at layout changes', () => {
  const report = (packet_id, received_us, layout_key, group, phase) => ({
    packet_id, received_us, source: { layout_key }, revision: 1, groups: [{ group, phase }],
  });
  const samples = [
    report('9007199254740993', 10_000_000, 'a', 1, 'stop'),
    report('9007199254740994', 10_000_000, 'a', 1, 'green'),
    report('9007199254740995', 11_000_000, 'a', 2, 'dark'),
    report('9007199254740996', 13_000_000, 'b', 2, 'green'),
  ];
  assert.equal(signalAt(samples, 10_000_000, '9007199254740993').groups.get(1), 'stop');
  assert.equal(signalAt(samples, 10_000_000).groups.get(1), 'green');
  assert.equal(signalAt(samples, 11_999_999).groups.get(1), 'green');
  assert.equal(signalAt(samples, 12_000_000).groups.has(1), false);
  assert.deepEqual([...signalAt(samples, 13_000_000).groups], [[2, 'green']]);
  assert.equal(signalAt(samples, 15_000_000).groups.size, 0);
});

test('forecast lookup snapshots one report without carrying groups forward', async () => {
  const { predictionAt } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
  const first = { packet_id: '9007199254740993', received_us: 10_000_000, groups: [{ group: 7 }] };
  const tied = { packet_id: '9007199254740994', received_us: 10_000_000, groups: [{ group: 1 }] };
  const revised = { packet_id: '9007199254740995', received_us: 11_000_000, groups: [] };
  const reports = [first, tied, revised];
  assert.equal(predictionAt(reports, first.received_us, first.packet_id), first);
  assert.equal(predictionAt(reports, first.received_us), tied);
  assert.equal(predictionAt(reports, 10_999_999), tied);
  assert.equal(predictionAt(reports, 11_000_000), revised);
  assert.equal(predictionAt(reports, 12_999_999), revised);
  assert.equal(predictionAt(reports, 13_000_000), undefined);
  assert.equal(predictionAt(reports, 9_999_999), undefined);
});
