import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp } from '../server/app.ts';
import { normalizeBaseUrl, parsePasted } from '../server/groups.ts';
import { RemoteError, explainSsh, sshArgs } from '../server/remote.ts';
import { createStore } from '../server/store.ts';

const PASSWORD = 'correct-horse-battery';
const KEY = 'sk-test-0123456789abcdef';
const store = createStore(':memory:', 'ab'.repeat(32));
const calls: { action: string; payload: any }[] = [];
let respond: (action: string) => unknown = () => ({});
const status = { running: true, hash: 'a'.repeat(64), default: { primary: 'ac-g1/m1', fallbacks: [] }, agents: [{ id: 'x', primary: 'other/m', fallbacks: ['ac-g1/m2'] }] };
const app = createApp({
  store, password: PASSWORD, secret: 'secret', secureCookie: false,
  remote: async (_a, action, payload) => { calls.push({ action, payload }); return respond(action); },
});
const server = app.listen(0, '127.0.0.1');
let cookie = '';
const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api' + url, {
    method, headers: { cookie, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }), ...headers },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  return { status: r.status, body: await r.json() as any, cookie: r.headers.get('set-cookie') };
};
const agent = { name: 'pi', kind: 'openclaw', host: 'winnie.local', user: 'winnie' };
const group = { name: 'g', protocol: 'openai-completions', baseUrl: 'https://relay.test', apiKey: KEY, models: ['m1'] };

before(async () => {
  if (!server.listening) await once(server, 'listening');
  assert.equal((await call('GET', '/groups')).status, 401);
  assert.equal((await call('POST', '/login', { password: 'nope' })).status, 401);
  cookie = (await call('POST', '/login', { password: PASSWORD })).cookie!.split(';')[0]!;
  assert.equal((await call('POST', '/agents', agent)).body.id, 1);
  assert.equal((await call('POST', '/groups', group)).body.id, 1);
});
after(() => { server.close(); store.close(); });

test('sessions cannot be forged or extended', async () => {
  const good = cookie;
  const mac = good.split('.')[1];
  cookie = 'agent_config_session=' + (Date.now() + 9e9) + '.' + mac;
  assert.equal((await call('GET', '/groups')).status, 401);
  cookie = good;
  assert.equal((await call('GET', '/groups')).status, 200);
});

test('non-JSON writes are refused', async () => {
  assert.equal((await call('POST', '/agents', agent, { 'content-type': 'text/plain' })).status, 415);
});

test('API keys never leave through the API but do reach the remote', async () => {
  const listed = await call('GET', '/groups');
  assert.ok(!JSON.stringify(listed.body).includes(KEY));
  assert.equal(listed.body[0].keyHint, '••••cdef');
  respond = () => ({ models: [] });
  await call('POST', '/agents/1/models', { groupId: 1 });
  assert.equal(calls.at(-1)!.payload.group.apiKey, KEY);
});

test('editing a group keeps the key unless the service host changes', async () => {
  assert.equal((await call('PUT', '/groups/1', { ...group, apiKey: undefined, note: 'n' })).status, 200);
  assert.equal(store.groupSecret(1)!.apiKey, KEY);
  assert.equal((await call('PUT', '/groups/1', { ...group, apiKey: undefined, baseUrl: 'https://evil.test' })).status, 400);
});

test('ssh option and shell injection are rejected', async () => {
  for (const bad of [{ host: '-oProxyCommand=x' }, { host: 'a;id' }, { user: '-x' }, { container: 'a b' }, { container: '$(id)' }, { keyPath: 'rel' }]) {
    assert.equal((await call('POST', '/agents', { ...agent, name: 'bad', ...bad })).status, 400, JSON.stringify(bad));
  }
});

test('a group in use cannot be deleted', async () => {
  respond = () => status;
  await call('POST', '/agents/1/connect');
  assert.equal((await call('DELETE', '/groups/1')).status, 409);
  respond = () => ({ ...status, default: { primary: 'z/m', fallbacks: [] }, agents: [] });
  await call('POST', '/agents/1/connect');
  const extra = (await call('POST', '/groups', { ...group, name: 'temp' })).body.id;
  assert.equal((await call('DELETE', '/groups/' + extra)).status, 200);
});

test('apply records history and rollback uses the stored undo once', async () => {
  const undo = [{ target: '@default', before: 'z/m', after: 'ac-g1/m1' }];
  respond = (a) => a === 'apply' ? { ok: true, rolledBack: false, backup: '/b', undo } : a === 'rollback' ? { ok: true, skipped: [] } : status;
  const plan = { groupId: 1, model: 'm1', targets: ['@default'], hash: 'a'.repeat(64) };
  assert.equal((await call('POST', '/agents/1/apply', plan)).body.ok, true);
  const h = (await call('GET', '/agents/1/history')).body[0];
  assert.equal(h.canRollback, true);
  assert.equal((await call('POST', '/agents/1/rollback', { historyId: h.id })).status, 200);
  assert.deepEqual(calls.findLast((c) => c.action === 'rollback')!.payload.undo, undo);
  assert.equal((await call('POST', '/agents/1/rollback', { historyId: h.id })).status, 404);
});

test('fallbacks may come from other groups and carry their own key', async () => {
  const other = (await call('POST', '/groups', { ...group, name: 'other', apiKey: 'sk-other-0123456789', baseUrl: 'https://other.test' })).body.id;
  respond = () => ({ hash: 'a'.repeat(64), changes: [] });
  const plan = { groupId: 1, model: 'm1', targets: ['@default'] };
  assert.equal((await call('POST', '/agents/1/preview', { ...plan, fallbacks: [{ groupId: other, model: 'z' }] })).status, 200);
  const sent = calls.at(-1)!.payload;
  assert.deepEqual([sent.group.apiKey, sent.fallbacks[0].group.apiKey, sent.fallbacks[0].group.providerId], [KEY, 'sk-other-0123456789', 'ac-g' + other]);
  await call('POST', '/agents/1/preview', plan);
  assert.equal(calls.at(-1)!.payload.fallbacks, null);
  assert.equal((await call('POST', '/agents/1/preview', { ...plan, fallbacks: [{ groupId: 999, model: 'z' }] })).status, 404);
});

test('proxy node links are passed on but never stored', async () => {
  respond = () => ({ installed: true });
  const link = 'vless://secret-uuid@h.test:443?security=reality';
  assert.equal((await call('POST', '/agents/1/proxy/change', { op: 'add', name: '节点2', link })).status, 200);
  assert.deepEqual(calls.at(-1), { action: 'proxy_change', payload: { op: 'add', name: '节点2', link } });
  assert.ok(!JSON.stringify([store.agents(), store.groups(), store.history(1)]).includes('secret-uuid'));
  for (const bad of [{ op: 'add', name: '../x', link }, { op: 'add', name: 'a', link: '' }, { op: 'wipe', name: 'a' }]) {
    assert.equal((await call('POST', '/agents/1/proxy/change', bad)).status, 400, JSON.stringify(bad));
  }
});

test('remote failures are reported with their stage and recorded', async () => {
  respond = () => { throw new RemoteError('nope', 'ssh'); };
  const r = await call('POST', '/agents/1/apply', { groupId: 1, model: 'm1', targets: ['@default'], hash: 'a'.repeat(64) });
  assert.deepEqual([r.status, r.body.stage], [502, 'ssh']);
  assert.equal((await call('GET', '/agents/1/history')).body[0].status, 'failed');
});

test('both pasted formats are recognised', () => {
  const claude = parsePasted('oc-guomo\n{ "$schema": "https://x.test/s.json", "env": { "ANTHROPIC_BASE_URL": "https://relay.test", "ANTHROPIC_AUTH_TOKEN": "sk-a" } }')!;
  assert.deepEqual([claude.name, claude.protocol, claude.baseUrl, claude.apiKey], ['oc-guomo', 'anthropic-messages', 'https://relay.test', 'sk-a']);
  const gemini = parsePasted('oc-gemini\nexport GOOGLE_GEMINI_BASE_URL="https://relay.test"\nexport GEMINI_API_KEY="sk-b"\nexport GEMINI_MODEL="gemini-x"  # note')!;
  assert.deepEqual([gemini.name, gemini.baseUrl, gemini.apiKey, gemini.models], ['oc-gemini', 'https://relay.test/v1beta', 'sk-b', ['gemini-x']]);
  assert.equal(parsePasted('hello'), undefined);
});

test('base URLs follow OpenClaw conventions', () => {
  assert.equal(normalizeBaseUrl('openai-completions', 'https://a.test/'), 'https://a.test/v1');
  assert.equal(normalizeBaseUrl('openai-completions', 'https://a.test/api/paas/v4/'), 'https://a.test/api/paas/v4');
  assert.equal(normalizeBaseUrl('anthropic-messages', 'https://a.test/v1'), 'https://a.test');
  assert.throws(() => normalizeBaseUrl('openai-completions', 'file:///etc/passwd'));
});

test('ssh arguments and error hints', () => {
  const args = sshArgs({ ...agent, id: 1, kind: 'hermes', port: 22, keyPath: '/k', container: 'h', inUse: [] }, '/kh');
  assert.equal(args.at(-2), 'winnie@winnie.local');
  assert.equal(args.at(-3), '--');
  assert.match(args.at(-1)!, /^docker exec -i h /);
  assert.match(explainSsh('ssh: Could not resolve hostname winnie.local'), /Tailscale/);
});
