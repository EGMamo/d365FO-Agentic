import { parseXml, child } from './steps.js';
import { decodeEntities } from './entities.js';
import type { TestCaseDraft } from '../testing/store.js';

export const stepField = 'Microsoft.VSTS.TCM.Steps';
export type Content = Pick<TestCaseDraft, 'title' | 'steps'>;
export interface RemoteCase extends Content { id: string; rev: number; last: number; ids: number[] }

export function editableCase(id: string, item: { rev: number; fields: Record<string, unknown>; relations?: {rel: string}[] }): RemoteCase {
  const fields = item.fields;
  const root = child(parseXml(String(fields[stepField] ?? '')), 'steps');
  const unsupported = new Error('Edit this case in Azure DevOps to preserve formatting, attachments, shared steps or parameters.');
  if (fields['System.WorkItemType'] !== 'Test Case' || !Number.isSafeInteger(item.rev) || !root?.children.length ||
    fields['Microsoft.VSTS.TCM.LocalDataSource'] || fields['Microsoft.VSTS.TCM.Parameters'] ||
    item.relations?.some(r => /sharedparameter|attachedfile/i.test(r.rel))) throw unsupported;
  const ids: number[] = [];
  if (root.children.length > 200) throw unsupported;
  const steps = root.children.map((node, i) => {
    const [a, b, ...extra] = node.children;
    const stepId = Number(node.attrs.id);
    if (node.name !== 'step' || !Number.isSafeInteger(stepId) || stepId <= 0 || ids.includes(stepId) ||
      extra.some(n => n.name !== 'description' || n.children.length || n.text.trim())) throw unsupported;
    ids.push(stepId);
    const [action, expected] = [a, b].map(n => {
      if (n?.name !== 'parameterizedString' || n.children.length) throw unsupported;
      const value = decodeEntities(n.text);
      if (n.attrs.isformatted !== 'false' && (/<|&\w+;/.test(value))) throw unsupported;
      return value;
    });
    if (!action.trim()) throw unsupported;
    return { index: i + 1, action, ...(expected ? { expected } : {}) };
  });
  return { id, rev: item.rev, title: String(fields['System.Title']), steps, ids, last: Math.max(Number(root.attrs.last) || 0, ...ids) };
}

export function casePatch(content: Content, previous?: RemoteCase) {
  let last = previous?.last ?? 1;
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const remaining = new Set(previous?.ids);
  const steps = content.steps.map(s => {
    const same = previous?.steps.findIndex((old, i) => remaining.has(previous.ids[i]) && old.action === s.action && old.expected === s.expected);
    const id = previous && same !== undefined && same >= 0 ? previous.ids[same] : ++last;
    remaining.delete(id);
    const strings = [s.action, s.expected ?? ''].map(v => '<parameterizedString isformatted="false">' + escape(v) + '</parameterizedString>').join('');
    return '<step id="' + id + '" type="' + (s.expected ? 'ValidateStep' : 'ActionStep') + '">' + strings + '<description/></step>';
  });
  return [
    ...(previous ? [{ op: 'test', path: '/rev', value: previous.rev }] : []),
    { op: 'add', path: '/fields/System.Title', value: content.title },
    { op: 'add', path: '/fields/' + stepField, value: '<steps id="0" last="' + last + '">' + steps.join('') + '</steps>' },
  ];
}
