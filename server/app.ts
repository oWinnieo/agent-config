import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { PROTOCOLS, normalizeBaseUrl, parsePasted, providerId, providersInUse } from './groups.ts';
import { RemoteError, type Remote } from './remote.ts';
import type { Store } from './store.ts';

const COOKIE = 'agent_config_session';
const SESSION_MS = 7 * 86_400_000;

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }

const name = z.string().trim().min(1, '请填写名称').max(80);
const model = z.string().trim().min(1).max(200).regex(/^[^\s?#]+$/, '模型名不能包含空格');
const agentSchema = z.object({
  name, kind: z.enum(['openclaw', 'hermes']),
  // These reach the ssh command line: no leading dash, no shell syntax.
  host: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9.:-]*$/, '主机名格式不正确'),
  port: z.coerce.number().int().min(1).max(65535).default(22),
  user: z.string().trim().regex(/^[A-Za-z_][A-Za-z0-9_.-]*$/, '用户名格式不正确'),
  keyPath: z.string().trim().regex(/^(\/[^\s%]*)?$/, '私钥路径必须是绝对路径').default(''),
  container: z.string().trim().regex(/^([A-Za-z0-9][A-Za-z0-9_.-]*)?$/, '容器名格式不正确').default(''),
});
const groupSchema = z.object({
  name, protocol: z.enum(PROTOCOLS), baseUrl: z.string().trim().min(1, '请填写 Base URL'),
  apiKey: z.string().trim().regex(/^[\x21-\x7e]*$/, 'API Key 含有非法字符').optional(),
  models: z.array(model).max(500).default([]), note: z.string().trim().max(500).default(''),
});
const planSchema = z.object({
  groupId: z.number().int(), model, // null keeps whatever fallbacks each target already has; an empty list removes them.
  fallbacks: z.array(z.object({ groupId: z.number().int(), model })).max(5, '备用模型最多 5 个').nullable().default(null),
  targets: z.array(z.string().min(1).max(200)).min(1, '请至少选择一个目标').max(200),
});

export function createApp(o: { store: Store; remote: Remote; password: string; secret: string; secureCookie: boolean }) {
  const { store, remote } = o;
  if (o.password.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');
  const sessionKey = crypto.createHmac('sha256', o.secret).update('session:' + o.password).digest();
  const sign = (v: string) => crypto.createHmac('sha256', sessionKey).update(v).digest('hex');
  const same = (a: string, b: string) => crypto.timingSafeEqual(
    crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
  const valid = (req: Request) => {
    const raw = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1) ?? '';
    const [expires = '', mac = ''] = raw.split('.');
    return Number(expires) > Date.now() && same(mac, sign(expires));
  };

  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    next();
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // A JSON body forces a CORS preflight, which together with SameSite=Strict blocks CSRF.
    if (req.method !== 'GET' && !req.is('application/json')) throw new HttpError(415, '请求必须是 JSON');
    next();
  }, express.json({ limit: '200kb' }));

  app.get('/api/health', (_req, res) => { res.json({ ok: true }); });
  // One user, so one global counter: it cannot be bypassed with forged proxy headers.
  let failures: number[] = [];
  app.post('/api/login', (req, res) => {
    failures = failures.filter((t) => t > Date.now() - 10 * 60_000);
    if (failures.length >= 10) throw new HttpError(429, '失败次数过多，请 10 分钟后再试');
    if (!same(String(req.body?.password ?? ''), o.password)) {
      failures.push(Date.now());
      throw new HttpError(401, '密码不正确');
    }
    failures = [];
    const expires = String(Date.now() + SESSION_MS);
    res.cookie(COOKIE, expires + '.' + sign(expires), { httpOnly: true, sameSite: 'strict', secure: o.secureCookie, maxAge: SESSION_MS });
    res.json({ ok: true });
  });
  app.use('/api', (req, _res, next) => { if (!valid(req)) throw new HttpError(401, '请先登录'); next(); });
  app.post('/api/logout', (_req, res) => { res.clearCookie(COOKIE); res.json({ ok: true }); });

  const id = (req: Request, key = 'id') => Number(req.params[key]);
  const agentOf = (req: Request) => store.agent(id(req)) ?? fail(404, 'agent 不存在');
  const secretOf = (groupId: number) => {
    const g = store.groupSecret(groupId) ?? fail(404, '配置组不存在');
    return { name: g.name, wire: { protocol: g.protocol, baseUrl: g.baseUrl, apiKey: g.apiKey, providerId: providerId(g.id) } };
  };
  const wirePlan = (p: z.infer<typeof planSchema>) => ({
    ...p, group: secretOf(p.groupId).wire,
    fallbacks: p.fallbacks && p.fallbacks.map((f) => ({ group: secretOf(f.groupId).wire, model: f.model })),
  });
  const refresh = async (agent: ReturnType<typeof agentOf>) => {
    const status = await remote(agent, 'status');
    store.setInUse(agent.id, providersInUse(status));
    return status;
  };

  app.get('/api/agents', (_req, res) => { res.json(store.agents()); });
  app.post('/api/agents', (req, res) => { res.json({ id: store.saveAgent(agentSchema.parse(req.body)) }); });
  app.put('/api/agents/:id', (req, res) => { res.json({ id: store.saveAgent(agentSchema.parse(req.body), agentOf(req).id) }); });
  app.delete('/api/agents/:id', (req, res) => { store.deleteAgent(agentOf(req).id); res.json({ ok: true }); });
  app.post('/api/agents/:id/connect', async (req, res) => { res.json(await refresh(agentOf(req))); });
  app.get('/api/agents/:id/history', (req, res) => { res.json(store.history(agentOf(req).id)); });

  app.get('/api/groups', (_req, res) => { res.json(store.groups()); });
  app.post('/api/groups/parse', (req, res) => {
    const parsed = parsePasted(z.object({ text: z.string().max(20_000) }).parse(req.body).text);
    res.json(parsed ?? fail(400, '没有识别到支持的配置，请手动填写'));
  });
  const groupBody = (req: Request) => {
    const g = groupSchema.parse(req.body);
    try { return { ...g, baseUrl: normalizeBaseUrl(g.protocol, g.baseUrl), models: [...new Set(g.models)] }; }
    catch (e) { throw new HttpError(400, e instanceof TypeError ? 'Base URL 格式不正确' : (e as Error).message); }
  };
  app.post('/api/groups', (req, res) => {
    const g = groupBody(req);
    if (!g.apiKey) throw new HttpError(400, '请填写 API Key');
    res.json({ id: store.saveGroup(g) });
  });
  app.put('/api/groups/:id', (req, res) => {
    const old = store.groupSecret(id(req)) ?? fail(404, '配置组不存在');
    const g = groupBody(req);
    if (!g.apiKey && new URL(g.baseUrl).origin !== new URL(old.baseUrl).origin) {
      throw new HttpError(400, '更换了服务地址，请重新填写 API Key');
    }
    res.json({ id: store.saveGroup(g, old.id) });
  });
  app.delete('/api/groups/:id', (req, res) => {
    const users = store.agents().filter((a) => a.inUse.includes(providerId(id(req))));
    if (users.length) throw new HttpError(409, '正在被 ' + users.map((a) => a.name).join('、') + ' 使用，请先切换到其他配置组');
    store.deleteGroup(id(req));
    res.json({ ok: true });
  });

  app.post('/api/agents/:id/models', async (req, res) => {
    const { groupId } = z.object({ groupId: z.number().int() }).parse(req.body);
    res.json(await remote(agentOf(req), 'models', { group: secretOf(groupId).wire }));
  });
  app.post('/api/agents/:id/test', async (req, res) => {
    const b = z.object({ groupId: z.number().int(), models: z.array(model).min(1).max(8) }).parse(req.body);
    res.json(await remote(agentOf(req), 'test', { group: secretOf(b.groupId).wire, models: b.models }, 240_000));
  });
  app.post('/api/agents/:id/preview', async (req, res) => {
    const p = planSchema.parse(req.body);
    res.json(await remote(agentOf(req), 'preview', wirePlan(p)));
  });
  app.post('/api/agents/:id/apply', async (req, res) => {
    const agent = agentOf(req);
    const p = planSchema.extend({ hash: z.string().regex(/^[0-9a-f]{64}$/) }).parse(req.body);
    const g = secretOf(p.groupId);
    const chain = p.fallbacks?.length ? ' → ' + p.fallbacks.map((f) => secretOf(f.groupId).name + ' / ' + f.model).join(' → ') : '';
    const record = { agentId: agent.id, groupName: g.name, model: p.model + chain, targets: p.targets };
    try {
      const r = await remote(agent, 'apply', wirePlan(p), 600_000);
      const status = r.ok ? 'applied' : r.rolledBack ? 'rolled_back' : 'failed';
      store.addHistory({ ...record, status, message: r.error ?? '', backup: r.backup, undo: r.undo });
      await refresh(agent).catch(() => {});
      res.json({ ...r, undo: undefined });
    } catch (e) {
      store.addHistory({ ...record, status: 'failed', message: (e as Error).message, backup: '', undo: [] });
      throw e;
    }
  });
  app.post('/api/agents/:id/rollback', async (req, res) => {
    const agent = agentOf(req);
    const { historyId } = z.object({ historyId: z.number().int() }).parse(req.body);
    const undo = store.historyUndo(historyId, agent.id) ?? fail(404, '这条记录不能回滚');
    const r = await remote(agent, 'rollback', { undo }, 240_000);
    store.markHistory(historyId, 'undone');
    await refresh(agent).catch(() => {});
    res.json(r);
  });

  // Proxy nodes live on the agent's machine. Links pass through to it and are never stored or logged here.
  const nodeName = z.string().trim().regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,29}$/u, '节点名称格式不正确');
  const changeSchema = z.discriminatedUnion('op', [
    z.object({ op: z.literal('add'), name: nodeName, link: z.string().trim().min(1, '请填写节点链接').max(4000) }),
    z.object({ op: z.literal('remove'), name: nodeName }),
  ]);
  app.post('/api/agents/:id/proxy', async (req, res) => { res.json(await remote(agentOf(req), 'proxy_status')); });
  app.post('/api/agents/:id/proxy/test', async (req, res) => {
    const agent = agentOf(req);
    // Check the relay this agent really uses. Any HTTP answer counts, so no key is needed.
    const relay = store.groups().find((g) => agent.inUse.includes(providerId(g.id)))?.baseUrl;
    res.json(await remote(agent, 'proxy_test', { relay }, 240_000));
  });
  app.post('/api/agents/:id/proxy/switch', async (req, res) => {
    res.json(await remote(agentOf(req), 'proxy_switch', z.object({ name: nodeName }).parse(req.body)));
  });
  app.post('/api/agents/:id/proxy/change', async (req, res) => {
    res.json(await remote(agentOf(req), 'proxy_change', changeSchema.parse(req.body), 300_000));
  });

  app.use('/api', () => { throw new HttpError(404, '接口不存在'); });
  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message });
    if (err instanceof RemoteError) return void res.status(502).json({ error: err.message, stage: err.stage });
    if (err instanceof z.ZodError) return void res.status(400).json({ error: err.issues[0]?.message ?? '参数不正确' });
    if (/UNIQUE constraint/.test(err?.message)) return void res.status(409).json({ error: '名称已存在' });
    if (err?.status >= 400 && err.status < 500) return void res.status(err.status).json({ error: '请求格式不正确' });
    console.error('Unexpected error:', err?.message);
    res.status(500).json({ error: '服务器内部错误' });
  });
  return app;
}

function fail(status: number, message: string): never { throw new HttpError(status, message); }
