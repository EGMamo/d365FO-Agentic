import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LlmTool } from '../llm/types.js';
import { formCaption } from '../mcp/playwright-response.js';

/**
 * Direct navigation to F&O pages by display menu item. Every F&O form can be opened
 * with `<base>/?cmp=<company>&mi=<MenuItemName>`, which skips the navigation pane and
 * the search box: one page load instead of five to ten clicks and snapshots, and no
 * dependence on menu captions that change between releases or languages.
 */
export interface MenuItem {
  /** Display menu item name, the `mi=` value in the page URL (e.g. VendTableListPage). */
  mi: string;
  /** Caption shown in the navigation pane (e.g. "All vendors"). */
  label: string;
  /** Module path in the navigation pane, for humans and for matching (e.g. "Accounts payable > Vendors"). */
  path?: string;
  aliases?: string[];
}

/**
 * Pages whose caption is the same in every environment. A menu item an environment numbers for one journal name
 * belongs in `<KB_DIR>/menu-items.json`, which `loadMenuItems` overlays. Do not add a page because one case used it.
 */
export const BUILTIN_MENU_ITEMS: readonly MenuItem[] = [
  { mi: 'DefaultDashboard', label: 'Dashboard', aliases: ['home'] },
  { mi: 'VendTableListPage', label: 'All vendors', path: 'Accounts payable > Vendors', aliases: ['vendors'] },
  { mi: 'VendInvoiceInfoListPage', label: 'Pending vendor invoices', path: 'Accounts payable > Invoices', aliases: ['vendor invoices'] },
  { mi: 'CustTableListPage', label: 'All customers', path: 'Accounts receivable > Customers', aliases: ['customers'] },
  { mi: 'SalesTableListPage', label: 'All sales orders', path: 'Sales and marketing > Sales orders', aliases: ['sales orders'] },
  { mi: 'PurchTableListPage', label: 'All purchase orders', path: 'Procurement and sourcing > Purchase orders', aliases: ['purchase orders'] },
  { mi: 'EcoResProductPerCompanyListPage', label: 'Released products', path: 'Product information management > Products', aliases: ['items'] },
  { mi: 'EcoResProductListPage', label: 'All products and product masters', path: 'Product information management > Products', aliases: ['products'] },
  { mi: 'MainAccountListPage', label: 'Main accounts', path: 'General ledger > Chart of accounts > Accounts' },
  { mi: 'LedgerJournalTable', label: 'General journals', path: 'General ledger > Journal entries' },
  { mi: 'ProjProjectsListPage', label: 'All projects', path: 'Project management and accounting > Projects', aliases: ['projects'] },
  { mi: 'SysUserManagement', label: 'Users', path: 'System administration > Users' },
];

const MI_NAME = /^[A-Za-z][A-Za-z0-9_]{1,80}$/;

export const MENU_ITEM_FILE = 'menu-items.json';

/** Built-in items plus `<KB_DIR>/menu-items.json` (an array of MenuItem). Entries in the file win over built-ins with the same `mi`. */
export async function loadMenuItems(kbDir: string): Promise<MenuItem[]> {
  const byMi = new Map(BUILTIN_MENU_ITEMS.map((m) => [m.mi.toLowerCase(), m]));
  const file = join(kbDir, MENU_ITEM_FILE);
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
      for (const e of Array.isArray(raw) ? raw : []) {
        const m = e as Partial<MenuItem>;
        if (typeof m?.mi !== 'string' || !MI_NAME.test(m.mi) || typeof m.label !== 'string' || !m.label.trim()) continue;
        byMi.set(m.mi.toLowerCase(), {
          mi: m.mi,
          label: m.label.trim(),
          ...(typeof m.path === 'string' && m.path.trim() ? { path: m.path.trim() } : {}),
          ...(Array.isArray(m.aliases) ? { aliases: m.aliases.filter((a): a is string => typeof a === 'string') } : {}),
        });
      }
    } catch (e) {
      console.warn(`[agent] ignoring ${file}: ${(e as Error).message}`);
    }
  }
  return [...byMi.values()];
}

/**
 * Captions F&O shows in English (United Kingdom) for the US terms the menu items are listed under, so a step
 * written against a UK client ("Purchase ledger > Suppliers > All suppliers") finds the same page.
 */
const UK_TERMS: ReadonlyArray<[RegExp, string]> = [
  [/\bpurchase ledger\b/g, 'accounts payable'],
  [/\bsales ledger\b/g, 'accounts receivable'],
  [/\bsuppliers\b/g, 'vendors'],
  [/\bsupplier\b/g, 'vendor'],
  [/\bstock management\b/g, 'inventory management'],
  [/\bcatalogues\b/g, 'catalogs'],
  [/\bcatalogue\b/g, 'catalog'],
  [/\benquiries\b/g, 'inquiries'],
];

/** The US words the steps are written in, as an English (United Kingdom) client captions them, for the navigation search. */
const US_TO_UK: ReadonlyArray<[RegExp, string]> = [
  [/\baccounts payable\b/gi, 'purchase ledger'],
  [/\baccounts receivable\b/gi, 'sales ledger'],
  [/\binventory management\b/gi, 'stock management'],
  [/\bvendors\b/gi, 'suppliers'],
  [/\bvendor\b/gi, 'supplier'],
  [/\bcatalogs\b/gi, 'catalogues'],
  [/\bcatalog\b/gi, 'catalogue'],
  [/\binquiries\b/gi, 'enquiries'],
];

/** The text in UK English captions, keeping the capital of each replaced word ("Vendor account" → "Supplier account"). */
export function ukWording(text: string): string {
  return US_TO_UK.reduce((t, [us, gb]) => t.replace(us, (found) => (/^[A-Z]/.test(found) ? gb[0].toUpperCase() + gb.slice(1) : gb)), text);
}

/** The words to type into the navigation search: as the step wrote them, then in UK English when that differs. */
export function navigationSearchPhrases(words: string): string[] {
  const uk = ukWording(words);
  return uk === words ? [words] : [words, uk];
}

export interface NavigationOption {
  /** The option as the search list shows it: the caption, then the module path. */
  text: string;
  ref: string;
  selected: boolean;
}

/** The pages the navigation search lists, from a snapshot taken while its list is open. */
export function navigationOptions(snapshot: string): NavigationOption[] {
  const out: NavigationOption[] = [];
  let inList = false;
  let listIndent = -1;
  for (const line of snapshot.split('\n')) {
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (/^\s*- listbox "Search for a page"/i.test(line)) {
      inList = true;
      listIndent = indent;
      continue;
    }
    if (inList && line.trim() && indent <= listIndent) inList = false;
    if (!inList) continue;
    const m = /^\s*- option "((?:[^"\\]|\\.)+)"(.*)$/.exec(line);
    const ref = m ? /\[ref=([^\]]+)\]/.exec(m[2])?.[1] : undefined;
    if (m && ref) out.push({ text: m[1].replace(/\\"/g, '"'), ref, selected: /\[selected\]/.test(m[2]) });
  }
  return out;
}

/**
 * The option that is the page a step names: its caption is the step's caption, and its module path is the step's
 * path when the step wrote one (UK and US captions compare equal). Without a path, F&O's own first pick is taken when
 * it is that caption. Anything less certain is left for the agent to choose.
 */
export function pickNavigationOption(options: readonly NavigationOption[], caption: string, modulePath: readonly string[] = []): NavigationOption | undefined {
  const c = normalizeCaption(caption);
  if (!c) return undefined;
  const candidates = options
    .map((o) => ({ o, t: normalizeCaption(o.text) }))
    // Captions are in sentence case and a module path starts with a capital, so "Arrival overview" is not "Arrival".
    .filter(({ o, t }) => t === c || (t.startsWith(`${c} `) && /^[A-Z0-9]/.test(o.text.slice(caption.trim().length).trim())))
    .map(({ o, t }) => ({ o, rest: t.slice(c.length).trim() }));
  const path = normalizeCaption(modulePath.join(' '));
  if (path) {
    const deeper = candidates.filter(({ rest }) => rest.startsWith(`${path} `) || rest.endsWith(` ${path}`));
    return candidates.find(({ rest }) => rest === path)?.o ?? candidates.find(({ rest }) => path.startsWith(rest) && rest !== '' && rest.split(' ').length >= 2)?.o
      // F&O can file the page under one more level than the step wrote, before or after its path. Two such pages are the agent's to choose from.
      ?? (deeper.length === 1 ? deeper[0].o : undefined);
  }
  return candidates.find(({ o }) => o.selected)?.o ?? (candidates.length === 1 ? candidates[0].o : undefined);
}

/** Caption comparison: lower case, punctuation folded, and UK words mapped onto the listed US words. */
export function normalizeCaption(s: string): string {
  return UK_TERMS.reduce((t, [uk, us]) => t.replace(uk, us), s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
}

export type MenuItemMatch = { item: MenuItem } | { candidates: MenuItem[] };

/**
 * Opens a built-in page only when the caption, the full module path, an alias, or the menu-item name matches exactly.
 * Several exact matches return candidates. A partial overlap is not a match: the caller searches for the step's words.
 */
export function resolveMenuItem(items: readonly MenuItem[], query: string): MenuItemMatch {
  const q = normalizeCaption(query);
  if (!q) return { candidates: [] };
  const names = (m: MenuItem) => [m.mi, m.label, ...(m.aliases ?? []), ...(m.path ? [`${m.path} > ${m.label}`] : [])].map(normalizeCaption);
  const exact = items.filter((m) => names(m).includes(q));
  if (exact.length === 1) return { item: exact[0] };
  return { candidates: exact.slice(0, 8) };
}

/**
 * Whether a page title is the caption that was requested, after the same language normalization as menu matching.
 * A path matches on its last segment, because the page title is the caption, not the module path.
 */
export function captionsMatch(requested: string, title: string | undefined): boolean {
  const caption = formCaption(title)?.replace(/:\s*$/, '');
  if (!caption) return false;
  const got = normalizeCaption(caption);
  if (!got) return false;
  const asked = normalizeCaption(requested);
  if (asked && got === asked) return true;
  const last = normalizeCaption(requested.split('>').pop() ?? '');
  return last !== '' && got === last;
}

/** True when `name` can be used as a raw `mi=` value. */
export function isMenuItemName(name: string): boolean {
  return MI_NAME.test(name);
}

/** The deep link that opens `mi` in `company`, keeping any path on the base URL. */
export function menuItemUrl(baseUrl: string, company: string, mi: string): string {
  const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(baseUrl.trim()) ? baseUrl.trim() : `https://${baseUrl.trim()}`);
  for (const key of [...url.searchParams.keys()]) if (key.toLowerCase() === 'cmp') url.searchParams.delete(key);
  url.searchParams.set('cmp', company);
  url.searchParams.set('mi', mi);
  return url.toString();
}

export const OPEN_MENU_ITEM_TOOL_NAME = 'd365_open_menu_item';

export function openMenuItemTool(): LlmTool {
  return {
    name: OPEN_MENU_ITEM_TOOL_NAME,
    description:
      'Open an F&O page directly, in the test\'s legal entity, and return a snapshot once it has loaded. ' +
      'Pass the caption or path the step wrote. A known page is only a shortcut when that caption matches exactly. ' +
      'A page that is not known is still opened by search for the words the step wrote. ' +
      'A menu item name, when the step gives one, goes in `menuItem`.',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'string', description: 'The caption or module path the step wrote' },
        menuItem: { type: 'string', description: 'The menu item name, when the step gives one' },
      },
    },
  };
}
