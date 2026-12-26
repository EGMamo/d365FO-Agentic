import { isMissingTarget, isSnapshotRef, pageUrls } from '../mcp/playwright-response.js';

/*
 * Keeps the AI from deleting data in F&O when AGENT_ALLOW_DESTRUCTIVE is off. What a control is called comes from the
 * page, not from the AI: the label in a tool call is only what the AI says about it. Clicks, the keys that delete or
 * press a button, and the answer to a question about deleting are all checked. Handing work to another user is checked
 * the same way, for a run that does not take over approvals.
 */

const WORDS = [
  'delete', 'remove', 'purge', 'void', 'wipe', 'truncate', 'erase', 'discard',
  'löschen', 'entfernen', 'supprimer', 'effacer', 'eliminar', 'borrar', 'suprimir', 'quitar', 'excluir', 'remover', 'apagar',
  'elimina', 'eliminare', 'cancella', 'cancellare', 'rimuovi', 'verwijderen', 'verwijder', 'slet', 'slett', 'fjern', 'ta bort', 'radera',
  'poista', 'usuń', 'skasuj', 'odstranit', 'smazat', 'vymazat', 'törlés', 'kaldır', 'удалить', 'стереть',
];
/** Scripts written without spaces, or with prefixes joined to the word: found anywhere in the label. */
const WORDS_ANYWHERE = ['حذف', 'إزالة', 'مسح', '删除', '刪除', '移除', '削除', '삭제'];
const wholeWord = (words: string[], anywhere = WORDS_ANYWHERE): RegExp => new RegExp(`(?<!\\p{L})(?:${words.join('|')})(?!\\p{L})|${anywhere.join('|')}`, 'iu');
const DESTRUCTIVE = wholeWord(WORDS);
const REASSIGN = wholeWord(
  ['re-?assign', 'neu zuweisen', 'réaffecter', 'réattribuer', 'reasignar', 'reatribuir', 'riassegna', 'riassegnare', 'opnieuw toewijzen', 'tildel igen', 'tildel på nytt', 'omfordel', 'tilldela om', 'määritä uudelleen', 'przypisz ponownie', 'znovu přiřadit', 'yeniden ata', 'переназначить'],
  ['إعادة تعيين', 'إعادة إسناد', '重新分配', '重新指派', '再割り当て', '다시 할당', '재할당'],
);
/** A question uses other forms of the words. Discarding unsaved changes is how a record is abandoned, so it is no reason here. */
const DESTRUCTIVE_QUESTION = wholeWord([...WORDS.filter((w) => w !== 'discard'), 'deleted', 'deleting', 'deletion', 'removed', 'removing', 'gelöscht', 'löschung', 'supprimé', 'suppression', 'eliminará', 'eliminado', 'verwijderd']);
/** The ways out of a question. */
const WAY_OUT = /^(?:no|cancel|close|keep|back|nein|abbrechen|schließen|non|annuler|fermer|cancelar|cerrar|fechar|não|annulla|chiudi|nee|annuleren|sluiten|nej|annuller|avbryt|luk|lukk|stäng|nie|anuluj|zamknij|hayır|iptal|нет|отмена|закрыть|لا|إلغاء|إغلاق|否|取消|关闭|關閉|いいえ|キャンセル|閉じる|아니요|취소|닫기)$/iu;

/** The first word in a label that means deleting. Control names such as SystemDefinedDeleteButton are split into words. */
export function destructiveWord(label: string): string | undefined {
  return DESTRUCTIVE.exec(spaced(label))?.[0];
}

const spaced = (label: string): string => label.normalize('NFC').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');

/** What a run refuses to press. */
export interface Refused {
  destructive: boolean;
  /** Buttons that hand work to another user. */
  reassign: boolean;
}

interface Node {
  depth: number;
  role: string;
  name: string;
  text: string;
  ref?: string;
  active: boolean;
  disabled: boolean;
  parent?: Node;
  children: Node[];
}

/** What clicking a control would do, as far as the page's own words tell. */
interface Control {
  /** Why it looks destructive. */
  destructive?: string;
  /** Why it looks like handing work to another user. */
  reassign?: string;
  /** A button, link or tab without any name. */
  unnamed?: boolean;
}

const CLICKABLE = new Set(['button', 'link', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'tab', 'option', 'treeitem']);
const PRESSED = new Set(['button', 'link', 'menuitem']);
/** Roles whose content is data or input: words in them say nothing about what a click does. */
const DATA = new Set(['row', 'rowgroup', 'grid', 'table', 'treegrid', 'columnheader', 'rowheader', 'textbox', 'searchbox', 'combobox', 'spinbutton', 'listbox', 'checkbox', 'radio', 'switch', 'slider']);
const CELL = new Set(['cell', 'gridcell']);
/** Longer than a caption: prose a click does nothing to. */
const CAPTION_LENGTH = 80;
const QUESTION_LENGTH = 400;

const NODE = /^([\w-]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)(?::\s*(.*))?$/;

/** The accessibility tree of a snapshot, as the browser writes it. */
function parseTree(yaml: string): Node[] {
  const all: Node[] = [];
  let last: Node | undefined;
  for (const line of yaml.split('\n')) {
    const item = /^(\s*)- (.*)$/.exec(line);
    if (!item) continue;
    let body = item[2].trim();
    // A name with a colon and the like is written inside single quotes.
    const quoted = /^'((?:[^']|'')*)'(.*)$/.exec(body);
    if (quoted) body = quoted[1].replace(/''/g, "'") + quoted[2];
    if (body.startsWith('/')) continue;
    const m = NODE.exec(body);
    const depth = item[1].length;
    while (last && last.depth >= depth) last = last.parent;
    const node: Node = {
      depth,
      // A line in a form this does not know is kept as text, so that its words still count.
      role: m ? m[1] : 'generic',
      name: m ? unquote(m[2] ?? '') : body,
      text: m ? unquote((m[4] ?? '').replace(/^"(.*)"$/, '$1')) : '',
      ref: /\[ref=([^\]]+)\]/.exec(m ? m[3] : body)?.[1],
      active: / \[active\]/.test(m ? m[3] : ''),
      disabled: / \[disabled\]/.test(m ? m[3] : ''),
      parent: last,
      children: [],
    };
    last?.children.push(node);
    all.push(node);
    last = node;
  }
  return all;
}

const unquote = (text: string): string => text.replace(/\\(["\\])/g, '$1');
const inside = (node: Node): Node[] => node.children.flatMap((c) => [c, ...inside(c)]);
const words = (nodes: Node[]): string => nodes.flatMap((n) => [n.name, n.text]).filter(Boolean).join(' ').trim();

function control(node: Node): Control {
  const below = inside(node);
  const pressed = below.filter((n) => PRESSED.has(n.role));
  const suspect = (label: string): Control | undefined => {
    const word = destructiveWord(label);
    const found: Control = {
      ...(word ? { destructive: `"${label.slice(0, 80)}" looks destructive ("${word}")` } : {}),
      ...(REASSIGN.test(spaced(label)) ? { reassign: `"${label.slice(0, 80)}" ${HANDS_OVER}` } : {}),
    };
    return found.destructive || found.reassign ? found : undefined;
  };
  if (DATA.has(node.role)) return {};
  if (CELL.has(node.role)) return (pressed.length === 1 && suspect(words([pressed[0], ...inside(pressed[0])]))) || {};
  const label = words([node, ...below]);
  if (CLICKABLE.has(node.role) && !label) return { unnamed: true };
  const question = CLICKABLE.has(node.role) && !WAY_OUT.test(label) ? openQuestion(node) : undefined;
  if (question) return { destructive: `"${label.slice(0, 80)}" answers "${question}", which looks destructive` };
  if (label.length <= CAPTION_LENGTH || CLICKABLE.has(node.role)) return suspect(CLICKABLE.has(node.role) && node.name ? node.name : label) ?? {};
  // A click on a wrapper lands on whatever is in the middle of it.
  const within = pressed.map((n) => suspect(words([n, ...inside(n)])));
  return { destructive: within.find((c) => c?.destructive)?.destructive, reassign: within.find((c) => c?.reassign)?.reassign };
}

/** Whether a page shows an enabled button that hands work to another user. */
export function offersReassign(page: string): boolean {
  return parseTree(page).some((n) => PRESSED.has(n.role) && !n.disabled && REASSIGN.test(spaced(words([n, ...inside(n)]))));
}

/** The question of the dialog a control is in, when that is about deleting. */
function openQuestion(node: Node): string | undefined {
  for (let at = node.parent; at; at = at.parent) if (/^(?:alert)?dialog$/.test(at.role)) return destructiveQuestion(at);
  return undefined;
}

function destructiveQuestion(dialog: Node): string | undefined {
  const below = inside(dialog);
  const heading = below.find((n) => n.role === 'heading');
  const message = words(below.filter((n) => !CLICKABLE.has(n.role) && !DATA.has(n.role) && !CELL.has(n.role)));
  const said = [dialog.name, heading ? words([heading]) : '', message.length <= QUESTION_LENGTH ? message : ''].filter(Boolean);
  return said.find((s) => DESTRUCTIVE_QUESTION.test(s))?.slice(0, 120);
}

const yamlOf = (text: string): string | undefined => /```yaml\n([\s\S]*?)```/.exec(text)?.[1];

/** Tools after which focus, dialogs or the page itself may be different. */
const ACTS = /click|type|fill|press|handle_dialog|select_option|navigate|tabs|run_code/;
const LEAVES = /navigate|tabs/;

/** Reads the page, or only what a locator points at. */
export type Look = (target?: string) => Promise<{ text: string; isError: boolean }>;

/** Ends the reason for refusing a button that reassigns work. */
export const HANDS_OVER = 'would hand work to another user';

export const UNREADABLE = 'what this would press could not be checked on the page. Take a browser_snapshot and use the ref of a named control';

export class DestructiveGuard {
  private controls = new Map<string, Control>();
  /** Nothing was done since the whole page was last read, so its focus and dialogs are as noted. */
  private current = false;
  private focused: Control[] = [];
  private focusedWayOut = false;
  private question?: string;
  private message?: string;
  private url?: string;
  private refused: Refused = { destructive: true, reassign: false };

  reset(): void {
    this.controls.clear();
    this.current = false;
    this.message = undefined;
    this.url = undefined;
  }

  /** Every browser result passes here, so that the guard knows the page as it was last shown. */
  note(tool: string, args: Record<string, unknown>, text: string, isError: boolean): void {
    if (ACTS.test(tool)) this.current = false;
    if (LEAVES.test(tool)) this.controls.clear();
    this.message = /^- \["\w+" dialog with message "([\s\S]*?)"\]: can be handled by/m.exec(text)?.[1];
    if (isError) return;
    const [url] = pageUrls(text);
    // Refs start again in a new document.
    if (url && url !== this.url) {
      if (this.url) this.controls.clear();
      this.url = url;
    }
    const yaml = yamlOf(text);
    // Part of a page does not show the dialog a button is in.
    if (yaml === undefined || tool === 'browser_find' || args.target !== undefined || args.depth !== undefined) {
      if (args.target !== undefined) this.current = false;
      return;
    }
    const nodes = parseTree(yaml);
    for (const node of nodes) if (node.ref) this.controls.set(node.ref, control(node));
    const active = nodes.filter((n) => n.active);
    this.focused = active.map(control);
    this.focusedWayOut = active.some((n) => CLICKABLE.has(n.role) && WAY_OUT.test(words([n, ...inside(n)])));
    this.question = nodes.filter((n) => /^(?:alert)?dialog$/.test(n.role)).map(destructiveQuestion).find(Boolean);
    this.current = true;
  }

  /** Why a browser call is refused because it would destroy data, or hand work to another user. Without `look` only the call's own words are checked. */
  async check(tool: string, args: Record<string, unknown>, look?: Look, refused: Refused = { destructive: true, reassign: false }): Promise<string | undefined> {
    // One read of the page serves both checks.
    const reads = new Map<string | undefined, Promise<{ text: string; isError: boolean }>>();
    const once = look && ((target?: string) => reads.get(target) ?? reads.set(target, look(target)).get(target)!);
    // Deleting is judged first and on its own: a run that allows handing work over must still refuse it.
    const why = refused.destructive ? await this.checkOne(tool, args, once, { destructive: true, reassign: false }) : undefined;
    return why ?? (refused.reassign ? await this.checkOne(tool, args, once, { destructive: false, reassign: true }) : undefined);
  }

  private async checkOne(tool: string, args: Record<string, unknown>, look: Look | undefined, refused: Refused): Promise<string | undefined> {
    this.refused = refused;
    try {
      if (tool === 'browser_click') return await this.checkClick(args, look);
      if (tool === 'browser_press_key') return await this.checkKey(String(args.key ?? ''), look);
      if (tool === 'browser_type' && look) {
        const slowly = args.slowly === true;
        const pressed = slowly ? await this.checkTarget(args, look) : undefined;
        if (pressed) return `typing key by key on ${pressed}`;
        if (args.submit === true || (slowly && /[\r\n]/.test(String(args.text ?? '')))) return await this.checkConfirm(look);
      }
      if (refused.destructive && tool === 'browser_handle_dialog' && args.accept === true) {
        if (this.message === undefined && look) await look();
        if (this.message !== undefined && DESTRUCTIVE_QUESTION.test(this.message)) return `accepting "${this.message.slice(0, 120)}" looks destructive`;
      }
      return undefined;
    } catch (e) {
      if (e instanceof Unreadable) return UNREADABLE;
      throw e;
    }
  }

  private async checkClick(args: Record<string, unknown>, look?: Look): Promise<string | undefined> {
    const said = [args.element, args.text, args.name, args.target].filter((v): v is string => typeof v === 'string' && v !== '').join(' ');
    const word = this.refused.destructive ? destructiveWord(said) : undefined;
    if (word) return `clicking "${said.slice(0, 80)}" looks destructive ("${word}")`;
    if (this.refused.reassign && REASSIGN.test(spaced(said))) return `clicking "${said.slice(0, 80)}" ${HANDS_OVER}`;
    const why = look && (await this.checkTarget(args, look));
    // Looking at a target alone leaves the browser without the refs of the rest of the page: read it all again.
    if (why && !this.current) await look();
    return why && `clicking ${why}`;
  }

  private async checkTarget(args: Record<string, unknown>, look: Look): Promise<string | undefined> {
    const target = [args.target, args.ref].find((v): v is string => typeof v === 'string' && v.trim() !== '')?.trim();
    // Without a target the browser refuses the call itself.
    if (!target) return undefined;
    const found = isSnapshotRef(target) ? await this.byRef(target, look) : await this.byLocator(target, look);
    const why = found && this.refusal(found);
    if (why) return why;
    // A control name in the locator says what an icon without a caption is.
    if (this.refused.destructive && found?.unnamed && !/getByTestId\(|data-dyn-controlname/i.test(target)) return 'a control the page gives no name, so what it does is not known. Use its caption or its control name (getByTestId)';
    return undefined;
  }

  private refusal(found: Control): string | undefined {
    return (this.refused.destructive ? found.destructive : undefined) ?? (this.refused.reassign ? found.reassign : undefined);
  }

  private async byRef(ref: string, look: Look): Promise<Control | undefined> {
    if (!this.controls.has(ref)) await this.read(look);
    return this.controls.get(ref);
  }

  private async byLocator(target: string, look: Look): Promise<Control | undefined> {
    const shown = await this.read(look, target);
    if (shown === undefined) return undefined;
    const [node] = parseTree(shown);
    if (!node) throw new Unreadable();
    return (node.ref && (await this.byRef(node.ref, look))) || control(node);
  }

  /** The tree of the page or of a target; undefined when the browser will answer the call itself (nothing there, or a message is open). */
  private async read(look: Look, target?: string): Promise<string | undefined> {
    const res = await look(target);
    if (res.isError) {
      if (isMissingTarget(res.text) || /modal state/i.test(res.text)) return undefined;
      throw new Unreadable();
    }
    const yaml = yamlOf(res.text);
    if (yaml === undefined) throw new Unreadable();
    return yaml;
  }

  private async checkKey(key: string, look?: Look): Promise<string | undefined> {
    const parts = (key === ' ' ? ['space'] : key.split('+')).map((p) => p.trim().toLowerCase());
    const last = parts.pop() ?? '';
    const alt = parts.some((p) => p.startsWith('alt'));
    if (this.refused.destructive && alt && ['delete', 'del', 'f9'].includes(last)) return `pressing ${key} deletes the record in F&O`;
    if (!look || !['enter', 'numpadenter', 'space', '\n', '\r'].includes(last)) return undefined;
    return this.checkConfirm(look, true);
  }

  /** Enter presses the focused button, or the default button of the open dialog. */
  private async checkConfirm(look: Look, focus = false): Promise<string | undefined> {
    if (!this.current && (await this.read(look)) === undefined) return undefined;
    const button = focus ? this.focused.map((c) => this.refusal(c)).find(Boolean) : undefined;
    if (button) return `pressing ${button}`;
    return this.refused.destructive && this.question && !(focus && this.focusedWayOut) ? `this would confirm "${this.question}", which looks destructive` : undefined;
  }
}

class Unreadable extends Error {}
