#!/bin/sh
# Proves demo-host/provision/branchleft_demo_egress.py against a real dockerd
# inside a privileged Docker-in-Docker stand-in for demo1; see that program's
# .md, "Proof". Creates only containers and a network under one prefix.
# Usage: ./scripts/test-demo-container-egress.sh
set -eu

HERE="$(cd "$(dirname "$0")/.." && pwd)"
PREFIX="bl-demo-egress-proof-$$"
HOST="$PREFIX-host"
OUTSIDE="$PREFIX-outside"
NET="$PREFIX-net"
DIND_IMAGE="docker:27-dind@sha256:aa3df78ecf320f5fafdce71c659f1629e96e9de0968305fe1de670e0ca9176ce"
PROBE_IMAGE="python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89"
# The Ghost base image the Dockerfile builds from, read from its one ARG line.
GHOST_IMAGE="$(sed -n 's/^ARG GHOST_BASE=//p' "$HERE/Dockerfile")"

PASSES=0
FAILURES=0

cleanup() {
    # -v: the dind image declares /var/lib/docker a volume, and each run
    # would otherwise leave an anonymous one behind holding the loaded images.
    docker rm -f -v "$HOST" "$OUTSIDE" >/dev/null 2>&1 || true
    docker network rm "$NET" >/dev/null 2>&1 || true
}
[ -n "${KEEP_PROOF_CONTAINERS:-}" ] || trap cleanup EXIT INT TERM

pass() { PASSES=$((PASSES + 1)); echo "PASS: $*"; }
fail() { FAILURES=$((FAILURES + 1)); echo "FAIL: $*"; }

# Runs on the stand-in host with dockerd's own PATH: the dind image ships both
# iptables backends and gives dockerd whichever works, and the policy must
# write to the same one, as it does on the real host.
DOCKERD_PATH=""
on_host() {
    if [ -n "$DOCKERD_PATH" ]; then
        docker exec -e PATH="$DOCKERD_PATH" "$HOST" sh -c "$1"
    else
        docker exec "$HOST" sh -c "$1"
    fi
}

# A one-shot probe container on the stand-in host. Exit 0 means it connected.
probe() {
    network="$1"
    shift
    on_host "docker run --rm --network $network $PROBE_IMAGE $*" >/dev/null 2>&1
}

expect_reach() {
    if eval "$2"; then pass "$1"; else fail "$1"; fi
}

expect_blocked() {
    if eval "$2"; then fail "$1"; else pass "$1"; fi
}

docker image inspect "$PROBE_IMAGE" >/dev/null 2>&1 || docker pull -q "$PROBE_IMAGE" >/dev/null
docker image inspect "$DIND_IMAGE" >/dev/null 2>&1 || docker pull -q "$DIND_IMAGE" >/dev/null
docker image inspect "$GHOST_IMAGE" >/dev/null 2>&1 || docker pull -q "$GHOST_IMAGE" >/dev/null
# A digest-only reference loads into the stand-in with no tag, and dockerd then
# tries to pull it; a plain name keeps the load usable offline.
GHOST_TAG="bl-demo-ghost-proof:local"
docker tag "$GHOST_IMAGE" "$GHOST_TAG"

docker network create "$NET" >/dev/null
docker run -d --name "$OUTSIDE" --network "$NET" "$PROBE_IMAGE" \
    python -m http.server 8080 >/dev/null
OUTSIDE_IP="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$OUTSIDE")"

docker run -d --privileged --name "$HOST" --hostname demo1 --network "$NET" \
    -e DOCKER_TLS_CERTDIR= \
    -v "$HERE/demo-host/provision:/policy:ro" \
    -v "$HERE/render-core/test/golden:/golden:ro" \
    "$DIND_IMAGE" >/dev/null

tries=0
until on_host "docker info" >/dev/null 2>&1; do
    tries=$((tries + 1))
    [ "$tries" -lt 60 ] || { echo "the stand-in host's dockerd never came up"; exit 1; }
    sleep 1
done
# shellcheck disable=SC2016 # expanded on the stand-in host, not here
DOCKERD_PATH="$(on_host 'tr "\0" "\n" < /proc/$(pidof dockerd)/environ | sed -n "s/^PATH=//p"')"
[ -n "$DOCKERD_PATH" ] || { echo "could not read dockerd's PATH on the stand-in host"; exit 1; }
# The dind image ships no Python, and the policy is a Python program. Installed
# before any policy is applied, while the stand-in still has its egress.
on_host "apk add --no-cache python3 >/dev/null"

docker save "$PROBE_IMAGE" | docker exec -i "$HOST" docker load >/dev/null
docker save "$GHOST_TAG" | docker exec -i "$HOST" docker load >/dev/null

on_host "docker network create demo >/dev/null"
on_host "docker run -d --name slot --network demo -p 127.0.0.1:18080:8080 $PROBE_IMAGE python -m http.server 8080 >/dev/null"
docker exec -d "$HOST" sh -c "while true; do echo ok | nc -l -p 9099 >/dev/null 2>&1; done"
GATEWAY="$(on_host "docker network inspect demo -f '{{(index .IPAM.Config 0).Gateway}}'")"

tries=0
until on_host "wget -q -T 2 -O /dev/null http://127.0.0.1:18080/" 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || { echo "the slot container never answered"; exit 1; }
    sleep 1
done

TO_OUTSIDE="wget -q -T 3 -O /dev/null http://$OUTSIDE_IP:8080/"
TO_HOST="sh -c 'echo | nc -w 3 $GATEWAY 9099 | grep -q ok'"

echo "== controls, before the policy"
expect_reach "a demo-network container reaches the outside" "probe demo \"$TO_OUTSIDE\""
expect_reach "a default-bridge container reaches the outside" "probe bridge \"$TO_OUTSIDE\""
expect_reach "a demo-network container reaches a host service" "probe demo \"$TO_HOST\""

echo "== the demo Ghost and its Stripe key, before the policy"
# The demo's own Ghost on the demo network: setup and a Stripe key saved through
# the Admin API, by the program in demo-host/provision. Its outbound is the control.
expect_reach "the demo Ghost saves a Stripe key through its Admin API" \
    "on_host \"python3 /policy/demo_ghost_stripe_egress.py start $GHOST_TAG\""
expect_reach "control: the demo Ghost reaches api.stripe.com:443 before the policy" \
    "on_host \"DEMO_PROBE_IMAGE=$PROBE_IMAGE python3 /policy/demo_ghost_stripe_egress.py reach\""

echo "== the wrong host is refused"
if on_host "BRANCHLEFT_DEMO_EGRESS_HOST=app1 python3 /policy/branchleft_demo_egress.py" >/dev/null 2>&1; then
    fail "the policy ran on a host not named app1 while told to expect app1"
else
    pass "the policy refuses a host that is not the expected one"
fi
expect_reach "the refusal changed nothing" "probe demo \"$TO_OUTSIDE\""

echo "== the policy"
on_host "python3 /policy/branchleft_demo_egress.py"
FIRST="$(on_host "iptables-save; ip6tables-save" | grep -c BRANCHLEFT-DEMO)"
on_host "python3 /policy/branchleft_demo_egress.py" >/dev/null
SECOND="$(on_host "iptables-save; ip6tables-save" | grep -c BRANCHLEFT-DEMO)"
if [ "$FIRST" = "$SECOND" ]; then
    pass "a second run leaves the same $FIRST policy lines"
else
    fail "a second run changed the policy line count from $FIRST to $SECOND"
fi

echo "== after the policy"
expect_blocked "a demo-network container cannot reach the outside" "probe demo \"$TO_OUTSIDE\""
expect_blocked "a default-bridge container cannot reach the outside" "probe bridge \"$TO_OUTSIDE\""
expect_blocked "a demo-network container cannot reach a host service" "probe demo \"$TO_HOST\""
expect_reach "the host itself still reaches the outside" "on_host \"$TO_OUTSIDE\""
expect_reach "the host still reaches a slot on its published port" \
    "on_host \"wget -q -T 3 -O /dev/null http://127.0.0.1:18080/\""
expect_reach "a container still reaches another on its own network" \
    "probe demo \"wget -q -T 3 -O /dev/null http://slot:8080/\""
expect_reach "the IPv6 family carries the same rules (rule presence only; no IPv6 traffic is sent)" \
    "on_host \"ip6tables -S BRANCHLEFT-DEMO-EGRESS | grep -q -- '-i br-+ ! -o br-+ -j REJECT'\""

echo "== the demo Ghost after the policy"
# reach exits 0 if connected, 1 if the policy refused it, 2 for any error (Ghost
# not running, name unresolved, unexpected socket error). Only 1 passes.
on_host "DEMO_PROBE_IMAGE=$PROBE_IMAGE python3 /policy/demo_ghost_stripe_egress.py reach" && reach_rc=0 || reach_rc=$?
if [ "$reach_rc" -eq 1 ]; then
    pass "the demo Ghost is refused by api.stripe.com:443 after the policy"
else
    fail "the demo Ghost after the policy: exit $reach_rc (0 = reached, 1 = refused, 2 = error; see the line above)"
fi

echo
echo "$PASSES passed, $FAILURES failed"
[ "$FAILURES" -eq 0 ]
