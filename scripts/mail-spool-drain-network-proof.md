# Mail spool drain-network proof

Prove, against a real Docker daemon, the drain-network and slot-network
facts the mail spool depends on, with the rendered Compose files.

Demo file (the step that has always run):
1. `docker compose config` accepts the rendered spool file under dummy tokens.
2. A drain network that exists with a pool OTHER than the fixed one is removed
   and recreated with the fixed pool: exactly the fixed subnet and gateway.

Customers' file (`mail-spool-compose.appt1.yml`, beside the demo file):
3. `docker compose config` accepts it under dummy tokens.
4. Its file is staged with a local stand-in image, built here from a static
   program, so no registry is needed. `docker compose up -d` starts one
   container. The container is still running a few seconds later, is attached
   to all 64 slot networks and the drain network, and its address on each one
   lies inside that network's range.

Not proven here: that `docker compose up` recreates an existing network in
place. Compose reuses a network it did not create rather than re-pooling it,
so the drain procedure must remove the old network before it runs Compose.
