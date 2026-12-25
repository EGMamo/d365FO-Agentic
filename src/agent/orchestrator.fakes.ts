import type { McpTools } from '../mcp/manager.js';

type CallTool = McpTools['callTool'];

/**
 * A made-up browser answering the look the run takes at a click's target: a button with the target as its caption.
 * The look does not reach the test's own browser, so its list of calls holds what the test is about.
 */
export function withTargets<T extends { callTool: (...args: never[]) => Promise<{ content: unknown; isError: boolean }> }>(mcp: T): T {
  const callTool: CallTool = async (server, tool, args, ...rest) =>
    tool === 'browser_snapshot' && typeof args.target === 'string'
      ? { content: `### Snapshot\n\`\`\`yaml\n- button ${JSON.stringify(args.target)}\n\`\`\``, isError: false }
      : (mcp.callTool as unknown as CallTool)(server, tool, args, ...rest);
  return { ...mcp, callTool };
}
