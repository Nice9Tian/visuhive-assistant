// Presentation only. Values come exclusively from the host's PID sampler.
const numeric = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const metric = (sample, key, field) => sample?.[key]?.available === true && numeric(sample[key][field]) ? sample[key][field] : null;
const percent = value => value === null ? '不可用' : `${value.toFixed(1)}%`;

export function describeResources(sample, fresh = true) {
  if (!fresh || !sample || sample.alive !== true) {
    return { busy: false, playing: false, cpu: null, gpu: null, memory: null,
      intensity: 0, memoryLevel: 0, uncertain: true,
      label: sample?.alive === false ? '进程已退出' : fresh ? '资源状态不可用' : '资源状态已过期' };
  }
  const cpu = metric(sample, 'cpu', 'percent');
  const gpu = metric(sample, 'gpu', 'percent');
  const memory = metric(sample, 'memory', 'workingSetBytes');
  const audio = sample.audio;
  // A live session alone is not sound output; meter failure stays unknown.
  const audioKnown = audio?.available === true && typeof audio.playing === 'boolean';
  const playing = audioKnown && audio.playing;
  const audioLabel = !audioKnown ? '声音状态不可用' : playing ? '正在输出声音' : audio.hasSession ? '暂无声音输出' : '无音频会话';
  const load = Math.max(cpu ?? 0, gpu ?? 0);
  const memoryLabel = memory === null ? '不可用' : memory >= 1024 ** 3 ? `${(memory / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(memory / 1024 ** 2)} MiB`;
  return { cpu, gpu, memory, playing, busy: load >= 1,
    intensity: Math.min(1, load / 100),
    // Memory residency gets a static tint, never a fabricated busy animation.
    memoryLevel: memory === null ? 0 : Math.min(1, Math.log2(1 + memory / 1024 ** 2) / 12),
    uncertain: cpu === null || gpu === null || memory === null || !audioKnown,
    label: `CPU ${percent(cpu)} · GPU ${percent(gpu)} · 内存 ${memoryLabel} · ${audioLabel}` };
}

// WebView 分页：所有网页共用 WebView2 进程，没有按页的 CPU/GPU/内存；只有 WebView2 按网页给的声音状态。
export function describeWebAudio() {
  return { busy: false, playing: true, cpu: null, gpu: null, memory: null,
    intensity: 0, memoryLevel: 0, uncertain: false, label: '网页正在播放声音' };
}
