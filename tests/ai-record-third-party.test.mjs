// AI recorder: leaving Hadrius for a third-party connect portal is not a lost Hadrius session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { thirdPartyHost } from '../tools/ai-record.mjs';

const BASE = 'https://app.hadrius.com';

test('a brokerage connect portal is a third-party page', () => {
  assert.equal(thirdPartyHost('https://app.snaptrade.com/connect?token=abc&brokerage=FIDELITY', BASE), 'app.snaptrade.com');
  assert.equal(thirdPartyHost('https://cdn.plaid.com/link/v2/stable/link.html', BASE), 'cdn.plaid.com');
  assert.equal(thirdPartyHost('https://digital.fidelity.com/prgw/digital/login', BASE), 'digital.fidelity.com');
});

test('Hadrius pages and Hadrius sign-in hops are not third-party', () => {
  assert.equal(thirdPartyHost('https://app.hadrius.com/employee/accounts?company_id=1150', BASE), null);
  assert.equal(thirdPartyHost('https://app.hadrius.com/auth/sign-in?deeplink=%2F', BASE), null);
  assert.equal(thirdPartyHost('https://api.hadrius.com/oauth/callback', BASE), null);
  assert.equal(thirdPartyHost('https://accounts.google.com/o/oauth2/v2/auth', BASE), null);
  assert.equal(thirdPartyHost('https://hadrius.okta.com/login', BASE), null);
  assert.equal(thirdPartyHost('about:blank', BASE), null);
  assert.equal(thirdPartyHost('not a url', BASE), null);
});
