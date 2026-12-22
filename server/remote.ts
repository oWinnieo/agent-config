import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Agent } from './store.ts';

const MARK = '@@AGENT_CONFIG@@';
const script = fs.readFileSync(path.join(import.meta.dirname, '../remote/agent.py'), 'utf8');

export class RemoteError extends Error {
  constructor(message: string, readonly stage: 'ssh' | 'agent') { super(message); }
}

export function sshArgs(a: Agent, knownHosts: string) {
  const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15',
    '-o', 'StrictHostKeyChecking=accept-new', '-o', 'UserKnownHostsFile=' + knownHosts, '-p', String(a.port)];
  if (a.keyPath) args.push('-i', a.keyPath, '-o', 'IdentitiesOnly=yes');
  // The Hermes image keeps PyYAML in its own virtualenv.
  const py = '/opt/hermes/.venv/bin/python';
  const command = a.container
    ? 'docker exec -i ' + a.container + ' sh -c "if [ -x ' + py + ' ]; then exec ' + py + ' -; else exec python3 -; fi"'
    : 'python3 -';
  return [...args, '--', a.user + '@' + a.host, command];
}

export function explainSsh(stderr: string) {
  const s = stderr.split('\n').filter((l) => l.trim() && !l.startsWith('Warning: Permanently added')).join('\n').trim().slice(-600);
  const tips: [RegExp, string][] = [
    [/Could not resolve hostname/i, '无法解析主机名。.local 只在同一局域网内有效，后台在服务器上时需要用 Tailscale 等方式连接'],
    [/Host key verification failed|IDENTIFICATION HAS CHANGED/i, '主机指纹与上次不同，请确认机器是否重装过'],
    [/Permission denied/i, '认证失败，请确认后台的公钥已加入目标机器'],
    [/timed out/i, '连接超时，主机不可达'],
    [/Connection refused/i, '端口拒绝连接，请检查 SSH 服务和端口'],
    [/Identity file .* not accessible/i, '找不到私钥文件'],
    [/No such container|is not running/i, 'SSH 已连通，但找不到运行中的 Docker 容器'],
  ];
  const tip = tips.find(([re]) => re.test(s))?.[1];
  return (tip ? tip + '\n' : '') + (s || 'SSH 异常退出');
}

export type Remote = (agent: Agent, action: string, payload?: object, timeoutMs?: number) => Promise<any>;

export function createRemote(knownHosts: string): Remote {
  return (agent, action, payload = {}, timeoutMs = 60_000) => new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArgs(agent, knownHosts), { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new RemoteError('远端操作超过 ' + timeoutMs / 1000 + ' 秒，结果未知，请刷新状态确认', 'agent'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-4000); });
    child.stdin.on('error', () => {}); // ssh may exit before reading; 'close' reports it.
    child.on('error', (e) => { clearTimeout(timer); reject(new RemoteError(e.message, 'ssh')); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const at = out.lastIndexOf(MARK);
      if (at < 0) return reject(new RemoteError(explainSsh(err), code === 255 ? 'ssh' : 'agent'));
      try {
        const r = JSON.parse(out.slice(at + MARK.length));
        if (r.error) reject(new RemoteError(r.error, 'agent'));
        else resolve(r.data);
      } catch { reject(new RemoteError('远端返回了无法解析的结果', 'agent')); }
    });
    const body = Buffer.from(JSON.stringify({ ...payload, action, kind: agent.kind })).toString('base64');
    child.stdin.end('PAYLOAD_B64 = "' + body + '"\n' + script);
  });
}
