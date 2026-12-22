import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, messageOf, type Agent, type Group } from './api.ts';

export const PROTOCOLS: Record<string, string> = {
  'openai-completions': 'OpenAI Chat Completions', 'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages', 'google-generative-ai': 'Google Gemini',
};

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <header><h2>{title}</h2><button className="link" type="button" aria-label="关闭" onClick={onClose}>✕</button></header>
      {children}
    </dialog>
  );
}

export function AgentForm({ agent, onClose, onSaved }: { agent?: Agent; onClose: () => void; onSaved: (id: number) => void }) {
  const [f, setF] = useState({
    name: agent?.name ?? '', kind: agent?.kind ?? 'openclaw', host: agent?.host ?? '', port: String(agent?.port ?? 22),
    user: agent?.user ?? '', keyPath: agent?.keyPath ?? '', container: agent?.container ?? '',
  });
  const [error, setError] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { onSaved((await api<{ id: number }>(agent ? 'PUT' : 'POST', '/agents' + (agent ? '/' + agent.id : ''), f)).id); }
    catch (x) { setError(messageOf(x)); }
  };
  return (
    <Modal title={agent ? '编辑 agent' : '登记 agent'} onClose={onClose}>
      <form onSubmit={submit}>
        <label>名称<input required value={f.name} onChange={set('name')} placeholder="树莓派 OpenClaw" /></label>
        <label>类型<select value={f.kind} onChange={set('kind')}><option value="openclaw">OpenClaw</option><option value="hermes">Hermes</option></select></label>
        <div className="row">
          <label>用户名<input required value={f.user} onChange={set('user')} placeholder="winnie" /></label>
          <label className="grow">主机<input required value={f.host} onChange={set('host')} placeholder="winnie.local 或 IP" /></label>
          <label className="narrow">端口<input required inputMode="numeric" value={f.port} onChange={set('port')} /></label>
        </div>
        <label>私钥路径（可选，指后台所在机器上的路径）<input value={f.keyPath} onChange={set('keyPath')} placeholder="留空使用默认密钥" /></label>
        <label>Docker 容器名（可选）<input value={f.container} onChange={set('container')} placeholder="agent 跑在容器里时填写" /></label>
        {error && <p className="alert" role="alert">{error}</p>}
        <footer><button type="button" onClick={onClose}>取消</button><button className="primary">保存</button></footer>
      </form>
    </Modal>
  );
}

export function GroupForm({ group, onClose, onSaved }: { group?: Group; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({
    name: group?.name ?? '', protocol: group?.protocol ?? 'openai-completions', baseUrl: group?.baseUrl ?? '',
    apiKey: '', models: (group?.models ?? []).join('\n'), note: group?.note ?? '',
  });
  const [paste, setPaste] = useState('');
  const [error, setError] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const parse = async () => {
    try {
      const p = await api<typeof f & { models: string[] }>('POST', '/groups/parse', { text: paste });
      setF({ ...f, ...p, name: p.name || f.name, models: p.models.join('\n') });
      setPaste(''); setError('');
    } catch (x) { setError(messageOf(x)); }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { ...f, apiKey: f.apiKey || undefined, models: f.models.split(/\s+/).filter(Boolean) };
    try { await api(group ? 'PUT' : 'POST', '/groups' + (group ? '/' + group.id : ''), body); onSaved(); }
    catch (x) { setError(messageOf(x)); }
  };
  return (
    <Modal title={group ? '编辑配置组' : '新增配置组'} onClose={onClose}>
      <form onSubmit={submit}>
        {!group && <details>
          <summary>粘贴导入（Claude Code JSON 或 export 环境变量）</summary>
          <textarea rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} aria-label="粘贴配置" />
          <button type="button" disabled={!paste.trim()} onClick={() => void parse()}>识别并填入</button>
        </details>}
        <label>名称<input required value={f.name} onChange={set('name')} /></label>
        <label>协议<select value={f.protocol} onChange={set('protocol')}>
          {Object.entries(PROTOCOLS).map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></label>
        <label>Base URL<input required type="url" value={f.baseUrl} onChange={set('baseUrl')} placeholder="https://api.example.com" /></label>
        <label>API Key<input type="password" autoComplete="off" required={!group} value={f.apiKey} onChange={set('apiKey')}
          placeholder={group ? '留空则不修改（当前 ' + group.keyHint + '）' : ''} /></label>
        <label>常用模型（可选，每行一个；接口列不出模型时在这里手动添加）<textarea rows={3} value={f.models} onChange={set('models')} /></label>
        <label>备注<input value={f.note} onChange={set('note')} /></label>
        {error && <p className="alert" role="alert">{error}</p>}
        <footer><button type="button" onClick={onClose}>取消</button><button className="primary">保存</button></footer>
      </form>
    </Modal>
  );
}
