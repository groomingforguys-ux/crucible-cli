import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ENDPOINT = 'https://www.cruciblealgo.com/api/mcp/server';
export const CONFIG_DIR = path.join(os.homedir(), '.crucible');
export const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

export function loadConfig() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return {};
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

export function saveConfig(nextConfig) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(nextConfig, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function resolveConnection() {
  const cfg = loadConfig();
  const endpoint =
    process.env.CRUCIBLE_MCP_URL?.trim() ||
    cfg.endpoint ||
    DEFAULT_ENDPOINT;
  const apiKey =
    process.env.CRUCIBLE_API_KEY?.trim() ||
    cfg.apiKey ||
    null;
  return { endpoint, apiKey };
}

let rpcCounter = 1;

export async function callMcpRpc(method, params = {}, options = {}) {
  const { endpoint, apiKey } = resolveConnection();
  const targetUrl = options.endpoint || endpoint;
  const token = options.apiKey !== undefined ? options.apiKey : apiKey;

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'MCP-Protocol-Version': '2025-03-26',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(targetUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcCounter++,
      method,
      params,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Unexpected non-JSON response (${res.status}): ${text.slice(0, 200)}`);
  }

  if (!res.ok || json.error) {
    const msg = json?.error?.message || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.code = json?.error?.code ?? res.status;
    throw err;
  }

  return json.result;
}

export async function callTool(name, args = {}) {
  const result = await callMcpRpc('tools/call', { name, arguments: args });
  const textBlock = result?.content?.find?.((c) => c.type === 'text')?.text;
  let parsed = result;
  if (typeof textBlock === 'string') {
    try {
      parsed = JSON.parse(textBlock);
    } catch {
      parsed = { text: textBlock };
    }
  }
  if (result?.isError) {
    throw new Error(parsed?.error || `Tool "${name}" failed.`);
  }
  return parsed;
}
