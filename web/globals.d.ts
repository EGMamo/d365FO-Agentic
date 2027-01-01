// What the pages share through `window`: chat.js and markdown.js are classic scripts loaded before app.js.
/** The element factory from ui.js (`el`), which Chat is given. */
type NodeFactory = (tag: string, props?: Record<string, unknown>, ...children: unknown[]) => PageElement;

interface Window {
  createChatPage(options: { root: HTMLElement | null; notify?: (state: { busy: boolean; title?: string }) => void; node: NodeFactory; uiToken: () => string | null }): ChatPage;
  chatPage?: ChatPage;
  chatMarkdown?: {
    parseMarkdown(text: string): unknown[];
    parseInline(text: string): unknown[];
    renderMarkdown(text: string, node: NodeFactory): Node[];
  };
  /** Set by app.js so Chat can open another page. */
  showTab?: (id: string) => Promise<void> | void;
  /** Set by the desktop shell when the pages run inside it. */
  rail?: unknown;
}

interface ChatPage {
  show(): Promise<void>;
  hide(): void;
  [key: string]: unknown;
}

/**
 * What `$(id)` returns: the pages look up inputs, selects, text areas, buttons, dialogs and details panels by id, so it
 * has the members of those the pages use. Anything else is still an error.
 */
interface PageElement extends HTMLElement {
  value: string;
  disabled: boolean;
  checked: boolean;
  indeterminate: boolean;
  open: boolean;
  returnValue: string;
  type: string;
  showModal(): void;
  close(returnValue?: string): void;
  reportValidity(): boolean;
}
