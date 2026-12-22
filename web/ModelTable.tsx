import { useState } from 'react';
import { api, messageOf, type Agent, type Group, type TestResult } from './api.ts';

const KINDS: Record<string, string> = {
  auth: 'Key 无效或无权限', balance: '余额或额度不足', rate_limit: '被限流', model: '模型不可用', endpoint: '地址或协议不对',
  timeout: '超时', network: '网络不通', upstream: '上游服务出错', request: '请求被拒绝',
};
const CHUNK = 4;

export function ModelTable({ agent, group, canApply, onApply }: {
  agent: Agent; group: Group; canApply: boolean; onApply: (model: string, options: string[]) => void;
}) {
  const [models, setModels] = useState(group.models);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, TestResult>>({});
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const shown = models.filter((m) => m.toLowerCase().includes(filter.toLowerCase()));
  const picked = shown.filter((m) => checked.has(m));

  const load = async () => {
    setLoading(true); setError('');
    try {
      const r = await api<{ models: string[] }>('POST', '/agents/' + agent.id + '/models', { groupId: group.id });
      setModels([...new Set([...group.models, ...r.models])]);
      if (!r.models.length) setError('接口没有返回任何模型，可以在配置组里手动添加');
    } catch (e) { setError(messageOf(e)); } finally { setLoading(false); }
  };
  const test = async (list: string[]) => {
    if (list.length > 10 && !confirm('将真实调用 ' + list.length + ' 个模型，会消耗少量额度。继续？')) return;
    setPending(new Set(list)); setError('');
    // Small batches keep concurrency at 4 and let results appear as they arrive.
    for (let i = 0; i < list.length; i += CHUNK) {
      const batch = list.slice(i, i + CHUNK);
      try {
        const r = await api<{ results: TestResult[] }>('POST', '/agents/' + agent.id + '/test', { groupId: group.id, models: batch });
        setResults((old) => ({ ...old, ...Object.fromEntries(r.results.map((x) => [x.model, x])) }));
      } catch (e) { setError(messageOf(e)); break; }
      setPending(new Set(list.slice(i + CHUNK)));
    }
    setPending(new Set());
  };
  const toggle = (m: string) => { const n = new Set(checked); if (!n.delete(m)) n.add(m); setChecked(n); };
  const busy = pending.size > 0;

  return (
    <div className="models">
      <div className="title">
        <button disabled={loading} onClick={() => void load()}>{loading ? '获取中…' : '获取可用模型'}</button>
        <button disabled={busy || !picked.length} onClick={() => void test(picked)}>{busy ? '测试中，剩余 ' + pending.size : '测试所选（' + picked.length + '）'}</button>
        <span className="spacer" />
        {models.length > 8 && <input aria-label="筛选模型" placeholder="筛选模型" value={filter} onChange={(e) => setFilter(e.target.value)} />}
      </div>
      {error && <p className="alert" role="alert">{error}</p>}
      {models.length > 0 && <table>
        <thead><tr>
          <th><input type="checkbox" aria-label="全选" checked={shown.length > 0 && picked.length === shown.length}
            onChange={(e) => setChecked(new Set(e.target.checked ? shown : []))} /></th>
          <th>模型</th><th>首个响应</th><th>总耗时</th><th>结果</th><th /></tr></thead>
        <tbody>{shown.map((m) => {
          const r = results[m];
          return <tr key={m}>
            <td><input type="checkbox" aria-label={'选择 ' + m} checked={checked.has(m)} onChange={() => toggle(m)} /></td>
            <td className="mono">{m}</td><td>{r?.ok ? r.firstMs + ' ms' : '—'}</td><td>{r?.ok ? r.totalMs + ' ms' : '—'}</td>
            <td>{pending.has(m) ? <span className="muted">测试中…</span> : !r ? <span className="muted">未测试</span>
              : r.ok ? <span className="good">可用</span> : <span className="bad" title={r.error}>{KINDS[r.kind ?? ''] ?? '失败'}<small className="block">{r.error}</small></span>}</td>
            <td className="actions"><button disabled={busy} onClick={() => void test([m])}>测试</button>
              <button className="primary" disabled={!canApply} title={canApply ? '' : 'Hermes 暂不支持应用'} onClick={() => onApply(m, models)}>应用</button></td>
          </tr>;
        })}</tbody>
      </table>}
      <small className="muted">请求从 {agent.name} 所在的机器发出，耗时不含 SSH 连接。</small>
    </div>
  );
}
