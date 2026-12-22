import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, messageOf, type Agent } from './api.ts';
import { Modal } from './forms.tsx';

const AUTO = '自动';
type Node = { name: string; type: string; server: string; port: number; sni: string | null };
type Proxy = { installed: boolean; managed: boolean; running: boolean; mode: string | null; current: string | null; nodes: Node[] };
type Delays = Record<string, { general: number | null; telegram: number | null; relay?: number | null; mbps: number | null }>;

export function ProxyPanel({ agent }: { agent: Agent }) {
  const [proxy, setProxy] = useState<Proxy>();
  const [delays, setDelays] = useState<Delays>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [adding, setAdding] = useState(false);
  const url = '/agents/' + agent.id + '/proxy';

  const run = useCallback(async (label: string, work: () => Promise<void>) => {
    setBusy(label); setError(''); setNotice('');
    try { await work(); } catch (e) { setError(messageOf(e)); } finally { setBusy(''); }
  }, []);
  const load = useCallback(() => run('读取中…', async () => setProxy(await api<Proxy>('POST', url))), [run, url]);
  useEffect(() => { void load(); }, [load]);

  const test = () => run('测速中，约需 20 秒…', async () => {
    const r = await api<{ delays: Delays; status: Proxy }>('POST', url + '/test');
    setDelays(r.delays); setProxy(r.status);
  });
  const use = (name: string) => run('切换中…', async () => {
    setProxy(await api<Proxy>('POST', url + '/switch', { name }));
    setNotice(name === AUTO ? '已改为自动选择' : '已固定使用 ' + name + '，它出故障时不会自动切换');
  });
  const change = (body: object, done: string) => run('测试、写入并重启代理中，约需半分钟…', async () => {
    setProxy(await api<Proxy>('POST', url + '/change', body)); setDelays({}); setNotice(done);
  });
  const remove = (n: Node) => {
    if (confirm('删除节点「' + n.name + '」？会重启代理，树莓派和使用它上网的设备会断网几秒。')) void change({ op: 'remove', name: n.name }, '已删除 ' + n.name);
  };

  if (proxy && !proxy.installed) return null;
  const ms = (v: number | null | undefined) => v === undefined ? '—' : v === null ? <span className="bad">不通</span> : v + ' ms';
  const speed = (v: number | null | undefined) => v === undefined ? '—' : v === null ? <span className="bad">无数据</span>
    : <span className={v < 0.5 ? 'bad' : undefined}>{v} Mbit/s</span>;
  return (
    <>
      <div className="title"><h2>网络代理节点</h2><small className="muted">sing-box，影响这台机器和用它上网的设备</small><span className="spacer" />
        {proxy?.managed && <button disabled={!!busy} onClick={() => void test()}>测速</button>}
        <button disabled={!!busy || !proxy} onClick={() => setAdding(true)}>＋ 添加节点</button></div>
      <section className="card">
        {busy && <p className="muted" role="status">{busy}</p>}
        {error && <pre className="alert" role="alert">{error}</pre>}
        {notice && <p className="notice" role="status">{notice}</p>}
        {proxy && <>
          {!proxy.running && <p className="alert" role="alert">sing-box 没有正常运行</p>}
          {proxy.managed
            ? <label className="check"><input type="radio" name="node" disabled={!!busy} checked={proxy.mode === AUTO} onChange={() => void use(AUTO)} />
              自动选择（每 3 分钟检测，节点不通时换到可用的）
              <small className="muted block">只看能否连通和延迟，不看下载速度。节点能连上但很慢时，请手动指定。</small></label>
            : <p className="hint">目前只有一个固定节点。添加第二个节点后，就可以自动或手动切换。</p>}
          <div className="scroll"><table><thead><tr><th>节点</th><th>服务器</th><th>通用</th><th>Telegram</th><th>模型中转站</th><th>下载</th><th /></tr></thead><tbody>
            {proxy.nodes.map((n) => <tr key={n.name}>
              <td>{proxy.managed ? <label className="check"><input type="radio" name="node" disabled={!!busy} checked={proxy.mode === n.name} onChange={() => void use(n.name)} />{n.name}</label> : n.name}
                {proxy.current === n.name && <span className="badge">使用中</span>}</td>
              <td className="mono">{n.server}:{n.port}<small className="muted block">{n.type}{n.sni && ' · ' + n.sni}</small></td>
              <td>{ms(delays[n.name]?.general)}</td><td>{ms(delays[n.name]?.telegram)}</td><td>{ms(delays[n.name]?.relay)}</td><td>{speed(delays[n.name]?.mbps)}</td>
              <td className="actions">{proxy.nodes.length > 1 && <button className="danger" disabled={!!busy} onClick={() => remove(n)}>删除</button>}</td>
            </tr>)}</tbody></table></div>
        </>}
      </section>
      {adding && <AddNode suggested={'节点' + ((proxy?.nodes.length ?? 0) + 1)} onClose={() => setAdding(false)}
        onAdd={(name, link) => { setAdding(false); void change({ op: 'add', name, link }, '已添加 ' + name + '，当前为自动选择'); }} />}
    </>
  );
}

function AddNode({ suggested, onClose, onAdd }: { suggested: string; onClose: () => void; onAdd: (name: string, link: string) => void }) {
  const [name, setName] = useState(suggested);
  const [link, setLink] = useState('');
  const submit = (e: FormEvent) => { e.preventDefault(); onAdd(name, link); };
  return (
    <Modal title="添加节点" onClose={onClose}>
      <form onSubmit={submit}>
        <label>名称<input required maxLength={30} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>节点链接<textarea required rows={4} value={link} onChange={(e) => setLink(e.target.value)} placeholder="vless://…（REALITY）" autoComplete="off" spellCheck={false} /></label>
        <p className="hint">会先单独测试新节点，通过后才写入，然后重启代理。树莓派和用它上网的设备会断网几秒，进行中的 AI 回复可能中断。网络没有恢复时会自动还原。链接只保存在树莓派上。</p>
        <footer><button type="button" onClick={onClose}>取消</button><button className="primary">添加并重启代理</button></footer>
      </form>
    </Modal>
  );
}
