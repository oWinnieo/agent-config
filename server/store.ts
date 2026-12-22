import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type Kind = 'openclaw' | 'hermes';
export type Agent = {
  id: number; name: string; kind: Kind; host: string; port: number; user: string;
  keyPath: string; container: string; inUse: string[];
};
export type Group = {
  id: number; name: string; protocol: string; baseUrl: string; keyHint: string; models: string[]; note: string;
};
export type History = {
  id: number; agentId: number; groupName: string; model: string; targets: string[]; status: string;
  message: string; backup: string; canRollback: boolean; createdAt: string;
};
export type AgentInput = Omit<Agent, 'id' | 'inUse'>;
export type GroupInput = Omit<Group, 'id' | 'keyHint'> & { apiKey?: string };

// Single user today. Every row carries an owner so that accounts can be added later.
const OWNER = 'local';

export function createStore(file: string, masterKey: string) {
  if (!/^[0-9a-f]{64}$/i.test(masterKey)) throw new Error('MASTER_KEY must be 64 hex characters (openssl rand -hex 32)');
  const key = Buffer.from(masterKey, 'hex');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') fs.chmodSync(file, 0o600);
  db.exec(
    'PRAGMA journal_mode=WAL;' +
    'CREATE TABLE IF NOT EXISTS agents(id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, name TEXT NOT NULL,' +
    ' kind TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT NOT NULL, key_path TEXT NOT NULL,' +
    ' container TEXT NOT NULL, in_use TEXT NOT NULL DEFAULT \'[]\', UNIQUE(owner,name));' +
    'CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, name TEXT NOT NULL,' +
    ' protocol TEXT NOT NULL, base_url TEXT NOT NULL, key_enc TEXT NOT NULL, key_hint TEXT NOT NULL,' +
    ' models TEXT NOT NULL, note TEXT NOT NULL, UNIQUE(owner,name));' +
    'CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, agent_id INTEGER NOT NULL,' +
    ' group_name TEXT NOT NULL, model TEXT NOT NULL, targets TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL,' +
    ' backup TEXT NOT NULL, undo TEXT NOT NULL, created_at TEXT NOT NULL);',
  );

  const encrypt = (text: string) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  };
  const decrypt = (text: string) => {
    const b = Buffer.from(text, 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  };

  const toAgent = (r: any): Agent => ({
    id: r.id, name: r.name, kind: r.kind, host: r.host, port: r.port, user: r.user, keyPath: r.key_path,
    container: r.container, inUse: JSON.parse(r.in_use),
  });
  const toGroup = (r: any): Group => ({
    id: r.id, name: r.name, protocol: r.protocol, baseUrl: r.base_url, keyHint: r.key_hint,
    models: JSON.parse(r.models), note: r.note,
  });
  const hint = (k: string) => '••••' + (k.length >= 12 ? k.slice(-4) : '');

  return {
    close: () => db.close(),
    agents: () => db.prepare('SELECT * FROM agents WHERE owner=? ORDER BY id').all(OWNER).map(toAgent),
    agent(id: number) {
      const r = db.prepare('SELECT * FROM agents WHERE owner=? AND id=?').get(OWNER, id);
      return r ? toAgent(r) : undefined;
    },
    saveAgent(a: AgentInput, id?: number) {
      if (id) {
        db.prepare('UPDATE agents SET name=?,kind=?,host=?,port=?,user=?,key_path=?,container=? WHERE owner=? AND id=?')
          .run(a.name, a.kind, a.host, a.port, a.user, a.keyPath, a.container, OWNER, id);
        return id;
      }
      return Number(db.prepare('INSERT INTO agents(name,kind,host,port,user,key_path,container,owner) VALUES(?,?,?,?,?,?,?,?)')
        .run(a.name, a.kind, a.host, a.port, a.user, a.keyPath, a.container, OWNER).lastInsertRowid);
    },
    deleteAgent(id: number) {
      db.prepare('DELETE FROM history WHERE owner=? AND agent_id=?').run(OWNER, id);
      db.prepare('DELETE FROM agents WHERE owner=? AND id=?').run(OWNER, id);
    },
    setInUse: (id: number, providers: string[]) =>
      db.prepare('UPDATE agents SET in_use=? WHERE owner=? AND id=?').run(JSON.stringify(providers), OWNER, id),

    groups: () => db.prepare('SELECT * FROM groups WHERE owner=? ORDER BY id').all(OWNER).map(toGroup),
    groupSecret(id: number) {
      const r: any = db.prepare('SELECT * FROM groups WHERE owner=? AND id=?').get(OWNER, id);
      return r ? { ...toGroup(r), apiKey: decrypt(r.key_enc) } : undefined;
    },
    saveGroup(g: GroupInput, id?: number) {
      const models = JSON.stringify(g.models);
      if (id) {
        db.prepare('UPDATE groups SET name=?,protocol=?,base_url=?,models=?,note=? WHERE owner=? AND id=?')
          .run(g.name, g.protocol, g.baseUrl, models, g.note, OWNER, id);
        if (g.apiKey) db.prepare('UPDATE groups SET key_enc=?,key_hint=? WHERE owner=? AND id=?')
          .run(encrypt(g.apiKey), hint(g.apiKey), OWNER, id);
        return id;
      }
      return Number(db.prepare('INSERT INTO groups(name,protocol,base_url,key_enc,key_hint,models,note,owner) VALUES(?,?,?,?,?,?,?,?)')
        .run(g.name, g.protocol, g.baseUrl, encrypt(g.apiKey!), hint(g.apiKey!), models, g.note, OWNER).lastInsertRowid);
    },
    deleteGroup: (id: number) => db.prepare('DELETE FROM groups WHERE owner=? AND id=?').run(OWNER, id),

    addHistory(h: { agentId: number; groupName: string; model: string; targets: string[]; status: string; message: string; backup: string; undo: unknown[] }) {
      db.prepare('INSERT INTO history(owner,agent_id,group_name,model,targets,status,message,backup,undo,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(OWNER, h.agentId, h.groupName, h.model, JSON.stringify(h.targets), h.status, h.message, h.backup, JSON.stringify(h.undo), new Date().toISOString());
    },
    history: (agentId: number): History[] =>
      db.prepare('SELECT * FROM history WHERE owner=? AND agent_id=? ORDER BY id DESC LIMIT 20').all(OWNER, agentId).map((r: any) => ({
        id: r.id, agentId: r.agent_id, groupName: r.group_name, model: r.model, targets: JSON.parse(r.targets), status: r.status,
        message: r.message, backup: r.backup, canRollback: r.status === 'applied' && r.undo !== '[]', createdAt: r.created_at,
      })),
    historyUndo(id: number, agentId: number): unknown[] | undefined {
      const r: any = db.prepare('SELECT undo FROM history WHERE owner=? AND id=? AND agent_id=? AND status=?').get(OWNER, id, agentId, 'applied');
      return r ? JSON.parse(r.undo) : undefined;
    },
    markHistory: (id: number, status: string) => db.prepare('UPDATE history SET status=? WHERE owner=? AND id=?').run(status, OWNER, id),
  };
}
export type Store = ReturnType<typeof createStore>;
