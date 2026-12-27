// Run inside the spool's container: `docker exec -e DRAIN_BEARER=... node - COUNT
// < drainack.js`. Drains the spool with the bearer token the caller passes in that
// exec's environment (never the container's own, which holds only the token's
// hash, and never printed) and acks what it is handed, so the messages leave the queue without being
// delivered anywhere. Prints each subject as `drained:` before acking it, so
// a caller can check what was handed over. Exits 0 only once COUNT messages
// have been acked. The spool's throttle hands over one message at a time at
// first, so this loops.
const want = Number(process.argv[2]);
// The drain listener binds the one address SHIM_DRAIN_HOST names (the spool's
// address on its drain network), never loopback, so the probe reads it from the
// container's own environment.
const base = `http://${process.env.SHIM_DRAIN_HOST}:${process.env.SHIM_DRAIN_PORT ?? 8081}`;
if (!process.env.DRAIN_BEARER) throw new Error('DRAIN_BEARER is not set in the exec environment');
const auth = { Authorization: `Bearer ${process.env.DRAIN_BEARER}` };

async function main() {
  let acked = 0;
  for (let poll = 0; poll < 8 && acked < want; poll += 1) {
    const { messages } = await (await fetch(`${base}/drain`, { headers: auth })).json();
    if (messages.length === 0) continue;
    for (const m of messages) console.log(`drained: ${m.subject}`);
    const res = await fetch(`${base}/drain/ack`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ acks: messages.map((m) => ({ id: m.id, drainCount: m.drainCount })) }),
    });
    if (!res.ok) throw new Error(`ack answered ${res.status}`);
    for (const m of messages) console.log(`acked: ${m.subject}`);
    acked += messages.length;
  }
  console.log(`acked in total: ${acked}`);
  process.exit(acked === want ? 0 : 1);
}

main().catch((err) => {
  console.log(`failed: ${err.message}`);
  process.exit(1);
});
