import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type Socket } from 'node:net';
import { BUCKET, nextFolder, startRig, type HttpResult, type Rig } from './support/gateway-rig.js';
import * as bytes from './support/picture-bytes.js';
import { startStandInReader, type StandInReader } from './support/stand-ins.js';

// The gateway with the picture reader and the safety service on the far side of their sockets.

const CLEAN_PRINT = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
let rig: Rig | undefined;
let dir = '';
let reader: StandInReader | undefined;
const servers: Server[] = [];

afterEach(async () => {
  await rig?.stop();
  rig = undefined;
  await reader?.close();
  reader = undefined;
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  if (dir !== '') await rm(dir, { recursive: true, force: true });
  dir = '';
});

async function put(r: Rig, name: string, body: Buffer, contentType: string): Promise<HttpResult> {
  const folder = nextFolder();
  const tenant = await r.mint(folder, 16);
  return r.s3(tenant, {
    method: 'PUT',
    path: `/${BUCKET}/${folder}/${name}`,
    headers: { 'content-type': contentType },
    body,
  });
}

const storedPuts = (r: Rig): number => r.upstream.seen.filter((s) => s.method === 'PUT').length;

describe('the switch off: neither socket is ever opened', () => {
  it('stores a picture without connecting to the reader or the safety service', async () => {
    dir = await mkdtemp(join(tmpdir(), 'gw-wiring-'));
    let connections = 0;
    const listener = createServer((s: Socket) => {
      connections += 1;
      s.destroy();
    });
    servers.push(listener);
    const readerSock = join(dir, 'reader.sock');
    const safetySock = join(dir, 'safety.sock');
    await new Promise<void>((r) => listener.listen(readerSock, () => r()));
    const safetyListener = createServer((s: Socket) => {
      connections += 1;
      s.destroy();
    });
    servers.push(safetyListener);
    await new Promise<void>((r) => safetyListener.listen(safetySock, () => r()));
    rig = await startRig({
      env: {
        STORAGE_GATEWAY_PICTURE_READER_SOCKET: readerSock,
        STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: safetySock,
      },
    });
    expect((await put(rig, 'a.png', bytes.png(), 'image/png')).status).toBe(200);
    expect(storedPuts(rig)).toBe(1);
    expect(connections).toBe(0);
    expect(rig.gateway.pictureChecks).toBeUndefined();
  });
});

describe('the switch on: the reader and the safety service decide', () => {
  const ON = { STORAGE_GATEWAY_PICTURE_CHECK: 'true' };

  it('stores a picture the reader reads and the check calls clean', async () => {
    dir = await mkdtemp(join(tmpdir(), 'gw-wiring-'));
    reader = await startStandInReader(join(dir, 'r.sock'), () => ({
      kind: 'answer',
      status: 200,
      body: { result: 'read', fingerprints: [{ hash: CLEAN_PRINT, quality: 1 }] },
    }));
    rig = await startRig({
      env: {
        ...ON,
        STORAGE_GATEWAY_PICTURE_READER_SOCKET: reader.path,
        STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: join(dir, 'none.sock'),
      },
      printsCheck: async () => 'clean',
    });
    expect((await put(rig, 'a.png', bytes.png(), 'image/png')).status).toBe(200);
    expect(storedPuts(rig)).toBe(1);
    expect(reader.bodies.length).toBe(1);
  });

  it('refuses a picture the reader cannot read, and counts it in its kind', async () => {
    dir = await mkdtemp(join(tmpdir(), 'gw-wiring-'));
    reader = await startStandInReader(join(dir, 'r.sock'), () => ({
      kind: 'answer',
      status: 200,
      body: { result: 'refused', kind: 'unreadable' },
    }));
    rig = await startRig({
      env: {
        ...ON,
        STORAGE_GATEWAY_PICTURE_READER_SOCKET: reader.path,
        STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: join(dir, 'none.sock'),
      },
      printsCheck: async () => 'clean',
    });
    expect((await put(rig, 'a.png', bytes.png(), 'image/png')).status).toBe(415);
    expect(storedPuts(rig)).toBe(0);
    expect(rig.gateway.pictureChecks?.refusals.value('unreadable')).toBe(1);
  });

  it('refuses when no reader is listening, and counts one reader no-answer', async () => {
    dir = await mkdtemp(join(tmpdir(), 'gw-wiring-'));
    rig = await startRig({
      env: {
        ...ON,
        STORAGE_GATEWAY_PICTURE_READER_SOCKET: join(dir, 'none.sock'),
        STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET: join(dir, 'none2.sock'),
      },
      printsCheck: async () => 'clean',
    });
    expect((await put(rig, 'a.png', bytes.png(), 'image/png')).status).toBe(415);
    expect(storedPuts(rig)).toBe(0);
    expect(rig.gateway.pictureChecks?.readerNoAnswer.value()).toBe(1);
  });
});
