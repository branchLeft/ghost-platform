import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// routes/drain.ts must hand each row's class to the throttle. Without it every row is
// taken as 'transactional' and the bulk reserve (throttle.ts) is never applied.
// Checked on the source because the route pulls in the HTTP stack; a sabotaged copy
// (`throttle.tryTake()`) turns this red.
describe('routes/drain.ts passes the mail class to the throttle', () => {
  it('forwards the class from claimForDrain to throttle.tryTake', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../../src/routes/drain.ts', import.meta.url)),
      'utf8'
    ).replace(/\s+/g, ' ');
    expect(src).toContain('(messageClass) => throttle.tryTake(messageClass)');
    expect(src).not.toMatch(/throttle\.tryTake\(\s*\)/);
  });
});
