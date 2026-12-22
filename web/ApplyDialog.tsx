import { useState } from 'react';
import { api, messageOf, type Agent, type Change, type Group, type Status } from './api.ts';
import { Modal } from './forms.tsx';

export function ApplyDialog({ agent, status, group, model, options, onClose, onDone }: {
  agent: Agent; status: Status; group: Group; model: string; options: string[]; onClose: () => void; onDone: (ok: boolean, text: string) => void;
}) {
  // Start with nothing but the default selected; changing every sub-agent must be deliberate.
  const [targets, setTargets] = useState<Set<string>>(new Set(['@default']));
  const [fallback, setFallback] = useState('@keep');
  const [preview, setPreview] = useState<{ hash: string; changes: Change[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const all = ['@default', ...status.agents.map((a) => a.id)];
  const reset = () => { setPreview(undefined); setError(''); };
  const toggle = (t: string) => { const n = new Set(targets); if (!n.delete(t)) n.add(t); setTargets(n); reset(); };
  const plan = {
    groupId: group.id, model, targets: all.filter((t) => targets.has(t)),
    fallbacks: fallback === '@keep' ? null : fallback === '@none' ? [] : [fallback],
  };
  const run = async (apply: boolean) => {
    setBusy(true); setError('');
    try {
      if (!apply) setPreview(await api('POST', '/agents/' + agent.id + '/preview', plan));
      else {
        const r = await api<{ ok: boolean; rolledBack: boolean; error?: string }>('POST', '/agents/' + agent.id + '/apply', { ...plan, hash: preview!.hash });
        onDone(r.ok, r.ok ? '已应用 ' + group.name + ' / ' + model + '，下一轮对话生效' : (r.error ?? '应用失败') + (r.rolledBack ? '，已自动回滚' : ''));
        return;
      }
    } catch (e) { setError(messageOf(e)); setPreview(undefined); }
    setBusy(false);
  };
  const separate = status.agents.filter((a) => !a.inherits).length;
  return (
    <Modal title={'应用 ' + model} onClose={() => { if (!busy) onClose(); }}>
      <p className="muted">配置组：{group.name}</p>
      <fieldset disabled={busy}><legend>应用到</legend>
        {separate > 0 && <p className="hint">有 {separate} 个子 agent 单独指定了模型，只改默认模型对它们无效，需要在这里勾选。</p>}
        <label className="check"><input type="checkbox" checked={targets.size === all.length} onChange={(e) => { setTargets(new Set(e.target.checked ? all : [])); reset(); }} />全选</label>
        <div className="targets">{all.map((t) => (
          <label className="check" key={t}><input type="checkbox" checked={targets.has(t)} onChange={() => toggle(t)} />{t === '@default' ? '默认模型' : t}</label>))}</div>
      </fieldset>
      <label>备用模型<select disabled={busy} value={fallback} onChange={(e) => { setFallback(e.target.value); reset(); }}>
        <option value="@keep">保留现有设置</option><option value="@none">不使用备用模型</option>
        {options.filter((m) => m !== model).map((m) => <option key={m} value={m}>{m}</option>)}</select></label>
      {preview && (preview.changes.length ? <table><thead><tr><th>位置</th><th>当前</th><th>改为</th></tr></thead><tbody>
        {preview.changes.map((c) => <tr key={c.path}><td>{c.path}</td><td>{c.before}</td><td>{c.after}</td></tr>)}</tbody></table> : <p className="notice">已经是这个配置，无需改动。</p>)}
      {error && <pre className="alert" role="alert">{error}</pre>}
      <footer>
        <button disabled={busy} onClick={onClose}>取消</button>
        {preview?.changes.length
          ? <button className="primary" disabled={busy} onClick={() => void run(true)}>{busy ? '测试、校验并写入中…' : '确认应用'}</button>
          : <button className="primary" disabled={busy || !targets.size} onClick={() => void run(false)}>{busy ? '读取中…' : '预览改动'}</button>}
      </footer>
    </Modal>
  );
}
