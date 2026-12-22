import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, messageOf, type Agent, type Group, type History, type Status } from './api.ts';
import { ApplyDialog } from './ApplyDialog.tsx';
import { GroupForm, PROTOCOLS } from './forms.tsx';
import { ModelTable } from './ModelTable.tsx';
import { ProxyPanel } from './ProxyPanel.tsx';

type Light = 'green' | 'yellow' | 'red' | 'grey';
const Lamp = ({ color, label, text }: { color: Light; label: string; text: string }) => (
  <div className="lamp"><i className={'dot ' + color} aria-hidden /><div><small>{label}</small><span>{text}</span></div></div>
);
const STATUS_TEXT: Record<string, string> = { applied: '已应用', failed: '失败', rolled_back: '已自动回滚', undone: '已手动回滚' };

export function AgentPanel(p: { agent: Agent; groups: Group[]; reload: () => Promise<void>; onEdit: () => void; onDelete: () => void }) {
  const { agent, groups, reload } = p;
  const [status, setStatus] = useState<Status>();
  const [failure, setFailure] = useState<{ text: string; ssh: boolean }>();
  const [busy, setBusy] = useState(true);
  const [history, setHistory] = useState<History[]>([]);
  const [open, setOpen] = useState<number>();
  const [editing, setEditing] = useState<Group | 'new'>();
  const [applying, setApplying] = useState<{ group: Group; model: string; options: string[] }>();
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();

  const connect = useCallback(async () => {
    setBusy(true); setFailure(undefined);
    try { setStatus(await api<Status>('POST', '/agents/' + agent.id + '/connect')); }
    catch (e) { setStatus(undefined); setFailure({ text: messageOf(e), ssh: !(e instanceof ApiError && e.stage === 'agent') }); }
    finally { setBusy(false); }
    await reload();
    setHistory(await api<History[]>('GET', '/agents/' + agent.id + '/history').catch(() => []));
  }, [agent.id, reload]);
  useEffect(() => { void connect(); }, [connect]);

  const ssh: Light = busy ? 'yellow' : failure?.ssh ? 'red' : 'green';
  const proc: Light = busy ? 'yellow' : !status ? 'grey' : status.running ? 'green' : 'red';
  const nameOf = (ref: string | null) => {
    const m = /^ac-g(\d+)\/(.+)$/.exec(ref ?? '');
    const g = m && groups.find((x) => x.id === Number(m[1]));
    return g ? g.name + ' / ' + m[2] : ref ?? '未设置';
  };
  const removeGroup = async (g: Group) => {
    if (!confirm('删除配置组「' + g.name + '」？所有 agent 都将无法再选用它。')) return;
    try { await api('DELETE', '/groups/' + g.id); setNotice(undefined); await reload(); }
    catch (e) { setNotice({ ok: false, text: messageOf(e) }); }
  };
  const rollback = async (h: History) => {
    if (!confirm('把这次改动的 ' + h.targets.length + ' 个目标恢复成之前的模型？')) return;
    setNotice({ ok: true, text: '正在回滚…' });
    try {
      const r = await api<{ ok: boolean; skipped: string[] }>('POST', '/agents/' + agent.id + '/rollback', { historyId: h.id });
      setNotice({ ok: r.ok, text: (r.ok ? '已回滚' : '已写回旧配置，但 agent 尚未就绪') + (r.skipped.length ? '；以下目标后来又被改过，已跳过：' + r.skipped.join('、') : '') });
    } catch (e) { setNotice({ ok: false, text: messageOf(e) }); }
    await connect();
  };

  return (
    <>
      <div className="title">
        <h2>{agent.name}</h2><code>{agent.user}@{agent.host}{agent.port !== 22 && ':' + agent.port}{agent.container && ' → ' + agent.container}</code>
        <span className="spacer" />
        <button disabled={busy} onClick={() => void connect()}>{busy ? '连接中…' : '重新连接'}</button>
        <button onClick={p.onEdit}>编辑</button><button className="danger" onClick={p.onDelete}>删除</button>
      </div>
      <section className="card lamps" aria-live="polite">
        <Lamp color={ssh} label="SSH 登录" text={busy ? '连接中' : ssh === 'red' ? '登录失败' : '登录成功'} />
        <Lamp color={proc} label="agent 进程" text={busy ? '检查中' : !status ? '未知' : (status.running ? '运行中' : '未运行') + (status.version ? ' · v' + status.version : '')} />
        <Lamp color={busy ? 'yellow' : status?.default.primary ? 'green' : 'grey'} label="默认模型" text={status ? nameOf(status.default.primary) : '未知'} />
      </section>
      {failure && <pre className="alert" role="alert">{failure.text}</pre>}
      {notice && <p className={notice.ok ? 'notice' : 'alert'} role="status">{notice.text}</p>}
      {status && status.agents.length > 0 && <details className="card">
        <summary>{status.agents.length} 个子 agent 的当前模型（{status.agents.filter((a) => !a.inherits).length} 个单独指定，不跟随默认模型）</summary>
        <table><thead><tr><th>子 agent</th><th>主模型</th><th>备用</th></tr></thead><tbody>
          {status.agents.map((a) => <tr key={a.id}><td>{a.id}</td><td>{nameOf(a.primary)}{a.inherits && <em> 继承默认</em>}</td><td>{a.fallbacks.map(nameOf).join('、') || '—'}</td></tr>)}
        </tbody></table>
      </details>}

      {status && <>
        <div className="title"><h2>API Key 配置组</h2><small className="muted">所有 agent 共用</small><span className="spacer" />
          <button onClick={() => setEditing('new')}>＋ 新增配置组</button></div>
        {!groups.length && <p className="card muted">还没有配置组。</p>}
        {groups.map((g) => (
          <section className="card" key={g.id}>
            <div className="title">
              <button className="link name" aria-expanded={open === g.id} onClick={() => setOpen(open === g.id ? undefined : g.id)}>{open === g.id ? '▾' : '▸'} {g.name}</button>
              {agent.inUse.includes('ac-g' + g.id) && <span className="badge">使用中</span>}
              <span className="spacer" />
              <button onClick={() => setEditing(g)}>编辑</button><button className="danger" onClick={() => void removeGroup(g)}>删除</button>
            </div>
            <small className="muted">{PROTOCOLS[g.protocol]} · {g.baseUrl} · {g.keyHint}{g.note && ' · ' + g.note}</small>
            {open === g.id && <ModelTable key={g.baseUrl + g.protocol + g.keyHint + g.models.join()} agent={agent} group={g} canApply={status.canApply}
              onApply={(model, options) => setApplying({ group: g, model, options })} />}
          </section>
        ))}
        {agent.kind === 'openclaw' && !agent.container && <ProxyPanel agent={agent} />}
        {history.length > 0 && <details className="card"><summary>操作记录</summary>
          <table><thead><tr><th>时间</th><th>配置</th><th>目标</th><th>结果</th><th /></tr></thead><tbody>
            {history.map((h) => <tr key={h.id}><td>{new Date(h.createdAt).toLocaleString()}</td><td>{h.groupName} / {h.model}</td><td>{h.targets.length} 个</td>
              <td>{STATUS_TEXT[h.status]}{h.message && <small className="muted block">{h.message}</small>}</td>
              <td>{h.canRollback && <button onClick={() => void rollback(h)}>回滚</button>}</td></tr>)}
          </tbody></table></details>}
      </>}
      {editing && <GroupForm group={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)}
        onSaved={() => { setEditing(undefined); void reload(); }} />}
      {applying && status && <ApplyDialog agent={agent} status={status} groups={groups} {...applying} onClose={() => setApplying(undefined)}
        onDone={(ok, text) => { setApplying(undefined); setNotice({ ok, text }); void connect(); }} />}
    </>
  );
}
