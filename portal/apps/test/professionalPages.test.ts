import { describe, expect, it } from 'vitest';
import {
  renderProfessionalLimited,
  renderProfessionalSent,
} from '../src/tenant/promotionPages.js';

describe('the enquiry sent and limit pages', () => {
  it('sent page keeps its heading and draws a link back to the site', () => {
    const html = renderProfessionalSent();
    expect(html).toContain('<h1>ENQUIRY_SENT</h1>');
    expect(html).toContain('<a href="/site">BACK_TO_SITE_LINK</a>');
  });

  it('limit page keeps its heading, links back to the site and says when to try again', () => {
    const html = renderProfessionalLimited();
    expect(html).toContain('<h1>ENQUIRY_LIMIT_REACHED</h1>');
    expect(html).toContain('ENQUIRY_LIMIT_TRY_AGAIN');
    expect(html).toContain('<a href="/site">BACK_TO_SITE_LINK</a>');
  });
});
