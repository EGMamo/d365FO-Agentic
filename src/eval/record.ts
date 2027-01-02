import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from '../config/index.js';
import { MENU_ITEM_FILE } from '../d365fo/navigation.js';
import type { ODataClient } from '../d365fo/odata.js';
import type { LlmProvider } from '../llm/types.js';
import type { McpTools, McpToolDescriptor } from '../mcp/manager.js';
import type { TestCase, TestResult } from '../testing/types.js';
import { behaviourConfig, errorRecord, EVAL_VERSION, redactDeep, secretValues, verdictOf, type Capture, type CaptureContext, type EvalEvent } from './fixture.js';

type OData = Pick<ODataClient, 'query'>;

/**
 * Records what the model, the browser and F&O data returned during one case, in the order they returned it.
 * Wrap the run's providers with `llm`, `mcp` and `odata`, then call `capture` when the case ends.
 */
export class EvalRecorder {
  private liveBrowser = false;
  private events: EvalEvent[] = [];
  private tools = new Map<string, McpToolDescriptor[]>();
  private toolsListedAt = new Map<string, number>();
  private readonly startedAt: number;

  /** Create it just before the case starts: event times count from here. */
  constructor(private now: () => number = Date.now) {
    this.startedAt = now();
  }

  private push(e: EvalEvent): void {
    this.events.push({ ...e, at: this.now() - this.startedAt });
  }

  llm(inner: LlmProvider): LlmProvider {
    const push = (e: EvalEvent) => this.push(e);
    return {
      name: inner.name,
      async complete(req) {
        try {
          const response = await inner.complete(req);
          push({ type: 'model', response: structuredClone(response) });
          return response;
        } catch (e) {
          push({ type: 'model', error: errorRecord(e) });
          throw e;
        }
      },
    };
  }

  mcp(inner: McpTools): McpTools {
    this.liveBrowser = Boolean(inner.liveBrowser);
    const tools = this.tools;
    const listedAt = this.toolsListedAt;
    const elapsed = () => this.now() - this.startedAt;
    const push = (e: EvalEvent) => this.push(e);
    return {
      liveBrowser: inner.liveBrowser,
      async listTools(server, signal) {
        const list = await inner.listTools(server, signal);
        tools.set(server, structuredClone(list));
        listedAt.set(server, elapsed());
        return list;
      },
      async callTool(server, tool, args, timeoutMs, signal) {
        const recorded = { type: 'tool' as const, server, tool, args: structuredClone(args) };
        try {
          const result = await inner.callTool(server, tool, args, timeoutMs, signal);
          push({ ...recorded, result: structuredClone(result) });
          return result;
        } catch (e) {
          push({ ...recorded, error: errorRecord(e) });
          throw e;
        }
      },
    };
  }

  /** `inner` is created on first use, as the orchestrator does, so a run without OData never signs in for it. */
  odata(inner: () => OData): OData {
    const push = (e: EvalEvent) => this.push(e);
    let client: OData | undefined;
    return {
      async query(query, signal) {
        try {
          client ??= inner();
          const result = await client.query(query, signal);
          push({ type: 'odata', query: structuredClone(query), result: structuredClone(result) });
          return result;
        } catch (e) {
          push({ type: 'odata', query: structuredClone(query), error: errorRecord(e) });
          throw e;
        }
      },
    };
  }

  /**
   * The case's recording. Configured secrets (passwords, keys, tokens) are replaced here already, in every form,
   * so not even the raw capture holds them; the business data stays until `eval-scrub`.
   */
  async capture(tc: TestCase, result: TestResult, cfg: AppConfig, mcpServers: string[]): Promise<Capture> {
    const menuItems = await customMenuItems(cfg.KB_DIR);
    return redactDeep({
      kind: 'capture',
      version: EVAL_VERSION,
      capturedAt: result.finishedAt,
      testCase: structuredClone(tc),
      config: behaviourConfig(cfg),
      mcpServers: [...mcpServers],
      ...(this.liveBrowser ? { liveBrowser: true } : {}),
      tools: Object.fromEntries(this.tools),
      toolsListedAt: Object.fromEntries(this.toolsListedAt),
      ...(menuItems ? { menuItems } : {}),
      events: this.events,
      observed: verdictOf(result),
      context: captureContext(cfg),
    } satisfies Capture, secretValues(cfg));
  }
}

/** The menu-item overlay the run read, so a replay resolves page names the same way. */
async function customMenuItems(kbDir: string | undefined): Promise<unknown[] | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(kbDir ?? './knowledge', MENU_ITEM_FILE), 'utf8')) as unknown;
    return Array.isArray(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function captureContext(cfg: AppConfig): CaptureContext {
  return {
    ...(cfg.D365_BASE_URL ? { d365BaseUrl: cfg.D365_BASE_URL } : {}),
    ...(cfg.D365_COMPANY ? { company: cfg.D365_COMPANY } : {}),
    ...(cfg.D365_USERNAME ? { username: cfg.D365_USERNAME } : {}),
    ...(cfg.AZDO_ORG_URL ? { azdoOrgUrl: cfg.AZDO_ORG_URL } : {}),
    ...(cfg.AZDO_PROJECT ? { azdoProject: cfg.AZDO_PROJECT } : {}),
    ...(cfg.AGENT_ALLOWED_HOSTS?.length ? { allowedHosts: [...cfg.AGENT_ALLOWED_HOSTS] } : {}),
  };
}

/** A recording's name from its case id, data row and time: letters, digits, dots and dashes only. */
export function recordingName(caseId: string, at: string, row?: number): string {
  const id = caseId.replace(/[^A-Za-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'case';
  const stamp = at.replace(/[^0-9]/g, '').slice(0, 14);
  return `${id}${row && row > 1 ? `-row${row}` : ''}-${stamp}`;
}

/** Writes a capture readable only by the current user: it holds business data from the environment. */
export async function writeCapture(dir: string, capture: Capture, row?: number): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${recordingName(capture.testCase.id, capture.capturedAt, row)}.json`);
  await writeFile(file, JSON.stringify(capture, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
  return file;
}
