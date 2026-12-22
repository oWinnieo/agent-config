import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, messageOf, type Agent, type Group } from './api.ts';
import { AgentPanel } from './AgentPanel.tsx';
import { AgentForm } from './forms.tsx';

export function App() {
  const [signedIn, setSignedIn] = useState<boolean>();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [selected, setSelected] = useState<number>();
  const [editing, setEditing] = useState<Agent | 'new'>();
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    try {
      const [a, g] = await Promise.all([api<Agent[]>('GET', '/agents'), api<Group[]>('GET', '/groups')]);
      setAgents(a); setGroups(g); setSignedIn(true); setError('');
    } catch (e) { setSignedIn((v) => v ?? false); setError(messageOf(e)); }
  }, []);
  useEffect(() => {
    const out = () => setSignedIn(false);
    window.addEventListener('signed-out', out);
    void reload();
    return () => window.removeEventListener('signed-out', out);
  }, [reload]);

  if (signedIn === undefined) return <p className="center muted">加载中…</p>;
  if (!signedIn) return <Login onDone={reload} />;
  const agent = agents.find((a) => a.id === selected);

  const remove = async (a: Agent) => {
    if (!confirm('删除 agent「' + a.name + '」及其操作记录？远端配置不受影响。')) return;
    try { await api('DELETE', '/agents/' + a.id); setSelected(undefined); await reload(); }
    catch (e) { setError(messageOf(e)); }
  };

  return (
    <div className="layout">
      <aside>
        <h1>Agent 模型配置</h1>
        <nav aria-label="Agent 列表">
          {agents.map((a) => (
            <button key={a.id} className={'agent' + (a.id === selected ? ' active' : '')}
              aria-current={a.id === selected} onClick={() => setSelected(a.id)}>
              <strong>{a.name}</strong>
              <span>{a.kind === 'openclaw' ? 'OpenClaw' : 'Hermes'} · {a.user}@{a.host}</span>
            </button>
          ))}
        </nav>
        <button onClick={() => setEditing('new')}>＋ 登记 agent</button>
        <button className="link foot" onClick={() => void api('POST', '/logout').finally(() => setSignedIn(false))}>退出登录</button>
      </aside>
      <main>
        {error && <p className="alert" role="alert">{error}</p>}
        {agent
          ? <AgentPanel key={agent.id + agent.host + agent.port + agent.user + agent.keyPath + agent.container} agent={agent} groups={groups}
              reload={reload} onEdit={() => setEditing(agent)} onDelete={() => void remove(agent)} />
          : <p className="center muted">{agents.length ? '从左侧选择一个 agent，后台会自动登录它的部署环境。' : '先登记一个 agent。'}</p>}
      </main>
      {editing && <AgentForm agent={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)}
        onSaved={async (id) => { setEditing(undefined); await reload(); setSelected(id); }} />}
    </div>
  );
}

function Login({ onDone }: { onDone: () => Promise<void> }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { await api('POST', '/login', { password }); await onDone(); } catch (x) { setError(messageOf(x)); }
  };
  return (
    <form className="login card" onSubmit={submit}>
      <h1>Agent 模型配置</h1>
      <label>管理密码<input type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} /></label>
      {error && <p className="alert" role="alert">{error}</p>}
      <button className="primary">登录</button>
    </form>
  );
}
