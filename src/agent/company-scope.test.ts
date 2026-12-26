import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { outsideCompany } from './company-scope.js';

const sql = (query: string, extra: Record<string, unknown> = {}) => outsideCompany({ sqlQuery: query, ...extra }, 'USMF');
const odata = (options: string, path = 'VendorsV2') => outsideCompany({ odataPath: path, odataQueryOptions: options }, 'USMF');

describe('data reads stay in the company of the test', () => {
  it('lets reads of that company through, however they name it', () => {
    for (const ok of [
      sql("SELECT TOP 5 vendoraccountnumber, dataareaid FROM vendorsv2 WHERE dataareaid = 'usmf' ORDER BY dataareaid", { companyId: 'usmf' }),
      sql("SELECT v.dataareaid FROM vendorsv2 v JOIN vendorgroups g ON v.dataareaid = g.dataareaid AND v.g = g.g WHERE v.[dataareaid] IN (N'usmf', 'USMF')"),
      sql("SELECT count(dataareaid) FROM vendorsv2 WHERE lower(dataareaid) = 'usmf' AND name = 'dataareaid = ''gbsi'''"),
      sql("SELECT name FROM vendorsv2 WHERE name = 'x' OR name <> 'y'"),
      odata("$filter=dataAreaId eq 'usmf' and startswith(Name,'A')&cross-company=true&$top=5"),
      odata("$filter=(dataAreaId%20eq%20'usmf')%20and%20(A%20eq%20'1'%20or%20A%20eq%20'2')&cross-company=true"),
      odata("$filter=Name eq 'x' or Name eq 'y'"),
      odata('$select=dataAreaId,Name&$orderby=dataAreaId desc'),
      odata('cross-company=true', "VendorsV2(dataAreaId='usmf',VendorAccountNumber='1')"),
      outsideCompany({ search: 'vendor' }, 'USMF'),
      outsideCompany({ companyId: 'gbsi' }, undefined),
    ]) assert.equal(ok, undefined);
  });

  it('refuses another company in any argument', () => {
    for (const refused of [
      sql('SELECT name FROM vendorsv2', { companyId: 'gbsi' }),
      outsideCompany({ options: { company: 'GBSI' } }, 'USMF'),
      sql("SELECT name FROM vendorsv2 WHERE dataareaid = 'gbsi'"),
      sql("SELECT name FROM vendorsv2 WHERE 'gbsi' = dataareaid"),
      sql("SELECT name FROM vendorsv2 WHERE dataareaid/**/=/* 'usmf' */N'gbsi'"),
      sql("SELECT name FROM vendorsv2 WHERE upper((v.\"DataAreaId\")) = 'GBSI'"),
      sql("SELECT name FROM vendorsv2 WHERE dataareaid IN ('usmf','gbsi')"),
      sql("SELECT name FROM vendorsv2 WHERE dataareaid <> 'usmf'"),
      sql("SELECT name FROM vendorsv2 WHERE dataareaid NOT IN ('usmf')"),
      sql("SELECT name FROM vendorsv2 WHERE NOT (a = 1 AND dataareaid = 'usmf')"),
      sql("SELECT name FROM vendorsv2 WHERE dataareaid LIKE 'gb%'"),
      sql("SELECT name FROM vendorsv2 WHERE dataareaid = concat('gb','si')"),
      sql("SELECT name FROM vendorsv2 WHERE concat(dataareaid,'') = 'gbsi'"),
      odata("$filter=dataAreaId eq 'gbsi'"),
      odata("$filter=dataAreaId%20eq%20'gbsi'"),
      odata("$filter=startswith(dataAreaId,'gb')"),
      odata("$filter=not (dataAreaId eq 'usmf')&cross-company=true"),
      odata("$filter=dataAreaId ne 'usmf'&cross-company=true"),
      odata('$top=5', "VendorsV2(dataAreaId='gbsi',VendorAccountNumber='1')"),
    ]) assert.match(refused ?? 'let through', /legal entity/);
  });

  it('refuses a read across companies that the filter does not limit to that company', () => {
    for (const refused of [
      odata('cross-company=true'),
      odata('$top=5&Cross-Company=TRUE'),
      odata('$top=5&cross%2Dcompany=true'),
      odata("$filter=Name eq 'x'&cross-company=true"),
      odata("$filter=dataAreaId eq 'usmf' or Name eq 'x'&cross-company=true"),
      odata("$filter=Name eq 'and dataAreaId eq ''usmf'''&cross-company=true"),
      odata("$filter=(dataAreaId eq 'usmf' or Name eq 'x') and A eq 1&cross-company=true"),
      odata("$select=Name&$orderby=dataAreaId eq 'usmf'&cross-company=true"),
    ]) assert.match(refused ?? 'let through', /cross-company/);
  });
});
