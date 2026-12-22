export type { Agent, Group, History } from '../server/store.ts';
export type ModelRef = { primary: string | null; fallbacks: string[] };
export type Status = {
  running: boolean; version: string | null; hash: string; canApply: boolean;
  default: ModelRef; agents: (ModelRef & { id: string; inherits: boolean })[];
};
export type TestResult = { model: string; ok: boolean; firstMs?: number; totalMs?: number; kind?: string; error?: string };
export type Change = { path: string; before: string; after: string };

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly stage?: string) { super(message); }
}
export async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch('/api' + url, {
    method, headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401 && url !== '/login') window.dispatchEvent(new Event('signed-out'));
    throw new ApiError(data.error ?? '请求失败（' + r.status + '）', r.status, data.stage);
  }
  return data;
}
export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
