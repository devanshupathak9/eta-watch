// Alarm sound, synthesised with the Web Audio API. There are no audio files to
// load, so nothing is fetched.
//
// Browsers only allow sound after a user gesture, so unlockAudio() must run
// inside the Start click handler. The whole alarm is scheduled up front on the
// audio clock rather than with setInterval, because background tabs throttle
// timers but not audio that is already scheduled.

let ctx = null;
let current = null; // { master, nodes }

export function unlockAudio() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return false;
  if (!ctx) ctx = new AC();
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  // A silent one-sample buffer, which some mobile browsers need before they unmute.
  const buffer = ctx.createBuffer(1, 1, 22_050);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  src.start(0);
  return true;
}

function beep(master, at, freq, length) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'square';
  osc.frequency.setValueAtTime(freq, at);
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(0.22, at + 0.015);
  gain.gain.setValueAtTime(0.22, at + length - 0.03);
  gain.gain.linearRampToValueAtTime(0, at + length);
  osc.connect(gain).connect(master);
  osc.start(at);
  osc.stop(at + length + 0.02);
  return osc;
}

/** Rings until stopAlarm() is called, or for durationSec seconds. */
export function startAlarm(durationSec = 90) {
  if (!ctx) unlockAudio();
  if (!ctx) return;
  stopAlarm();
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});

  const master = ctx.createGain();
  master.gain.value = 1;
  master.connect(ctx.destination);
  const nodes = [];
  const t0 = ctx.currentTime + 0.05;
  // Pattern per second: three rising beeps, then a short pause.
  for (let s = 0; s < durationSec; s += 1.2) {
    nodes.push(beep(master, t0 + s, 880, 0.16));
    nodes.push(beep(master, t0 + s + 0.22, 988, 0.16));
    nodes.push(beep(master, t0 + s + 0.44, 1175, 0.22));
  }
  current = { master, nodes };

  if (navigator.vibrate) navigator.vibrate([600, 200, 600, 200, 600, 200, 600]);
}

export function stopAlarm() {
  if (!current) return;
  const { master, nodes } = current;
  current = null;
  try {
    master.gain.setValueAtTime(0, ctx.currentTime);
    for (const n of nodes) {
      try { n.stop(); } catch { /* already stopped */ }
    }
    master.disconnect();
  } catch { /* context closed */ }
  if (navigator.vibrate) navigator.vibrate(0);
}

export function isRinging() {
  return current !== null;
}

/** One soft two-note chime for heads-ups. Much quieter and shorter than the alarm. */
export function playChime() {
  if (!ctx) return; // never unlocked by a gesture, so it couldn't be heard anyway
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const t0 = ctx.currentTime + 0.05;
  for (const [offset, freq] of [[0, 660], [0.18, 880]]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t0 + offset);
    gain.gain.setValueAtTime(0, t0 + offset);
    gain.gain.linearRampToValueAtTime(0.18, t0 + offset + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + offset + 0.6);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0 + offset);
    osc.stop(t0 + offset + 0.65);
  }
  if (navigator.vibrate) navigator.vibrate(200);
}

/** A short sample so the user can check their volume before starting. */
export function testAlarm() {
  unlockAudio();
  startAlarm(2.4);
}
