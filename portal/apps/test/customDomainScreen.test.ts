import { describe, expect, it } from 'vitest';
import type { CustomDomainView } from 'ghost-platform-portal-data/tenant';
import { renderDomainPage } from '../src/tenant/customDomainScreen.js';

const TOKEN = 'abcdefghijklmnopqrstuvwxyz234567';

const pending: CustomDomainView = {
  state: 'pending',
  fqdn: 'news.example.test',
  verificationToken: TOKEN,
  recordName: `_publicpress-verify.news.example.test`,
  recordValue: `publicpress-verify=${TOKEN}`,
  requestedAt: new Date('2026-12-01T00:00:00Z'),
};

const connected: CustomDomainView = {
  state: 'connected',
  fqdn: 'live.example.test',
  connectedAt: new Date('2026-12-02T00:00:00Z'),
};

describe('the custom-domain page', () => {
  it('shows the verification record for a pending domain', () => {
    const body = renderDomainPage([pending]);
    expect(body).toContain('_publicpress-verify.news.example.test');
    expect(body).toContain(`publicpress-verify=${TOKEN}`);
    expect(body).toContain('DOMAIN_STATE_PENDING');
  });

  it('shows no token for a connected domain', () => {
    const body = renderDomainPage([connected]);
    expect(body).toContain('DOMAIN_STATE_CONNECTED');
    expect(body).not.toContain(TOKEN);
  });

  it('makes up no edge address until the edge target is configured', () => {
    const body = renderDomainPage([pending]);
    expect(body).toContain('DOMAIN_EDGE_RECORD_NOT_SET_UP');
  });

  it('shows the edge records when the edge target is configured', () => {
    const body = renderDomainPage([pending], {
      addresses: ['192.0.2.10'],
      cname: 'edge.example.test',
    });
    expect(body).toContain('edge.example.test');
    expect(body).toContain('192.0.2.10');
    expect(body).not.toContain('DOMAIN_EDGE_RECORD_NOT_SET_UP');
  });

  it('says none yet when there is no domain', () => {
    expect(renderDomainPage([])).toContain('DOMAIN_NONE_YET');
  });

  it('escapes a domain value and never passes markup through', () => {
    const hostile = { ...pending, fqdn: '<b>x</b>.example.test' } as CustomDomainView;
    const body = renderDomainPage([hostile]);
    expect(body).not.toContain('<b>x</b>');
    expect(body).toContain('&lt;b&gt;');
  });
});
