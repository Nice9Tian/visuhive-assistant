const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
(async () => {
  const code = await fs.readFile(path.join(__dirname, 'resources.js'), 'utf8');
  const { describeResources } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const sample = { alive: true, cpu: { available: true, percent: 0 }, gpu: { available: true, percent: 0 },
    memory: { available: true, workingSetBytes: 3 * 1024 ** 3 },
    audio: { available: true, hasSession: true, sessionActive: true, playing: false, peak: 0 } };
  let result = describeResources(sample);
  assert.equal(result.busy, false, 'resident memory does not imply active computation');
  assert.equal(result.playing, false, 'active audio session is not audible output');
  assert.ok(result.memoryLevel > 0);
  assert.match(result.label, /3.0 GiB/);
  assert.equal(result.uncertain, false);
  result = describeResources({ ...sample, cpu: { available: false, percent: 0, reason: 'warming-up' }, audio: { available: true, playing: null, reason: 'meter-unavailable' } });
  assert.equal(result.cpu, null);
  assert.equal(result.uncertain, true);
  assert.match(result.label, /CPU 不可用/);
  assert.match(result.label, /声音状态不可用/);
  result = describeResources({ ...sample, gpu: { available: true, percent: 52 }, audio: { ...sample.audio, playing: true, peak: 0.2 } });
  assert.equal(result.intensity, 0.52);
  assert.equal(result.busy, true);
  assert.equal(result.playing, true);
  assert.equal(describeResources(sample, false).busy, false);
  assert.match(describeResources(sample, false).label, /过期/);
  assert.match(describeResources({ ...sample, alive: false }).label, /已退出/);
  for (const value of [NaN, Infinity, -1, '12', null]) {
    assert.equal(describeResources({ ...sample, cpu: { available: true, percent: value } }).cpu, null);
  }
  console.log('Resource presentation checks passed: partial availability, warming up, invalid values, memory residency, audio output, stale/exit.');
})().catch(error => { console.error(error); process.exitCode = 1; });
