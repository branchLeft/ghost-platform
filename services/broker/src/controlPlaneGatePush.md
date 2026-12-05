# controlPlaneGatePush.ts

## pushDemoGate

The call site for `pushOciImage` (`controlPlaneImagePush.ts`) that delivers
the demo gate (`services/demo-gate`) to demo1, which may not pull from a
registry. It mirrors `pushDemoSidecar` (`controlPlaneSidecarPush.md`): it
fixes the image name (`ghcr.io/branchleft/demo-gate`) and the only workflow
whose attestation it accepts (`demo-gate-image.yml`, on `refs/heads/main`,
which the verify script enforces), so an operator supplies a manifest digest
and nothing that could name a different image or signer. An image attested
by any other workflow, the arrival image's or the sidecar's included, is
refused before anything is pulled.

On success it returns the single line the host's gate image env file
(`/etc/branchleft/demo-gate.image.env`) must hold:
`DEMO_GATE_IMAGE=branchleft/demo-gate@<manifest digest>`. The name is the
bare form, the GHCR path without its registry host, because that is the name
the host's slot wrapper gives a loaded gate (`branchleft_slot.py`,
`GATE_IMAGE_NAME`); demo1 never resolves `ghcr.io`. It returns no line when
the host refused the push, so a refused push can never be turned into a pin.

It does not write that file, and the order matters: the wrapper names a
loaded image after the gate only when the root-owned pin file already pins
its digest, so the pin is written first and the push second, as for the
sidecar. Restarting the gate's unit on the new digest is the host role's
step after the push.

## controlPlaneGatePushCli.ts

One-shot entry. Reads `GATE_MANIFEST_DIGEST`, `PUSH_BASE_URL`,
`PUSH_KEY_PATH`, `PUSH_TAR_PATH` and `VERIFY_SCRIPT`, prints one JSON line,
exits non-zero when the host did not accept the image. Excluded from
coverage like `server.ts`: it is environment wiring only.
