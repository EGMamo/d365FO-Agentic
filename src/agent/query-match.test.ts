import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matchingRow, recordedRowNote, repeatsAcceptedLookup } from './query-match.js';

const step = 'Confirm the open record is ready for @OpenRecord before continuing.';
const sql = "SELECT Name FROM Records WHERE Name LIKE '%Open record%'";
const result = JSON.stringify({ Result: { Value: [{ Name: 'Open record', SequenceNumber: '000010', RecId: 99 }] } });

describe('matching query row', () => {
  it('records a row when it is the kind the step looks up and its text matches the lookup as a whole', () => {
    const row = matchingRow(step, 'd365__data_find_entities_sql', { sqlExpression: sql }, result);
    assert.equal(row?.value, 'Open record');
    assert.equal(row?.key, 'OpenRecord');
    assert.ok(row?.signature);
    assert.match(recordedRowNote(row!), /Continue the step on the form already open/);
    assert.match(recordedRowNote(row!), /Do not search again for this lookup/);
  });

  it('does not record a row that only shares a word with the lookup', () => {
    const longer = JSON.stringify({ value: [{ Name: 'Open record alpha' }] });
    const shared = "SELECT Name FROM Records WHERE Name LIKE '%open%' OR Name LIKE '%record%'";
    assert.equal(matchingRow(step, 'd365__data_find_entities_sql', { sqlExpression: shared }, longer), undefined);
    assert.equal(matchingRow(step, 'd365__data_find_entities_sql', { sqlExpression: sql }, longer), undefined);
  });

  it('does not record a row from a kind the step is not looking up', () => {
    const other = "SELECT Name FROM OtherThings WHERE Name LIKE '%Open record%'";
    assert.equal(matchingRow(step, 'd365__data_find_entities_sql', { sqlExpression: other }, result), undefined);
  });

  it('treats only the same lookup as already accepted', () => {
    const row = matchingRow(step, 'd365__data_find_entities_sql', { sqlExpression: sql }, result)!;
    assert.equal(repeatsAcceptedLookup('d365__data_find_entities_sql', { sqlExpression: sql }, row.signature), true);
    assert.equal(repeatsAcceptedLookup('d365__data_find_entities_sql', { sqlExpression: "SELECT Name FROM Records WHERE Name LIKE '%Other value%'" }, row.signature), false);
    assert.equal(repeatsAcceptedLookup('playwright__browser_find', { text: 'Open record' }, row.signature), false);
    assert.equal(repeatsAcceptedLookup('d365_open_menu_item', { page: 'Open record' }, row.signature), false);
  });
});
