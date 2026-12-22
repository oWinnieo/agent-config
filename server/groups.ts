export const PROTOCOLS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const;
export type Protocol = (typeof PROTOCOLS)[number];

/** Store base URLs the way OpenClaw expects them for each protocol. */
export function normalizeBaseUrl(protocol: string, input: string) {
  const u = new URL(input.trim());
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
    throw new Error('Base URL 只能是普通的 http(s) 地址');
  }
  let p = u.pathname.replace(/\/+$/, '');
  if (protocol === 'anthropic-messages') p = p.replace(/\/v1$/, '');
  else if (!p) p = protocol === 'google-generative-ai' ? '/v1beta' : '/v1';
  return u.origin + p;
}

/** Recognise Claude Code JSON and shell exports, the two formats keys usually arrive in. */
export function parsePasted(text: string) {
  const env: Record<string, string> = {};
  const take = (re: RegExp) => { for (const m of text.matchAll(re)) env[m[1]!] ??= m[2]!; };
  take(/"([A-Z][A-Z0-9_]+)"\s*:\s*"([^"]*)"/g);
  take(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]+)\s*=\s*["']?([^"'\s#]+)/gm);
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const name = /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(first) ? first : '';
  const pick = (...names: string[]) => names.map((n) => env[n]).find(Boolean) ?? '';
  const sets: [Protocol, string, string, string, string][] = [
    ['anthropic-messages', pick('ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'), pick('ANTHROPIC_BASE_URL'), pick('ANTHROPIC_MODEL'), 'https://api.anthropic.com'],
    ['google-generative-ai', pick('GEMINI_API_KEY', 'GOOGLE_API_KEY'), pick('GOOGLE_GEMINI_BASE_URL', 'GEMINI_BASE_URL'), pick('GEMINI_MODEL'), 'https://generativelanguage.googleapis.com'],
    ['openai-completions', pick('OPENAI_API_KEY'), pick('OPENAI_BASE_URL', 'OPENAI_API_BASE'), pick('OPENAI_MODEL'), 'https://api.openai.com'],
  ];
  const hit = sets.find(([, key]) => key);
  if (!hit) return undefined;
  const [protocol, apiKey, url, model, fallback] = hit;
  return { name, protocol, apiKey, baseUrl: normalizeBaseUrl(protocol, url || fallback), models: model ? [model] : [], note: '' };
}

export const providerId = (groupId: number) => 'ac-g' + groupId;
export const providersInUse = (status: { default: any; agents: any[] }) => [...new Set(
  [status.default, ...status.agents].flatMap((m) => [m.primary, ...m.fallbacks])
    .filter(Boolean).map((ref: string) => ref.split('/')[0]!),
)];
