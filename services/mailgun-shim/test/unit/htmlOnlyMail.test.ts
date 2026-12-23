import { simpleParser } from 'mailparser';
import { describe, expect, it } from 'vitest';

// The front door parses every message with simpleParser. A message with no plain-text part
// takes mailparser's HTML-to-text path, whose packages the workspace file's overrides change.
describe('a message that carries only HTML', () => {
  it('is parsed, with its text read from nested HTML, a link and a table', async () => {
    const parsed = await simpleParser(
      [
        'From: News <news@example.test>',
        'To: reader@example.test',
        'Subject: Only HTML',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<div><div><p>First <b>line</b></p></div>',
        '<p><a href="https://example.test/read">Read it</a></p>',
        '<table><tr><td>One</td><td>Two</td></tr></table></div>',
      ].join('\r\n')
    );

    expect(parsed.html).toContain('<b>line</b>');
    expect(parsed.text).toContain('First line');
    expect(parsed.text).toContain('https://example.test/read');
    expect(parsed.text).toMatch(/One\s*Two/);
  });
});
