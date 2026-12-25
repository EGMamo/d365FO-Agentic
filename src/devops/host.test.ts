import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppConfig } from '../config/index.js';
import { AzureDevOpsClient } from './client.js';
import { azdoAddressProblem } from './host.js';

describe('azdoAddressProblem', () => {
  it('accepts the Azure DevOps cloud addresses over https', () => {
    for (const url of ['https://dev.azure.com/contoso', 'https://contoso.visualstudio.com', 'https://DEV.azure.com/contoso/']) {
      assert.equal(azdoAddressProblem(url, 'azure-cli'), undefined, url);
      assert.equal(azdoAddressProblem(url, 'pat'), undefined, url);
    }
  });

  it('refuses any other address before a sign-in is sent there', () => {
    for (const url of ['http://dev.azure.com/contoso', 'https://dev.azure.com.other.example/contoso', 'https://devopsvisualstudio.com/', 'https://dev.azure.com@other.example/', 'https://other.example/', 'http://127.0.0.1/org', 'nonsense']) {
      for (const mode of ['azure-cli', 'pat'] as const) assert.match(azdoAddressProblem(url, mode) ?? '', /AZDO_ORG_URL/, url);
    }
  });

  it('accepts a server the user named, for a personal access token only', () => {
    assert.equal(azdoAddressProblem('https://tfs.contoso.local/DefaultCollection', 'pat', 'TFS.contoso.local'), undefined);
    assert.equal(azdoAddressProblem('https://tfs.contoso.local:8443/x', 'pat', 'tfs.contoso.local'), undefined);
    assert.equal(azdoAddressProblem('http://127.0.0.1:8080/x', 'pat', '127.0.0.1'), undefined, 'plain http on this computer');
    assert.match(azdoAddressProblem('http://tfs.contoso.local/x', 'pat', 'tfs.contoso.local') ?? '', /https/);
    assert.match(azdoAddressProblem('https://tfs.other.local/x', 'pat', 'tfs.contoso.local') ?? '', /AZDO_TRUSTED_HOST/);
    assert.match(azdoAddressProblem('https://tfs.contoso.local/x', 'azure-cli', 'tfs.contoso.local') ?? '', /personal access token/);
  });

  it('stops the client before anything is sent', () => {
    let asked = false;
    const cfg = { AZDO_ORG_URL: 'https://other.example/contoso', AZDO_PROJECT: 'p' } as AppConfig;
    assert.throws(() => new AzureDevOpsClient(cfg, async () => { asked = true; return { code: 0, stdout: '', stderr: '' }; }), /AZDO_ORG_URL/);
    assert.throws(() => new AzureDevOpsClient({ ...cfg, AZDO_PAT: 'x' }), /AZDO_TRUSTED_HOST/);
    assert.equal(asked, false);
  });
});
