import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { foreignSignIn, sentToSignIn } from './sign-in.js';

const cfg = { D365_BASE_URL: 'https://x.sandbox.operations.dynamics.com', AGENT_ALLOWED_HOSTS: ['sts.contoso.com'] };
const enc = encodeURIComponent;
const MS = 'https://login.microsoftonline.com';
const asked = `${MS}/common/oauth2/authorize?client_id=00000015&redirect_uri=${enc('https://x.sandbox.operations.dynamics.com/')}`;
const none = { approved: false, arrived: false };

describe('foreignSignIn', () => {
  it('accepts a sign-in that returns to F&O, whatever the page was reached by', () => {
    for (const url of [
      asked,
      `${MS}/common/wsfed?wa=wsignin1.0&wtrealm=spn:15&wreply=${enc('https://x.sandbox.operations.dynamics.com/auth')}`,
      `${MS}/t/oauth2/v2.0/authorize?client_id=1&Redirect_Uri=${enc('https://sts.contoso.com/adfs')}`,
    ]) assert.equal(foreignSignIn(cfg, url, none), undefined, url);
  });

  it('refuses a sign-in that returns somewhere else, also when F&O sign-in was already approved', () => {
    for (const url of [
      `${MS}/common/oauth2/v2.0/authorize?client_id=1&redirect_uri=${enc('https://other.example/cb')}`,
      `${MS}/common/oauth2/authorize?redirect_uri=${enc('https://x.sandbox.operations.dynamics.com/')}&redirect_uri=${enc('https://other.example/')}`,
      `${MS}/common/oauth2/authorize?redirect_uri=${enc('https://x.sandbox.operations.dynamics.com.other.example/')}`,
      `${MS}/common/oauth2/authorize?redirect_uri=${enc('http://x.sandbox.operations.dynamics.com/')}`,
      `${MS}/common/oauth2/authorize?redirect_uri=not-a-url`,
    ]) assert.match(foreignSignIn(cfg, url, { approved: true, arrived: true }) ?? '', /./, url);
    assert.match(foreignSignIn(cfg, `${MS}/x?redirect_uri=${enc('https://other.example/cb')}`, none) ?? '', /other\.example/);
  });

  it('never accepts a device code or an admin consent page', () => {
    for (const path of ['common/oauth2/deviceauth', 'common/adminconsent', 'common/v2.0/adminconsent']) {
      assert.ok(foreignSignIn(cfg, `${MS}/${path}`, { approved: true, arrived: true }), path);
    }
    assert.ok(foreignSignIn(cfg, 'https://login.microsoft.com/device', { approved: true, arrived: true }));
  });

  it('accepts a request with no return address only straight after opening F&O', () => {
    for (const url of [`${MS}/common/oauth2/authorize?client_id=1`, `${MS}/t/saml2?SAMLRequest=abc`]) {
      assert.ok(foreignSignIn(cfg, url, { approved: true, arrived: false }), url);
      assert.equal(foreignSignIn(cfg, url, { approved: false, arrived: true }), undefined, url);
    }
  });

  it('accepts the later pages of a sign-in only as part of one F&O asked for', () => {
    for (const url of [`${MS}/common/login`, `${MS}/kmsi`, `${MS}/common/reprocess?ctx=abc`, `https://login.live.com/oauth20_authorize.srf?client_id=1&redirect_uri=${enc(`${MS}/common/federation/oauth2`)}`]) {
      assert.ok(foreignSignIn(cfg, url, none), url);
      assert.equal(foreignSignIn(cfg, url, { approved: true, arrived: false }), undefined, url);
    }
  });

  it('says nothing about other pages, or a sign-in host the user allowed by name', () => {
    assert.equal(foreignSignIn(cfg, 'https://x.sandbox.operations.dynamics.com/?mi=A', none), undefined);
    assert.equal(foreignSignIn(cfg, 'about:blank', none), undefined);
    assert.equal(foreignSignIn({ ...cfg, AGENT_ALLOWED_HOSTS: ['login.microsoftonline.com'] }, `${MS}/common/login`, none), undefined);
  });
});

describe('sentToSignIn', () => {
  it('tells a sign-in F&O sent the browser to, whatever it returns to, and nothing else', () => {
    const gateway = `${MS}/common/oauth2/authorize?client_id=1&redirect_uri=${enc('https://gateway.example/')}`;
    const arrived = { approved: false, arrived: true };
    assert.equal(sentToSignIn(gateway, arrived), true);
    assert.equal(sentToSignIn('https://login.windows.net/common/oauth2/authorize?client_id=1', arrived), true);
    assert.ok(foreignSignIn(cfg, gateway, arrived), 'the agent still may not sign in there');
    assert.equal(sentToSignIn(gateway, { approved: true, arrived: false }), false, 'a link led there');
    assert.equal(sentToSignIn('https://other.example/', arrived), false);
    assert.equal(sentToSignIn(`${MS}/common/adminconsent`, arrived), false);
    assert.equal(sentToSignIn('about', arrived), false);
  });
});
