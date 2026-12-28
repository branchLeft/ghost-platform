import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDeliveryClient, type DeliveryClient } from '../../src/deliveryClient.js';
import { startSmtpSink, type SmtpSink } from '../helpers/smtpSink.js';

describe('deliveryClient', () => {
  let sink: SmtpSink;
  let client: DeliveryClient;

  beforeEach(async () => {
    sink = await startSmtpSink('collector', 'sink-secret');
    client = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'sink-secret',
    });
  });

  afterEach(async () => {
    client.close();
    await sink.close();
  });

  it('submits a drained message over real authenticated SMTP', async () => {
    await client.deliver({
      id: 'm1',
      domain: 'tenant-a.example',
      emailId: null,
      from: 'noreply@tenant-a.example',
      to: 'reader@example.com',
      subject: 'Hello reader',
      html: '<p>hi</p>',
      text: 'hi',
      headers: {},
      drainCount: 1,
    });
    const [received] = await sink.waitForCount(1);
    expect(received!.envelopeTo).toEqual(['reader@example.com']);
    expect(received!.parsed.subject).toBe('Hello reader');
  });

  describe('one message reaches exactly the one address it names', () => {
    const MESSAGE = {
      id: 'm1',
      domain: 'tenant-a.example',
      emailId: null,
      from: 'noreply@tenant-a.example',
      to: 'reader@example.com',
      subject: 'Hello reader',
      html: '<p>hi</p>',
      text: 'hi',
      headers: {},
      drainCount: 1,
    };

    it.each<[string, Record<string, string>]>([
      ['a Bcc', { Bcc: 'hidden@else.example' }],
      ['a Cc', { Cc: 'copied@else.example' }],
      ['a To', { To: 'second@else.example' }],
      ['a Bcc of two, in lower case', { bcc: 'one@else.example, two@else.example' }],
      [
        'a To, a Cc and a Bcc together',
        { To: 'a@else.example', Cc: 'b@else.example', Bcc: 'c@else.example' },
      ],
    ])('%s header adds no recipient', async (_label, headers) => {
      await client.deliver({ ...MESSAGE, headers });
      const [received] = await sink.waitForCount(1);
      expect(received!.envelopeTo).toEqual(['reader@example.com']);
      expect(received!.envelopeFrom).toBe('noreply@tenant-a.example');
    });

    it('an address that reads as a list is never split: the relay refuses it and nobody gets it', async () => {
      await expect(
        client.deliver({ ...MESSAGE, to: 'reader@example.com, second@else.example' })
      ).rejects.toThrow();
      expect(sink.messages).toEqual([]);
    });
  });

  it('rejects when the credentials are wrong', async () => {
    const badClient = createDeliveryClient({
      host: '127.0.0.1',
      port: sink.port,
      secure: false,
      user: 'collector',
      pass: 'wrong-secret',
    });
    await expect(
      badClient.deliver({
        id: 'm1',
        domain: 'tenant-a.example',
        emailId: null,
        from: 'noreply@tenant-a.example',
        to: 'reader@example.com',
        subject: 'Hello',
        html: '<p>hi</p>',
        text: 'hi',
        headers: {},
        drainCount: 1,
      })
    ).rejects.toThrow();
    badClient.close();
  });

  describe('a silent mail server cannot hold a stop', () => {
    const SILENT_LIMIT_MS = 12_000;

    it('gives up on a server that accepts the connection but never greets', async () => {
      const silent = net.createServer((socket) => {
        socket.on('error', () => undefined);
      });
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
      const port = (silent.address() as net.AddressInfo).port;
      const silentClient = createDeliveryClient({
        host: '127.0.0.1',
        port,
        secure: false,
        user: 'collector',
        pass: 'sink-secret',
      });
      const started = Date.now();
      try {
        await expect(
          silentClient.deliver({
            id: 'm1',
            domain: 'tenant-a.example',
            emailId: null,
            from: 'noreply@tenant-a.example',
            to: 'reader@example.com',
            subject: 'Hello',
            html: '<p>hi</p>',
            text: 'hi',
            headers: {},
            drainCount: 1,
          })
        ).rejects.toThrow();
        expect(Date.now() - started).toBeLessThan(SILENT_LIMIT_MS);
      } finally {
        silentClient.close();
        await new Promise<void>((resolve) => silent.close(() => resolve()));
      }
    }, 20_000);

    it('gives up on an address that never accepts the connection', async () => {
      // 10.255.255.1 is a non-routable address: the SYN is never answered.
      const silentClient = createDeliveryClient({
        host: '10.255.255.1',
        port: 25,
        secure: false,
        user: 'collector',
        pass: 'sink-secret',
      });
      const started = Date.now();
      try {
        await expect(
          silentClient.deliver({
            id: 'm2',
            domain: 'tenant-a.example',
            emailId: null,
            from: 'noreply@tenant-a.example',
            to: 'reader@example.com',
            subject: 'Hello',
            html: '<p>hi</p>',
            text: 'hi',
            headers: {},
            drainCount: 1,
          })
        ).rejects.toThrow();
        expect(Date.now() - started).toBeLessThan(SILENT_LIMIT_MS);
      } finally {
        silentClient.close();
      }
    }, 20_000);
  });
});
