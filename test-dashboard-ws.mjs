import assert from 'node:assert/strict';
import test from 'node:test';
import { createMihomoStatsTracker, parseRejectLogPayload } from './proxy-deps/dashboard.mjs';

test('parseRejectLogPayload parses REJECT / REJECT-DROP, UDP, IPv6, and ignores normal traffic', () => {
  assert.deepEqual(
    parseRejectLogPayload('[TCP] 127.0.0.1:9380 --> play.googleapis.com:443 match Domain(play.googleapis.com) using REJECT'),
    {
      host: 'play.googleapis.com',
      rule: 'Domain(play.googleapis.com)',
      action: 'REJECT',
    },
  );

  assert.deepEqual(
    parseRejectLogPayload('[UDP] 127.0.0.1:53120 --> firebaselogging-pa.googleapis.com:443 match DomainSuffix(googleapis.com) using REJECT-DROP'),
    {
      host: 'firebaselogging-pa.googleapis.com',
      rule: 'DomainSuffix(googleapis.com)',
      action: 'REJECT-DROP',
    },
  );

  assert.deepEqual(
    parseRejectLogPayload('[TCP] [::1]:54321 --> [2001:db8::1]:443 match RuleSet(telemetry) using REJECT'),
    {
      host: '2001:db8::1',
      rule: 'RuleSet(telemetry)',
      action: 'REJECT',
    },
  );

  assert.deepEqual(
    parseRejectLogPayload('[UDP] [::1]:40000 --> Play.GoogleAPIs.com:443 match Match using reject-drop'),
    {
      host: 'play.googleapis.com',
      rule: 'Match',
      action: 'REJECT-DROP',
    },
  );

  assert.equal(
    parseRejectLogPayload('[TCP] 127.0.0.1:9380 --> api.github.com:443 match Match using 高速隧道1x-日本-1'),
    null,
  );
  assert.equal(
    parseRejectLogPayload('[TCP] 127.0.0.1:9380 --> example.com:443 match Domain(example.com) using DIRECT'),
    null,
  );
  assert.equal(parseRejectLogPayload('random non-matching info line'), null);
  assert.equal(parseRejectLogPayload(null), null);
});

test('createMihomoStatsTracker accumulates deltas per conn id and preserves closed hosts', () => {
  let clock = 1_000;
  const tracker = createMihomoStatsTracker({ now: () => clock });

  tracker.ingestConnectionsFrame({
    uploadTotal: 100,
    downloadTotal: 500,
    connections: [
      {
        id: 'c1',
        upload: 100,
        download: 500,
        chains: ['高速隧道1x-日本-1'],
        metadata: { host: 'alpha.example.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
    ],
  });

  clock = 2_000;
  tracker.ingestConnectionsFrame({
    uploadTotal: 250,
    downloadTotal: 900,
    connections: [
      {
        id: 'c1',
        upload: 250,
        download: 900,
        chains: ['高速隧道1x-日本-1'],
        metadata: { host: 'alpha.example.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
    ],
  });

  let snap = tracker.getSnapshot();
  assert.equal(snap.activeCount, 1);
  assert.equal(snap.byHost.length, 1);
  assert.equal(snap.byHost[0].upload, 250);
  assert.equal(snap.byHost[0].download, 900);
  assert.equal(snap.byHost[0].count, 1);
  assert.equal(snap.byHost[0].activeCount, 1);

  // Connection closes (connections: null) — cumulative totals MUST survive.
  clock = 3_000;
  tracker.ingestConnectionsFrame({
    uploadTotal: 250,
    downloadTotal: 900,
    connections: null,
  });

  snap = tracker.getSnapshot();
  assert.equal(snap.activeCount, 0);
  assert.equal(snap.connections.length, 0);
  assert.equal(snap.byHost.length, 1);
  assert.equal(snap.byHost[0].host, 'alpha.example.com');
  assert.equal(snap.byHost[0].upload, 250);
  assert.equal(snap.byHost[0].download, 900);
  assert.equal(snap.byHost[0].count, 1);
  assert.equal(snap.byHost[0].activeCount, 0);

  // Second connection on the same domain adds on top of retained total.
  clock = 4_000;
  tracker.ingestConnectionsFrame({
    uploadTotal: 310,
    downloadTotal: 1020,
    connections: [
      {
        id: 'c2',
        upload: 60,
        download: 120,
        chains: ['高速隧道1x-日本-2'],
        metadata: { host: 'Alpha.Example.com', inboundName: 'jp-2', inboundPort: 17892 },
      },
    ],
  });

  snap = tracker.getSnapshot();
  assert.equal(snap.byHost.length, 1);
  assert.equal(snap.byHost[0].upload, 310);
  assert.equal(snap.byHost[0].download, 1020);
  assert.equal(snap.byHost[0].count, 2);
  assert.equal(snap.byHost[0].activeCount, 1);
  assert.deepEqual(snap.byHost[0].chains, ['高速隧道1x-日本-1', '高速隧道1x-日本-2']);
});

test('ingestLogMessage tracks REJECT counts accurately and avoids double counting with WS logs online', () => {
  let clock = 5_000;
  const tracker = createMihomoStatsTracker({ now: () => clock });
  tracker.setWsStatus({ connections: true, logs: true });

  const hit1 = tracker.ingestLogMessage({
    type: 'info',
    payload: '[TCP] 127.0.0.1:9380 --> play.googleapis.com:443 match Domain(play.googleapis.com) using REJECT',
  });
  assert.ok(hit1);

  clock = 6_000;
  tracker.ingestLogMessage({
    type: 'info',
    payload: '[UDP] 127.0.0.1:9381 --> play.googleapis.com:443 match Domain(play.googleapis.com) using REJECT-DROP',
  });

  // Ignored normal log
  assert.equal(
    tracker.ingestLogMessage({
      type: 'info',
      payload: '[TCP] 127.0.0.1:9382 --> example.com:443 match Match using 高速隧道1x-日本-1',
    }),
    null,
  );

  // Even when a REJECT connection appears in /connections while logs WS is online, do not double-count.
  clock = 6_500;
  tracker.ingestConnectionsFrame({
    uploadTotal: 0,
    downloadTotal: 0,
    connections: [
      {
        id: 'rej-1',
        upload: 0,
        download: 0,
        chains: ['REJECT'],
        metadata: { host: 'play.googleapis.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
    ],
  });

  let snap = tracker.getSnapshot();
  assert.equal(snap.telemetryBlockedCount, 2);
  assert.equal(snap.lastBlockedAt, 6_000);
  assert.equal(snap.blockedByHost.length, 1);
  assert.equal(snap.blockedByHost[0].host, 'play.googleapis.com');
  assert.equal(snap.blockedByHost[0].count, 2);
  assert.equal(snap.byHost[0].blocked, true);
  assert.equal(snap.byHost[0].blockedCount, 2);
  assert.equal(snap.byHost[0].telemetry, true);

  // Fallback mode when logs WS is offline counts unique REJECT conn ids once.
  tracker.setWsStatus({ logs: false });
  clock = 7_000;
  tracker.ingestConnectionsFrame({
    uploadTotal: 0,
    downloadTotal: 0,
    connections: [
      {
        id: 'rej-1',
        upload: 0,
        download: 0,
        chains: ['REJECT'],
        metadata: { host: 'play.googleapis.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
      {
        id: 'rej-2',
        upload: 0,
        download: 0,
        chains: ['REJECT-DROP'],
        metadata: { host: 'firebaselogging-pa.googleapis.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
    ],
  });

  snap = tracker.getSnapshot();
  assert.equal(snap.telemetryBlockedCount, 3);
  assert.equal(snap.blockedByHost.length, 2);
  const fb = snap.byHost.find((h) => h.host === 'firebaselogging-pa.googleapis.com');
  assert.equal(fb.blocked, true);
  assert.equal(fb.blockedCount, 1);

  // Mixed telemetry host (leaked once + blocked earlier) must report blocked=false while keeping blockedCount.
  tracker.ingestConnectionsFrame({
    uploadTotal: 120,
    downloadTotal: 20,
    connections: [
      {
        id: 'leak-1',
        upload: 120,
        download: 20,
        chains: ['高速隧道1x-日本-1'],
        metadata: { host: 'play.googleapis.com', inboundName: 'jp-4', inboundPort: 17894 },
      },
    ],
  });
  snap = tracker.getSnapshot();
  const play = snap.byHost.find((h) => h.host === 'play.googleapis.com');
  assert.equal(play.blocked, false);
  assert.equal(play.blockedCount, 2);
  assert.equal(play.telemetry, true);
});

test('resetStats clears totals and rebaselines active connections without re-adding old bytes', () => {
  let clock = 10_000;
  const tracker = createMihomoStatsTracker({ now: () => clock });
  tracker.setWsStatus({ logs: false });

  tracker.ingestConnectionsFrame({
    uploadTotal: 500,
    downloadTotal: 1000,
    connections: [
      {
        id: 'live-1',
        upload: 500,
        download: 1000,
        chains: ['高速隧道1x-日本-1'],
        metadata: { host: 'stream.example.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
      {
        id: 'rej-live',
        upload: 0,
        download: 0,
        chains: ['REJECT'],
        metadata: { host: 'play.googleapis.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
    ],
  });
  tracker.ingestLogMessage({
    type: 'info',
    payload: '[TCP] 127.0.0.1:9000 --> play.googleapis.com:443 match Domain(play.googleapis.com) using REJECT',
  });

  clock = 20_000;
  const resetRes = tracker.resetStats();
  assert.equal(resetRes.startedAt, 20_000);

  let snap = tracker.getSnapshot();
  assert.equal(snap.startedAt, 20_000);
  assert.equal(snap.byHost.length, 0);
  assert.equal(snap.telemetryBlockedCount, 0);
  assert.equal(snap.blockedByHost.length, 0);

  // Next frame with unchanged counters must add 0 bytes (NOT 500 / 1000) and must not re-count rej-live.
  clock = 21_000;
  tracker.ingestConnectionsFrame({
    uploadTotal: 500,
    downloadTotal: 1000,
    connections: [
      {
        id: 'live-1',
        upload: 500,
        download: 1000,
        chains: ['高速隧道1x-日本-1'],
        metadata: { host: 'stream.example.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
      {
        id: 'rej-live',
        upload: 0,
        download: 0,
        chains: ['REJECT'],
        metadata: { host: 'play.googleapis.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
    ],
  });

  snap = tracker.getSnapshot();
  assert.equal(snap.telemetryBlockedCount, 0);
  const stream = snap.byHost.find((h) => h.host === 'stream.example.com');
  assert.equal(stream.upload, 0);
  assert.equal(stream.download, 0);
  assert.equal(stream.count, 1);
  assert.equal(stream.activeCount, 1);
  const playAfter = snap.byHost.find((h) => h.host === 'play.googleapis.com');
  assert.equal(playAfter.blocked, true);

  // Subsequent growth adds strictly the new delta after reset.
  clock = 22_000;
  tracker.ingestConnectionsFrame({
    uploadTotal: 535,
    downloadTotal: 1045,
    connections: [
      {
        id: 'live-1',
        upload: 535,
        download: 1045,
        chains: ['高速隧道1x-日本-1'],
        metadata: { host: 'stream.example.com', inboundName: 'jp-1', inboundPort: 17891 },
      },
    ],
  });

  snap = tracker.getSnapshot();
  const stream2 = snap.byHost.find((h) => h.host === 'stream.example.com');
  assert.equal(stream2.upload, 35);
  assert.equal(stream2.download, 45);
});

test('eviction keeps seenConns and domainTotals bounded with preference for inactive/smallest', () => {
  let clock = 1_000;
  const tracker = createMihomoStatsTracker({
    now: () => clock,
    maxTrackedConns: 3,
    maxTrackedHosts: 3,
  });

  // Frame 1: 3 active connections / hosts
  tracker.ingestConnectionsFrame({
    connections: [
      { id: 'c1', upload: 1000, download: 0, chains: ['JP'], metadata: { host: 'big.example' } },
      { id: 'c2', upload: 500, download: 0, chains: ['JP'], metadata: { host: 'mid.example' } },
      { id: 'c3', upload: 10, download: 0, chains: ['JP'], metadata: { host: 'tiny.example' } },
    ],
  });

  // Frame 2: only big.example stays active; new.example (small, active) arrives -> tiny.example evicted first.
  clock = 2_000;
  tracker.ingestConnectionsFrame({
    connections: [
      { id: 'c1', upload: 1100, download: 0, chains: ['JP'], metadata: { host: 'big.example' } },
      { id: 'c4', upload: 5, download: 0, chains: ['JP'], metadata: { host: 'new.example' } },
    ],
  });

  let sizes = tracker._debugSizes();
  assert.ok(sizes.seenConns <= 3);
  assert.ok(sizes.domainTotals <= 3);
  let hosts = tracker.getSnapshot().byHost.map((h) => h.host);
  assert.equal(hosts.includes('tiny.example'), false);
  assert.equal(hosts.includes('big.example'), true);
  assert.equal(hosts.includes('mid.example'), true);
  assert.equal(hosts.includes('new.example'), true);

  // Frame 3: c5 arrives, pushes seenConns over 3 -> oldest inactive conn (c2 or c3) evicted while c1/c4/c5 remain.
  clock = 3_000;
  tracker.ingestConnectionsFrame({
    connections: [
      { id: 'c1', upload: 1200, download: 0, chains: ['JP'], metadata: { host: 'big.example' } },
      { id: 'c4', upload: 10, download: 0, chains: ['JP'], metadata: { host: 'new.example' } },
      { id: 'c5', upload: 20, download: 0, chains: ['JP'], metadata: { host: 'extra.example' } },
    ],
  });
  sizes = tracker._debugSizes();
  assert.ok(sizes.seenConns <= 3);
  assert.ok(sizes.domainTotals <= 3);
  // c1 was never evicted, so big.example strictly holds 1200 (not 1000+1100+1200).
  const big = tracker.getSnapshot().byHost.find((h) => h.host === 'big.example');
  assert.equal(big.upload, 1200);
});
