/** Web Audio 효과음: 감열 헤드 틱, 종이 찢기. 외부 파일 없이 노이즈로 합성한다. */
let ctx = null;
let noise = null;

/** 사용자 조작(클릭/키) 핸들러 안에서 불러 오디오를 깨운다. iOS는 조작 밖의 resume을 무시한다. */
export async function unlockSound() {
  if (!("AudioContext" in window)) return false;
  if (!ctx) {
    ctx = new AudioContext();
    noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
  }
  if (ctx.state !== "running") await ctx.resume().catch(() => {});
  return ctx.state === "running";
}

function burst(duration, frequency, volume, q) {
  const now = ctx.currentTime;
  const source = ctx.createBufferSource();
  source.buffer = noise;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.setValueAtTime(frequency, now);
  filter.Q.value = q;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(volume, now);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  source.connect(filter).connect(gain).connect(ctx.destination);
  source.start(now, Math.random() * 0.5, duration);
  return filter;
}

export function playTick() {
  // 아직 깨어나지 않았으면 소리를 쌓아 두지 않고 이번 틱은 건너뛴다.
  if (ctx?.state === "running") burst(0.028, 2600, 0.12, 2);
}

export async function playTear() {
  const requestedAt = performance.now();
  if (!(await unlockSound()) || performance.now() - requestedAt > 300) return;
  const filter = burst(0.42, 1800, 0.5, 0.7);
  filter.frequency.linearRampToValueAtTime(5200, ctx.currentTime + 0.4);
}
