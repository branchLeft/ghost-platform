# controlPlaneDemoEdgePush.ts

## pushDemoEdge

The call site for `pushOciImage` (`controlPlaneImagePush.ts`) that delivers
the demo edge proxy image. It mirrors `pushDemoSidecar`
(`controlPlaneSidecarPush.ts`). It fixes the image name
(`ghcr.io/branchleft/demo-edge`) and the only workflow whose attestation it
accepts (`demo-edge-image.yml`), so an operator supplies a manifest digest
and nothing that could name a different image.

On success it returns the single line the host's demo edge image env file
must hold, `DEMO_EDGE_IMAGE=<name>@<manifest digest>`. It returns no line when
the host refused the push, so a refused push can never be turned into a pin.

It does not write that file. Writing it on the host is a separate step: the
image push only loads the image.

## controlPlaneDemoEdgePushCli.ts

One-shot entry. Reads `DEMO_EDGE_MANIFEST_DIGEST`, `PUSH_BASE_URL`,
`PUSH_KEY_PATH`, `PUSH_TAR_PATH` and `VERIFY_SCRIPT`, prints one JSON line,
exits non-zero when the host did not accept the image. Excluded from
coverage like `server.ts`: it is environment wiring only.
