// Run from the repo root with:  node --test web/tests/*.test.mjs
// No dependencies; uses Node's built-in test runner with a fake clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tracker } from '../js/tracker.js';
import { toMinutes, projectThresholdCrossing, trend, closeMargin, isClose } from '../js/evaluator.js';

const MIN = 60_000;

function harness({ routes = [], positionFails = false, now = 1_000_000 } = {}) {
  const clock = { now };
  const timers = [];
  const events = [];
  const store = { saved: null, cleared: 0, save(s) { this.saved = JSON.parse(JSON.stringify(s)); }, clear() { this.saved = null; this.cleared += 1; } };
  const queue = [...routes];
  const tracker = new Tracker({
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const t = { fn, at: clock.now + ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => { if (t) t.live = false; },
    getApiKey: () => 'AIzaTEST',
    getPosition: async () => {
      if (positionFails) throw new Error('no fix');
      return { latitude: 1, longitude: 2 };
    },
    computeRoute: async () => {
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next instanceof Error) throw next;
      return { durationSeconds: next * 60, staticDurationSeconds: null, distanceMeters: 1000 };
    },
    store,
    onEvent: (type, payload) => events.push({ type, ...payload }),
  });
  /** Advance the fake clock, firing due timers in order. */
  async function advance(ms) {
    const end = clock.now + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock.now = due.at;
      due.live = false;
      due.fn();
      await flush();
    }
    clock.now = end;
  }
  return { tracker, clock, events, store, advance };
}

const flush = () => new Promise((r) => setImmediate(r));
const startArgs = (over = {}) => ({
  destination: { placeId: 'p1', label: 'Work' },
  origin: { type: 'current' },
  thresholdMinutes: 20,
  durationMinutes: 15,
  ...over,
});
const stopped = (events) => events.find((e) => e.type === 'stopped');

test('rounds durations like the Android app', () => {
  assert.equal(toMinutes(29), 0);
  assert.equal(toMinutes(30), 1);
  assert.equal(toMinutes(2930), 49);
  assert.equal(toMinutes(2910), 49);
  assert.equal(toMinutes(2909), 48);
});

test('alerts and stops once ETA is at or under the threshold', async () => {
  const h = harness({ routes: [25, 22, 20] });
  h.tracker.start(startArgs());
  await flush();
  await h.advance(3 * MIN);
  await h.advance(3 * MIN);
  assert.equal(h.events.filter((e) => e.type === 'alert').length, 1);
  assert.equal(stopped(h.events).reason, 'alert');
  assert.equal(h.store.saved, null, 'session cleared');
  assert.equal(h.tracker.active, false);
});

test('a failing location fix still stops at expiry (no tracking forever)', async () => {
  const h = harness({ routes: [30], positionFails: true });
  h.tracker.start(startArgs({ durationMinutes: 10 }));
  await flush();
  assert.ok(h.events.some((e) => e.type === 'status'));
  await h.advance(60 * MIN);
  assert.equal(stopped(h.events)?.reason, 'expired');
});

test('a failing API call still stops at expiry', async () => {
  const h = harness({ routes: [new Error('boom')] });
  h.tracker.start(startArgs({ durationMinutes: 10 }));
  await h.advance(60 * MIN);
  assert.equal(stopped(h.events)?.reason, 'expired');
});

test('expiry timer fires mid-interval, not at the next poll', async () => {
  const h = harness({ routes: [30] });
  h.tracker.start(startArgs({ durationMinutes: 4 })); // polls at 0 and 3 min; expiry at 4 min
  await flush();
  await h.advance(4 * MIN + 10);
  const s = stopped(h.events);
  assert.equal(s?.reason, 'expired');
  assert.ok(h.clock.now - s.session.startedAt < 5 * MIN);
});

test('an invalid key (auth error) stops tracking immediately', async () => {
  const err = Object.assign(new Error('API key not valid'), { kind: 'auth' });
  const h = harness({ routes: [err] });
  h.tracker.start(startArgs());
  await flush();
  assert.equal(stopped(h.events)?.reason, 'auth');
});

test('resume keeps the original start time (a reload must not renew the window)', async () => {
  const h = harness({ routes: [30] });
  h.tracker.start(startArgs({ durationMinutes: 15 }));
  await flush();
  const saved = h.store.saved;
  const originalStart = saved.startedAt;

  const h2 = harness({ routes: [30], now: originalStart + 10 * MIN });
  h2.tracker.resume(saved);
  await flush();
  assert.equal(h2.store.saved.startedAt, originalStart);
  await h2.advance(6 * MIN);
  assert.equal(stopped(h2.events)?.reason, 'expired');
});

test('resuming an already-expired session stops without polling', async () => {
  const h = harness({ routes: [30] });
  h.tracker.start(startArgs({ durationMinutes: 15 }));
  await flush();
  const saved = h.store.saved;
  const h2 = harness({ routes: [30], now: saved.startedAt + 16 * MIN });
  assert.equal(h2.tracker.resume(saved), false);
  assert.equal(stopped(h2.events)?.reason, 'expired');
  assert.ok(!h2.events.some((e) => e.type === 'poll'));
});

test('resume within the poll interval waits instead of re-polling at once', async () => {
  const h = harness({ routes: [30] });
  h.tracker.start(startArgs({ durationMinutes: 60 }));
  await flush();
  const saved = h.store.saved;
  const h2 = harness({ routes: [30], now: saved.lastPollAt + 1 * MIN });
  h2.tracker.resume(saved);
  await flush();
  assert.ok(!h2.events.some((e) => e.type === 'poll'));
  await h2.advance(2 * MIN + 1);
  assert.ok(h2.events.some((e) => e.type === 'poll'));
});

test('trend baseline is in-memory: first poll after resume has no previous ETA', async () => {
  const h = harness({ routes: [30, 28] });
  h.tracker.start(startArgs({ durationMinutes: 60 }));
  await flush();
  await h.advance(3 * MIN);
  const polls = h.events.filter((e) => e.type === 'poll');
  assert.equal(polls[0].prevEta, -1);
  assert.equal(polls[1].prevEta, 30);

  const saved = h.store.saved;
  const h2 = harness({ routes: [27], now: saved.lastPollAt + 4 * MIN });
  h2.tracker.resume(saved);
  await flush();
  const p = h2.events.find((e) => e.type === 'poll');
  assert.equal(p.prevEta, -1);
  assert.equal(trend(p.prevEta, p.etaMinutes), null);
});

test('a result arriving after the user stopped is ignored', async () => {
  let release;
  const h = harness();
  h.tracker.deps.computeRoute = () => new Promise((r) => { release = r; });
  h.tracker.start(startArgs());
  await flush();
  h.tracker.stop('user');
  release({ durationSeconds: 5 * 60 });
  await flush();
  assert.ok(!h.events.some((e) => e.type === 'alert'));
  assert.equal(h.store.saved, null);
});

test('projection only when the ETA is falling', () => {
  const t = (m) => m * MIN;
  assert.equal(projectThresholdCrossing([{ at: t(0), eta: 30 }, { at: t(3), eta: 30 }, { at: t(6), eta: 31 }], 20), null);
  const p = projectThresholdCrossing([{ at: t(0), eta: 30 }, { at: t(3), eta: 28 }, { at: t(6), eta: 26 }], 20);
  assert.equal(Math.round(p / MIN), 15);
});

const nears = (events) => events.filter((e) => e.type === 'near');

test('close margin is 10% of the target, kept within 2 to 5 minutes', () => {
  assert.deepEqual([5, 15, 30, 60, 200].map(closeMargin), [2, 2, 3, 5, 5]);
  assert.equal(isClose(33, 30), true);
  assert.equal(isClose(34, 30), false);
  assert.equal(isClose(30, 30), false, 'at the target is an alarm, not a heads-up');
});

test('near miss: one heads-up only, and the best ETA survives to expiry', async () => {
  const h = harness({ routes: [30, 22, 21, 26, 22] });
  h.tracker.start(startArgs({ durationMinutes: 15 }));
  await flush();
  await h.advance(20 * MIN);
  assert.equal(nears(h.events).length, 1);
  assert.equal(nears(h.events)[0].etaMinutes, 22);
  const s = stopped(h.events);
  assert.equal(s.reason, 'expired');
  assert.equal(s.session.bestEta, 21);
  assert.equal(s.session.bestEtaAt - s.session.startedAt, 6 * MIN);
});

test('dropping straight to the target alarms without a heads-up', async () => {
  const h = harness({ routes: [30, 19] });
  h.tracker.start(startArgs());
  await flush();
  await h.advance(3 * MIN);
  assert.equal(nears(h.events).length, 0);
  assert.equal(stopped(h.events).reason, 'alert');
});

test('a reload does not repeat the heads-up or lose the best ETA', async () => {
  const h = harness({ routes: [21] });
  h.tracker.start(startArgs({ durationMinutes: 60 }));
  await flush();
  const saved = h.store.saved;
  assert.equal(saved.nearNotified, true);

  const h2 = harness({ routes: [22], now: saved.lastPollAt + 4 * MIN });
  h2.tracker.resume(saved);
  await flush();
  assert.equal(nears(h2.events).length, 0);
  assert.equal(h2.store.saved.bestEta, 21);
});
