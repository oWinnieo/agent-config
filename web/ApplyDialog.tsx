import { useEffect, useRef, useState } from 'react';
import { api, messageOf, type Agent, type Change, type Group, type Status } from './api.ts';
import { Modal } from './forms.tsx';

type Fallback = { key: number; groupId: number; model: string };

export function ApplyDialog({ agent, status, groups, group, model, options, onClose, onDone }: {
  agent: Agent; status: Status; groups: Group[]; group: Group; model: string; options: string[];
  onClose: () => void; onDone: (ok: boolean, text: string) => void;
}) {
  // Start with nothing but the default selected; changing every sub-agent must be deliberate.
  const [targets, setTargets] = useState<Set<string>>(new Set(['@default']));
  const [custom, setCustom] = useState(false);
  const [fallbacks, setFallbacks] = useState<Fallback[]>([]);
  const nextKey = useRef(0);
  const [lists, setLists] = useState<Record<number, { models: string[]; note?: string }>>({ [group.id]: { models: options } });
  const [preview, setPreview] = useState<{ hash: string; changes: Change[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const all = ['@default', ...status.agents.map((a) => a.id)];
  const reset = () => { setPreview(undefined); setError(''); };
  const toggle = (t: string) => { const n = new Set(targets); if (!n.delete(t)) n.add(t); setTargets(n); reset(); };

  // Load a group's model list the first time it is picked. Typing a name always works too.
  const wanted = [...new Set(fallbacks.map((f) => f.groupId))].filter((g) => !lists[g]).join();
  useEffect(() => {
    for (const id of wanted.split(',').filter(Boolean).map(Number)) {
      const saved = groups.find((g) => g.id === id)?.models ?? [];
      setLists((l) => ({ ...l, [id]: { models: saved, note: '正在获取模型列表…' } }));
      api<{ models: string[] }>('POST', '/agents/' + agent.id + '/models', { groupId: id })
        .then((r) => setLists((l) => ({ ...l, [id]: { models: [...new Set([...saved, ...r.models])] } })))
        .catch(() => setLists((l) => ({ ...l, [id]: { models: saved, note: '没有获取到模型列表，请直接输入模型名' } })));
    }
  }, [wanted, agent.id, groups]);

  const edit = (key: number, patch: Partial<Fallback>) => { setFallbacks(fallbacks.map((f) => f.key === key ? { ...f, ...patch } : f)); reset(); };
  const add = () => {
    const other = groups.find((g) => g.id !== group.id) ?? group;
    setFallbacks([...fallbacks, { key: nextKey.current++, groupId: other.id, model: '' }]); reset();
  };
  const move = (i: number) => { const n = [...fallbacks]; n.splice(i - 1, 0, ...n.splice(i, 1)); setFallbacks(n); reset(); };
  const incomplete = custom && fallbacks.some((f) => !f.model.trim());
  const sameHost = custom && fallbacks.length > 0 && fallbacks.every((f) => {
    const g = groups.find((x) => x.id === f.groupId);
    return g && new URL(g.baseUrl).host === new URL(group.baseUrl).host;
  });
  const plan = {
    groupId: group.id, model, targets: all.filter((t) => targets.has(t)),
    fallbacks: custom ? fallbacks.map((f) => ({ groupId: f.groupId, model: f.model.trim() })) : null,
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
      <fieldset disabled={busy}><legend>备用模型</legend>
        <label className="check"><input type="radio" name="fallback" checked={!custom} onChange={() => { setCustom(false); reset(); }} />保留各目标现有的设置</label>
        <label className="check"><input type="radio" name="fallback" checked={custom} onChange={() => { setCustom(true); if (!fallbacks.length) add(); }} />重新指定，主模型出错时按顺序尝试</label>
        {custom && <>
          {fallbacks.map((f, i) => <div className="fallback" key={f.key}>
            <span>{i + 1}</span>
            <select aria-label={'备用 ' + (i + 1) + ' 配置组'} value={f.groupId} onChange={(e) => edit(f.key, { groupId: Number(e.target.value), model: '' })}>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
            <input aria-label={'备用 ' + (i + 1) + ' 模型'} list={'models-' + f.groupId} placeholder="选择或输入模型" value={f.model} onChange={(e) => edit(f.key, { model: e.target.value })} />
            <button type="button" aria-label={'上移备用 ' + (i + 1)} disabled={!i} onClick={() => move(i)}>↑</button>
            <button type="button" aria-label={'移除备用 ' + (i + 1)} onClick={() => { setFallbacks(fallbacks.filter((x) => x.key !== f.key)); reset(); }}>✕</button>
            {lists[f.groupId]?.note && <small className="muted">{lists[f.groupId]!.note}</small>}
          </div>)}
          {Object.entries(lists).map(([id, l]) => <datalist id={'models-' + id} key={id}>{l.models.map((m) => <option key={m} value={m} />)}</datalist>)}
          {!fallbacks.length && <p className="hint">没有备用模型，会清除所选目标现有的备用设置。</p>}
          {sameHost && <p className="hint">备用模型和主模型在同一个中转站，中转站整体故障时不起作用。建议至少加一个其他服务商的。</p>}
          <button type="button" disabled={fallbacks.length >= 5} onClick={add}>＋ 添加备用模型</button>
        </>}
      </fieldset>
      {preview && (preview.changes.length ? <table><thead><tr><th>位置</th><th>当前</th><th>改为</th></tr></thead><tbody>
        {preview.changes.map((c) => <tr key={c.path}><td>{c.path}</td><td>{c.before}</td><td>{c.after}</td></tr>)}</tbody></table> : <p className="notice">已经是这个配置，无需改动。</p>)}
      {error && <pre className="alert" role="alert">{error}</pre>}
      <footer>
        <button disabled={busy} onClick={onClose}>取消</button>
        {preview?.changes.length
          ? <button className="primary" disabled={busy} onClick={() => void run(true)}>{busy ? '测试、校验并写入中…' : '确认应用'}</button>
          : <button className="primary" disabled={busy || !targets.size || incomplete} onClick={() => void run(false)}>{busy ? '读取中…' : '预览改动'}</button>}
      </footer>
    </Modal>
  );
}
