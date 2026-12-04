# controlPlanePushCli.mjs

## What it is

The control-plane side of `imagePush.live.test.ts`, run as a one-shot
container attached to the same `--internal` (no-egress) network as the host.
It never imports `docker` or a registry client of any kind, only this
service's own real `pushImage`.

## Why it reaches the host by container name

It dials into the host by the host container's own name. Docker's embedded DNS
resolves that on a user-defined network regardless of `--internal`. It does not
go through a published port: Docker Desktop does not forward a published port
into a container on an internal network, which is exactly the "this is inbound
to the host, not outbound from it" property `--internal` exists to prove.

## Why the exit code is always 0

A refused push (a wrong digest, a bad signature) is the script's expected,
correctly reported outcome, not a script failure. The caller reads the JSON
line on standard output to tell the two apart.
