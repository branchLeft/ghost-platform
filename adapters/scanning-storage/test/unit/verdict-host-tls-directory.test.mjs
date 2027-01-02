// The certificate directory must be a directory.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const identity = require('../../verdict-host/tls-identity.js');

describe('the certificate directory', () => {
  it('is refused when it is a file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-directory-'));
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, '');
    try {
      expect(() =>
        identity.ensureTlsIdentity({
          certFile: path.join(file, 'c.pem'),
          keyFile: path.join(file, 'k.pem'),
        })
      ).toThrow('not a directory');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
