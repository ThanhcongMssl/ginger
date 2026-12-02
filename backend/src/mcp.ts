// Kết nối tới Playwright MCP (container `browser` trong docker-compose.yml). Dùng chung cho browser.ts và local_ai.ts.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { settings } from './config.ts';

export interface ToolOutput {
  text: string;
  isError: boolean;
}

export interface BrowserSession {
  listTools(): Promise<{ name: string; description?: string; inputSchema: Record<string, unknown> }[]>;
  call(name: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<ToolOutput>;
  close(): Promise<void>;
}

/** Mở một phiên trình duyệt mới (container chạy --isolated: mỗi kết nối một profile trong RAM). */
export async function openBrowser(): Promise<BrowserSession> {
  const client = new Client({ name: 'ginger', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(settings.browserMcpUrl)));
  return {
    async listTools() {
      return (await client.listTools()).tools;
    },
    async call(name, args, timeoutMs, signal) {
      const r = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs, signal });
      const content = (r.content ?? []) as { type: string; text?: string }[];
      return { text: content.map((c) => c.text ?? '').join(''), isError: Boolean(r.isError) };
    },
    async close() {
      await client.close().catch(() => {});
    },
  };
}
