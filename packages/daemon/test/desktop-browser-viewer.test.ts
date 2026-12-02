import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopBrowserViewer } from '../src/desktop-browser-viewer.ts';

const token = 'a'.repeat(40), other = 'b'.repeat(40);
function fixture() {
  let now = 0;
  const viewer = new DesktopBrowserViewer(() => now);
  viewer.track('7', '11', 1);
  const args = { token, user_id: 3, agent_id: '7', run_id: '11', generation: 1 };
  viewer.control('authorize', args);
  return { viewer, args, advance: (ms: number) => { now += ms; } };
}

test('watching captures directly and requires explicit control for input', async () => {
  const { viewer, args } = fixture();
  const calls: string[] = [];
  const run = async (_agent: string, action: string) => { calls.push(action); return { image: 'local-only' }; };
  assert.deepEqual(await viewer.request(3, { token, action: 'frame' }, run), { image: 'local-only' });
  await assert.rejects(viewer.request(3, { token, action: 'text', arguments: { text: 'secret' } }, run), /Take control/);
  viewer.control('take_control', args);
  await viewer.request(3, { token, action: 'text', arguments: { text: 'secret' } }, run);
  assert.deepEqual(calls, ['frame', 'text']);
});

test('backend and IPC grants remain bound to owner, run and generation', async () => {
  const { viewer, args } = fixture();
  await assert.rejects(viewer.request(4, { token, action: 'frame' }, async () => ({})), /expired/);
  assert.throws(() => viewer.control('authorize', { ...args, user_id: 4 }), /ownership/);
  viewer.track('7', '11', 2);
  await assert.rejects(viewer.request(3, { token, action: 'frame' }, async () => ({})), /expired/);
  assert.throws(() => viewer.control('authorize', args), /no longer/);
});

test('takeover drains an agent action, blocks planned actions, then requires observation', async () => {
  const { viewer, args } = fixture();
  let finish!: () => void;
  const pending = viewer.agent('7', '11', 1, () => new Promise<void>(resolve => { finish = resolve; }), 'browser.act');
  await Promise.resolve();
  assert.equal(viewer.control('take_control', args).controller, 'taking_control');
  finish(); await pending;
  assert.equal(viewer.control('heartbeat', args).controller, 'user');
  await assert.rejects(viewer.agent('7', '11', 1, async () => ({}), 'browser.act'), /user has/);
  viewer.control('resume', args);
  await assert.rejects(viewer.agent('7', '11', 1, async () => ({}), 'browser.act'), /Observe/);
  let reset = false;
  await viewer.agent('7', '11', 1, async () => ({}), 'browser.observe', async () => { reset = true; });
  assert.equal(reset, true);
  await viewer.agent('7', '11', 1, async () => ({}), 'browser.act');
});

test('control leases expire without keeping an agent blocked after a crash', async () => {
  const { viewer, args, advance } = fixture();
  viewer.control('take_control', args);
  advance(46_000);
  await viewer.agent('7', '11', 1, async () => ({}));
  advance(45_000);
  await assert.rejects(viewer.request(3, { token, action: 'frame' }, async () => ({})), /expired/);
});

test('another viewer can watch but cannot steal or release control', async () => {
  const { viewer, args } = fixture();
  viewer.control('take_control', args);
  assert.equal(viewer.control('authorize', { ...args, token: other }).controller, 'other_user');
  assert.throws(() => viewer.control('take_control', { ...args, token: other }), /Another/);
  assert.equal(viewer.control('resume', { ...args, token: other }).controller, 'other_user');
  assert.equal(viewer.control('heartbeat', args).controller, 'user');
});

test('frames completed after expiry are discarded and never returned', async () => {
  const { viewer, advance } = fixture();
  await assert.rejects(viewer.request(3, { token, action: 'frame' }, async () => { advance(91_000); return { image: 'private' }; }), /expired/);
});

test('resume drops queued input and serializes any already-dispatched input before the agent', async () => {
  const { viewer, args } = fixture();
  viewer.control('take_control', args);
  let finish!: () => void;
  const calls: string[] = [];
  const input = viewer.request(3, { token, action: 'text' }, () => new Promise(resolve => { calls.push('input'); finish = () => resolve({}); }));
  await Promise.resolve();
  const queued = viewer.request(3, { token, action: 'key' }, async () => { calls.push('stale'); return {}; });
  viewer.control('resume', args);
  const agent = viewer.agent('7', '11', 1, async () => { calls.push('agent'); });
  finish(); await input;
  await assert.rejects(queued, /Take control/);
  await agent;
  assert.deepEqual(calls, ['input', 'agent']);
});

test('arbitrary tools and frame capture through backend controls are rejected', async () => {
  const { viewer, args } = fixture();
  assert.throws(() => viewer.control('frame', args), /Unsupported/);
  await assert.rejects(viewer.request(3, { token, action: 'evaluate' }, async () => ({})), /Unsupported/);
  viewer.control('take_control', args);
  await viewer.request(3, { token, action: 'detach' }, async () => ({}));
  await assert.rejects(viewer.request(3, { token, action: 'frame' }, async () => ({})), /expired/);
});


test('idle shutdown invalidates old grants and the next agent observation creates a fresh viewer', async () => {
  const {viewer,args,advance}=fixture();
  assert.equal(viewer.hasControl('7'),false);
  viewer.control('take_control',args);assert.equal(viewer.hasControl('7'),true);
  advance(46_000);assert.equal(viewer.hasControl('7'),false);
  viewer.close('7');
  assert.throws(()=>viewer.control('authorize',args),/no longer available/);
  await assert.rejects(viewer.request(3,{token,action:'frame'},async()=>({})),/expired/);
  await viewer.agent('7','11',1,async()=>({}));
  assert.equal(viewer.control('authorize',args).controller,'agent');
});

// ---- loopback grants (Connector live view in a web page) ----

const origin = 'https://app.example.test';
/** JSON drops undefined fields, as the broker's messages do. */
const json = (value: object) => JSON.parse(JSON.stringify(value));
function loopbackFixture() {
  let now = 0;
  const viewer = new DesktopBrowserViewer(() => now);
  viewer.track('7', '11', 1);
  const args = { token, user_id: 3, agent_id: '7', run_id: '11', generation: 1, transport: 'loopback', origin };
  viewer.control('authorize', args);
  return { viewer, args, advance: (ms: number) => { now += ms; } };
}

test('a loopback grant keeps its origin and is listed for the listener', () => {
  const { viewer } = loopbackFixture();
  assert.deepEqual(viewer.loopbackGrants(), [{ token, origin, agentId: '7', scope: '11\n1', userId: 3, expires: 90_000 }]);
});

test('a loopback authorize needs an exact web origin', () => {
  const { viewer, args } = loopbackFixture();
  for (const bad of [undefined, '', 'null', 'https://app.example.test/', 'https://app.example.test/path', 'ftp://app.example.test', 'javascript:alert(1)']) {
    assert.throws(() => viewer.control('authorize', { ...args, token: other, origin: bad as string }), /origin/);
  }
  assert.throws(() => viewer.control('authorize', { ...args, transport: 'carrier-pigeon' }), /transport/);
});

test('the native bridge cannot use a loopback grant, and the socket cannot use a native one', async () => {
  const { viewer, args } = loopbackFixture();
  const run = async () => ({ image: 'x' });
  await assert.rejects(viewer.request(3, { token, action: 'frame' }, run), /expired/);
  assert.deepEqual(await viewer.loopbackRequest(token, { action: 'frame' }, run), { image: 'x' });
  viewer.control('authorize', json({ ...args, token: other, transport: 'native', origin: undefined }));
  await assert.rejects(viewer.loopbackRequest(other, { action: 'frame' }, run), /expired/);
  assert.deepEqual(await viewer.request(3, { token: other, action: 'frame' }, run), { image: 'x' });
  assert.deepEqual(viewer.loopbackGrants().map(grant => grant.token), [token]);
});

test('a grant cannot switch transport or origin', () => {
  const { viewer, args } = loopbackFixture();
  assert.throws(() => viewer.control('authorize', json({ ...args, transport: 'native', origin: undefined })), /ownership/);
  assert.throws(() => viewer.control('authorize', { ...args, origin: 'https://other.example.test' }), /ownership/);
  assert.throws(() => viewer.control('heartbeat', json({ ...args, transport: 'native', origin: undefined })), /scope/);
  assert.throws(() => viewer.control('take_control', { ...args, origin: 'https://other.example.test' }), /scope/);
  assert.equal(viewer.control('heartbeat', json({ ...args, transport: undefined, origin: undefined })).controller, 'agent');
});

test('loopback input needs the control lease, exactly as on desktop', async () => {
  const { viewer, args } = loopbackFixture();
  const calls: string[] = [];
  const run = async (_agent: string, action: string) => { calls.push(action); return {}; };
  await assert.rejects(viewer.loopbackRequest(token, { action: 'pointer', arguments: { kind: 'click', x: 1, y: 1 } }, run), /Take control/);
  viewer.control('take_control', args);
  await viewer.loopbackRequest(token, { action: 'pointer', arguments: { kind: 'click', x: 1, y: 1 } }, run);
  await assert.rejects(viewer.loopbackRequest(token, { action: 'evaluate' }, run), /Unsupported/);
  assert.deepEqual(calls, ['pointer']);
});

test('releasing a grant\'s control keeps the grant and lets the agent observe again', async () => {
  const { viewer, args } = loopbackFixture();
  viewer.control('take_control', args);
  assert.equal(viewer.hasControl('7'), true);
  viewer.releaseControl(other);
  assert.equal(viewer.hasControl('7'), true);
  viewer.releaseControl(token);
  assert.equal(viewer.hasControl('7'), false);
  assert.equal(viewer.loopbackGrants().length, 1);
  await assert.rejects(viewer.agent('7', '11', 1, async () => ({}), 'browser.act'), /Observe/);
  let reset = false;
  await viewer.agent('7', '11', 1, async () => ({}), 'browser.observe', async () => { reset = true; });
  assert.equal(reset, true);
});

test('loopback grants disappear on expiry, a new run generation and detach', async () => {
  const { viewer, args, advance } = loopbackFixture();
  advance(91_000);
  assert.deepEqual(viewer.loopbackGrants(), []);
  viewer.control('authorize', args);
  viewer.track('7', '11', 2);
  assert.deepEqual(viewer.loopbackGrants(), []);
  viewer.control('authorize', { ...args, generation: 2 });
  await viewer.loopbackRequest(token, { action: 'detach' }, async () => ({}));
  assert.deepEqual(viewer.loopbackGrants(), []);
});

// ---- review fixes: input bound to its lease; observation must succeed ----

test('queued input is bound to the lease it was sent under, not a later one with the same token', async () => {
  const { viewer, args } = fixture();
  viewer.control('take_control', args);
  let finish!: () => void;
  const calls: string[] = [];
  const first = viewer.request(3, { token, action: 'text' }, () => new Promise(resolve => { calls.push('first'); finish = () => resolve({}); }));
  await Promise.resolve();
  const queued = viewer.request(3, { token, action: 'key', arguments: { key: 'Enter' } }, async () => { calls.push('stale'); return {}; });
  viewer.control('resume', args);
  viewer.control('take_control', args);
  finish(); await first;
  await assert.rejects(queued, /Take control/);
  await viewer.request(3, { token, action: 'key', arguments: { key: 'Enter' } }, async () => { calls.push('new lease'); return {}; });
  assert.deepEqual(calls, ['first', 'new lease']);
});

test('taking control again while holding it keeps the lease and its queued input', async () => {
  const { viewer, args } = fixture();
  viewer.control('take_control', args);
  let finish!: () => void;
  const calls: string[] = [];
  const first = viewer.request(3, { token, action: 'text' }, () => new Promise(resolve => { calls.push('first'); finish = () => resolve({}); }));
  await Promise.resolve();
  const queued = viewer.request(3, { token, action: 'key' }, async () => { calls.push('queued'); return {}; });
  assert.equal(viewer.control('take_control', args).controller, 'user');
  finish(); await first; await queued;
  assert.deepEqual(calls, ['first', 'queued']);
});

test('a failed observation does not count: the agent must still observe', async () => {
  const { viewer, args } = fixture();
  viewer.control('take_control', args);
  viewer.control('resume', args);
  await assert.rejects(viewer.agent('7', '11', 1, async () => { throw new Error('page crashed'); }, 'browser.observe'), /crashed/);
  await assert.rejects(viewer.agent('7', '11', 1, async () => ({}), 'browser.act'), /Observe/);
  await viewer.agent('7', '11', 1, async () => ({}), 'browser.get_snapshot');
  await viewer.agent('7', '11', 1, async () => ({}), 'browser.act');
});

test('a takeover during an observation needs another observation', async () => {
  const { viewer, args } = fixture();
  viewer.control('take_control', args);
  viewer.control('resume', args);
  let started = false;
  let finish!: () => void;
  const observation = viewer.agent('7', '11', 1, () => new Promise<void>(resolve => { started = true; finish = resolve; }), 'browser.observe');
  for (let tick = 0; tick < 20 && !started; tick++) await Promise.resolve();
  assert.equal(started, true);
  assert.equal(viewer.control('take_control', args).controller, 'taking_control');
  viewer.control('resume', args);
  finish(); await observation;
  await assert.rejects(viewer.agent('7', '11', 1, async () => ({}), 'browser.act'), /Observe/);
  await viewer.agent('7', '11', 1, async () => ({}), 'browser.observe');
  await viewer.agent('7', '11', 1, async () => ({}), 'browser.act');
});

test('loopback grants name their run, which changes with a new run generation', () => {
  const { viewer, args } = loopbackFixture();
  assert.equal(viewer.loopbackGrants()[0].scope, '11\n1');
  viewer.track('7', '11', 2);
  viewer.control('authorize', { ...args, generation: 2 });
  assert.equal(viewer.loopbackGrants()[0].scope, '11\n2');
});
