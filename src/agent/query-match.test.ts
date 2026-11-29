import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchingRow, recordedRowNote, searchesRecordedPrerequisite } from './query-match.js';

const step = 'Confirm the open record is ready for @OpenRecord before continuing.';
const result = JSON.stringify({
  Result: {
    Value: [{
      Name: 'Open record alpha',
      SequenceNumber: '000010',
      RecId: 99,
    }],
  },
});

describe('matching query row', () => {
  it('records the field that contains the words of the current step', () => {
    const row = matchingRow(step, result);
    assert.equal(row?.value, 'Open record alpha');
    assert.equal(row?.key, 'OpenRecord');
    assert.match(recordedRowNote(row!), /Continue the step on the form already open/);
    assert.match(recordedRowNote(row!), /Do not search again for this prerequisite/);
  });

  it('does not record a row whose fields do not contain those words', () => {
    const other = JSON.stringify({ value: [{ Name: 'Something else', Code: '44' }] });
    assert.equal(matchingRow(step, other), undefined);
  });

  it('treats a later lookup for the same words as the same prerequisite, and lets a different one run', () => {
    const row = matchingRow(step, result)!;
    assert.equal(searchesRecordedPrerequisite('d365__data_find_entities_sql', { sqlExpression: "Name like '%open record%'" }, row.phrase), true);
    assert.equal(searchesRecordedPrerequisite('playwright__browser_find', { text: 'open record' }, row.phrase), true);
    assert.equal(searchesRecordedPrerequisite('d365_odata_query', { entity: 'Things', filter: "Code eq '44'" }, row.phrase), false);
    assert.equal(searchesRecordedPrerequisite('playwright__browser_click', { target: 'e1' }, row.phrase), false);
  });
});
