"""The test environment: the demo edge as rendered for production, the real gate image, stand-in colours.

Nothing here touches a public slot or a host. Everything runs as containers on
the machine that runs it and is removed when the run ends:

- the colours (stand-in for a slot's Ghost pair, and its health router), which
  own the network namespace the rest join, as the edge, gate and colours share
  one on the demo host;
- the gate, the real image under test, reading the slots file and the lease
  directory the broker writes, here written by this module in the same shapes;
- Caddy, loading the Caddyfile that demo-host/provision/render_demo_site.py
  renders for a gated slot, with a local certificate authority.

Until the pieces that make a slot (the broker's reconcile, the lifecycle
worker) run inside this environment, this module plays the broker's two
writes: the slot's hash and its lease record.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Mapping
from urllib.parse import quote
from pathlib import Path
from types import TracebackType

from .edge import LogScan, Recycled, Reply
from .stages import ARRIVAL_PATH, LANDING_PATH
from .sabotage import Fault
from .visitor import Visitor

# Pinned by digest, in the form the repository's image-mirror guard reads: the
# public namespace by default, the mirror's where IMAGE_REGISTRY names it.
CADDY_IMAGE = "${IMAGE_REGISTRY:-docker.io/library}/caddy:2.11.4-alpine@sha256:6aeddd44c3078b0f9a35206472a11420648a79c184603ef95957d0a20044cb2b"
COLOURS_IMAGE = "${IMAGE_REGISTRY:-docker.io/library}/node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402"

HOST = "slot0.demo.test"
BASE = "demo.test"
SLOT = "0"
# Lease records are ULIDs; these two are the first tenancy's and the next one's.
LEASE_FIRST = "01J9F4Q7ZC3M8V2K6X0R5T1B9D"
LEASE_NEXT = "01J9F4Q7ZC3M8V2K6X0R5T1B9E"
# The slot directory's two colour volumes, relative to it.
COLOUR_VOLUMES = ("colour-a", "colour-b")

# The arrival link's claims: the owner of the demo, its tenant, and a link that lives five minutes.
OWNER_EMAIL = "owner@example.test"
TENANT = "demo-slug"
LINK_LIFETIME_SECONDS = 300
# Where the edge writes its access log, inside the run's own directory.
EDGE_LOG_NAME = "access.log"
GATE_INVITE_STATE = "/run/demo-invite-state"
GATE_MAIL_PROOFS = "/run/demo-mail"
SCANNER = Path(__file__).resolve().parents[3] / "demo-host" / "provision" / "scan_edge_access_log.py"

# Node, run in the gate's own image: an Ed25519 key pair for the arrival link, as the gate reads it.
KEYPAIR_SCRIPT = (
    "const c=require('crypto');"
    "const {publicKey,privateKey}=c.generateKeyPairSync('ed25519');"
    "process.stdout.write(JSON.stringify({"
    "publicKey: publicKey.export({format:'der',type:'spki'}).toString('base64'),"
    "privateKey: privateKey.export({format:'pem',type:'pkcs8'})}));"
)
# Signs the claims read from stdin, in the envelope the gate verifies: base64url(claims) "." base64url(signature).
MINT_SCRIPT = (
    "let s='';process.stdin.on('data',d=>s+=d);"
    "process.stdin.on('end',()=>{const i=JSON.parse(s);const c=require('crypto');"
    "const enc=Buffer.from(JSON.stringify(i.claims),'utf8').toString('base64url');"
    "const sig=c.sign(null,Buffer.from(enc,'ascii'),c.createPrivateKey(i.privateKey)).toString('base64url');"
    "process.stdout.write(enc+'.'+sig);});"
)

# The edge's access log, the file the scanner reads: a site-level log in place of the production edge's own.
ACCESS_LOG_SITE = f"*.{BASE} {{\n"

# The global options a local run needs and production does not: a local
# certificate authority, and no installing it into any trust store.
LOCAL_GLOBALS = "\tadmin off\n\tlocal_certs\n\tskip_install_trust\n\tauto_https disable_redirects\n"
PLAIN_GLOBALS = "\tadmin off\n"

_REGISTRY_REF = re.compile(r"\$\{IMAGE_REGISTRY:-([^}]*)\}")


def image_ref(template: str, registry: str | None = None) -> str:
    """Expands `${IMAGE_REGISTRY:-<public namespace>}` as a shell would."""
    chosen = registry if registry else os.environ.get("IMAGE_REGISTRY", "")
    return _REGISTRY_REF.sub(lambda m: chosen or m.group(1), template)


def exempt_ghost(caddyfile: str) -> str:
    """The edge with /ghost/* proxied straight to a colour, outside the gate."""
    marker = "\t\thandle {\n"
    if marker not in caddyfile:
        raise RuntimeError("the rendered Caddyfile has no catch-all handle block to exempt /ghost/* from")
    return caddyfile.replace(
        marker,
        "\t\thandle /ghost/* {\n\t\t\treverse_proxy 127.0.0.1:9300\n\t\t}\n" + marker,
        1,
    )


def with_access_log(caddyfile: str, log_dir: str) -> str:
    """The edge with its access log written to `log_dir`, for the scanner to read."""
    if caddyfile.count(ACCESS_LOG_SITE) != 1:
        raise RuntimeError("the rendered Caddyfile has no single site block to log")
    # Caddy writes a log file 0640, which the scanner (run as the runner's user) could not read.
    block = (
        f"{ACCESS_LOG_SITE}\tlog {{\n\t\toutput file {log_dir}/{EDGE_LOG_NAME} {{\n"
        "\t\t\tmode 0644\n\t\t}\n\t}\n"
    )
    return caddyfile.replace(ACCESS_LOG_SITE, block, 1)


def unserve_landing(caddyfile: str) -> str:
    """The edge with the landing route matching a path nobody requests: the start page falls to the gate."""
    # The renderer writes the start page's matcher as a block: `@landing {`, then `path /start`.
    marker = f"path {LANDING_PATH}\n"
    if caddyfile.count(marker) != 1 or "@landing {" not in caddyfile:
        raise RuntimeError("the rendered Caddyfile has no single landing route to break")
    return caddyfile.replace(marker, "path /no-such-page\n", 1)


class StartError(RuntimeError):
    """The environment could not be built or started; no stage is judged by this."""


def _docker(*args: str, stdin: str | None = None, check: bool = True) -> str:
    done = subprocess.run(
        ["docker", *args],
        input=stdin,
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    if check and done.returncode != 0:
        raise StartError(f"docker {' '.join(args[:2])} failed ({done.returncode}): {done.stderr.strip()}")
    return done.stdout


class Environment:
    """A started environment. Use as a context manager; leaving it removes every container and file."""

    def __init__(self, repo_root: Path, gate_image: str, fault: Fault | None = None) -> None:
        self._repo = repo_root
        self._gate_image = gate_image
        self._fault = fault
        self._work = Path(tempfile.mkdtemp(prefix="demo-path-e2e-"))
        os.chmod(self._work, 0o755)
        suffix = secrets.token_hex(4)
        self._colours = f"demo-path-e2e-colours-{suffix}"
        self._gate = f"demo-path-e2e-gate-{suffix}"
        self._caddy = f"demo-path-e2e-caddy-{suffix}"
        self._passphrase = secrets.token_urlsafe(18)
        self._lease = LEASE_FIRST
        self._visitor: Visitor | None = None
        self._issued_hash = ""
        self._sent = 0
        self._private_key = ""

    @property
    def passphrase(self) -> str:
        return self._passphrase

    @property
    def lease(self) -> str:
        return self._lease

    def request(
        self,
        method: str,
        path: str,
        *,
        cookie: str = "",
        form: Mapping[str, str] | None = None,
    ) -> Reply:
        if self._visitor is None:
            raise StartError("the environment is not started")
        self._sent += 1
        reply = self._visitor.request(method, path, cookie=cookie, form=form)
        if self._fault is Fault.TOKEN_REUSABLE and method == "POST" and path == ARRIVAL_PATH and reply.status == 303:
            self._forget_spent_links()
        return reply

    def mint_arrival_link(self) -> str:
        """The arrival link as the owner's email carries it: a single-use token, and in the sabotaged edge the passphrase too."""
        now = int(time.time())
        claims = {
            "sub": OWNER_EMAIL,
            "aud": TENANT,
            "host": HOST,
            "iat": now,
            "exp": now + LINK_LIFETIME_SECONDS,
            "jti": secrets.token_urlsafe(24),
        }
        token = self._sign(claims)
        link = f"{ARRIVAL_PATH}?t={quote(token, safe='')}"
        if self._fault is Fault.PASSPHRASE_IN_URL:
            link += f"&passphrase={quote(self._passphrase, safe='')}"
        return link

    def run_mail_probe(self, working: bool) -> None:
        """The readiness prover: it writes the slot's proof for the current lease when mail arrives, and withdraws it when not."""
        proof = self._work / "mail" / f"{SLOT}.mail.json"
        if working or self._fault is Fault.MAIL_BROKEN:
            body = {"slot": SLOT, "lease": self._lease, "provedAt": int(time.time())}
            self._write(f"mail/{SLOT}.mail.json", json.dumps(body))
        else:
            proof.unlink(missing_ok=True)

    def scan_edge_log(self, passphrase: str) -> LogScan:
        """The access log, read once every request sent so far is in it, scanned for `passphrase` by the scanner itself."""
        self._await_log_lines()
        known = self._work / "known-passphrase.txt"
        known.write_text(passphrase + "\n", encoding="utf-8")
        try:
            done = subprocess.run(
                [sys.executable, str(SCANNER), str(self._work / "edge-log" / EDGE_LOG_NAME), "--passphrase-file", str(known)],
                capture_output=True,
                text=True,
                check=False,
            )
        finally:
            known.unlink(missing_ok=True)
        return LogScan(done.returncode, done.stdout.strip())

    def _await_log_lines(self) -> None:
        """Caddy writes its log as it serves; a scan starts once every request sent is in the file, or after a bound."""
        log = self._work / "edge-log" / EDGE_LOG_NAME
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            lines = sum(1 for line in log.read_text(encoding="utf-8").splitlines() if line.strip()) if log.exists() else 0
            if lines >= self._sent:
                return
            time.sleep(0.25)

    def _forget_spent_links(self) -> None:
        """Sabotage only: the ledger's records of spent links are dropped, so each link is admitted again."""
        for record in (self._work / "invite-state").iterdir():
            record.unlink(missing_ok=True)

    def _keypair(self) -> tuple[str, str]:
        out = _docker("run", "--rm", self._gate_image, "node", "-e", KEYPAIR_SCRIPT)
        pair = json.loads(out)
        return str(pair["publicKey"]), str(pair["privateKey"])

    def _sign(self, claims: Mapping[str, object]) -> str:
        request = json.dumps({"privateKey": self._private_key, "claims": claims})
        return _docker("run", "--rm", "-i", self._gate_image, "node", "-e", MINT_SCRIPT, stdin=request).strip()

    # The broker's two writes, in the shapes the gate reads. A slot's hash and
    # its lease record are two files written independently; the record carries
    # the hash's id so the gate can tell a pair that belongs together.

    def _hash(self, passphrase: str) -> str:
        return _docker("run", "--rm", "-i", self._gate_image, "node", "dist/hashCli.js", stdin=passphrase).strip()

    def _hash_id(self, phc: str) -> str:
        script = (
            'import("@branchleft/ghost-platform-render-core")'
            ".then((m) => process.stdout.write(m.hashIdOf(process.argv[1])));"
        )
        return _docker("run", "--rm", self._gate_image, "node", "-e", script, phc).strip()

    def _write(self, relative: str, text: str) -> None:
        target = self._work / relative
        staged = target.with_name("." + target.name + ".tmp")
        staged.write_text(text)
        os.chmod(staged, 0o644)
        os.replace(staged, target)

    def _write_slot(self, phc: str, lease: str, hash_id: str) -> None:
        entry = {"host": HOST, "slot": SLOT, "gate": {"kind": "passphrase", "argon2idHash": phc}}
        # The demo's own arrival key, as the broker writes it for a break-glass-enabled demo.
        entry["arrivalPublicKey"] = self._arrival_public_key
        slots = {"slots": [entry]}
        self._write("config/slots.json", json.dumps(slots))
        self._write(f"leases/{SLOT}.json", json.dumps({"slot": SLOT, "lease": lease, "hashId": hash_id}))

    # The slot directory and its colours' volumes, and the lease's mail spool. The stand-in
    # colours write no data and no mail, so the first tenancy's footprint is planted here;
    # the recycle clears it at the same seam the broker's reset does.

    def _slot_dir(self) -> Path:
        return self._work / "slot"

    def _spool_dir(self, lease: str) -> Path:
        return self._work / "spool" / lease

    def _empty_slot(self) -> None:
        shutil.rmtree(self._slot_dir(), ignore_errors=True)
        for volume in COLOUR_VOLUMES:
            (self._slot_dir() / volume).mkdir(parents=True, mode=0o755)

    def _plant_tenancy(self) -> None:
        """The first tenancy's footprint: a site in each colour's volume and one unsent message for its lease."""
        self._empty_slot()
        for volume in COLOUR_VOLUMES:
            data = self._slot_dir() / volume / "data"
            data.mkdir(parents=True, mode=0o755)
            (data / "ghost.db").write_text("the previous tenancy's site")
        spool = self._spool_dir(self._lease)
        spool.mkdir(parents=True, mode=0o755)
        (spool / "unsent.json").write_text(json.dumps({"lease": self._lease, "state": "unsent"}))

    def slot_residue(self) -> tuple[str, ...]:
        root = self._slot_dir()
        found: list[str] = []
        for path in sorted(root.rglob("*")):
            relative = path.relative_to(root).as_posix()
            if relative in COLOUR_VOLUMES:
                continue
            found.append(relative)
        return tuple(found)

    def queued_mail(self, lease: str) -> tuple[str, ...]:
        spool = self._spool_dir(lease)
        if not spool.is_dir():
            return ()
        return tuple(sorted(entry.name for entry in spool.iterdir()))

    def recycle(self) -> Recycled:
        old_lease = self._lease
        old_phc = self._issued_hash
        passphrase = secrets.token_urlsafe(18)
        if self._fault is Fault.HASH_NOT_ROTATED:
            # The broker's discipline broken: a new lease, the old hash.
            self._write_slot(old_phc, LEASE_NEXT, self._hash_id(old_phc))
        else:
            phc = self._hash(passphrase)
            self._write_slot(phc, LEASE_NEXT, self._hash_id(phc))
            self._issued_hash = phc
        self._passphrase = passphrase
        self._lease = LEASE_NEXT
        self._empty_slot()
        if self._fault is Fault.RESIDUE:
            # The wipe that misses one file: a site left in a colour's volume.
            left = self._slot_dir() / COLOUR_VOLUMES[1] / "data"
            left.mkdir(parents=True, mode=0o755)
            (left / "ghost.db").write_text("left behind")
        if self._fault is not Fault.MAIL_KEPT:
            shutil.rmtree(self._spool_dir(old_lease), ignore_errors=True)
        return Recycled(passphrase, LEASE_NEXT)

    def __enter__(self) -> Environment:
        try:
            self._start()
        except BaseException:
            self._dump_logs()
            self.__exit__(None, None, None)
            raise
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        _docker("rm", "-f", self._caddy, self._gate, self._colours, check=False)
        shutil.rmtree(self._work, ignore_errors=True)

    def _dump_logs(self) -> None:
        for name in (self._gate, self._caddy):
            logs = subprocess.run(["docker", "logs", "--tail", "40", name], capture_output=True, text=True, check=False)
            sys.stderr.write(f"--- {name} ---\n{logs.stdout}{logs.stderr}")

    def _start(self) -> None:
        (self._work / "config").mkdir(mode=0o755)
        (self._work / "leases").mkdir(mode=0o755)
        (self._work / "drain").mkdir(mode=0o755)
        self._plant_tenancy()
        key = self._work / "config" / "key"
        key.write_bytes(os.urandom(32))
        os.chmod(key, 0o644)

        # The arrival link's key pair: the public half is the gate's, the private half signs the links.
        public, self._private_key = self._keypair()
        self._arrival_public_key = public  # carried in each slot's entry, see _write_slot
        for directory in ("invite-state", "mail", "edge-log"):
            (self._work / directory).mkdir(mode=0o777)
            os.chmod(self._work / directory, 0o777)

        # The slot as the broker hands it over: the issued passphrase's hash and the first lease.
        issued = self._hash(self._passphrase)
        self._issued_hash = issued
        # Sabotaged: the hash on file is some other passphrase's.
        on_file = self._hash(secrets.token_urlsafe(18)) if self._fault is Fault.WRONG_HASH else issued
        self._write_slot(on_file, self._lease, self._hash_id(on_file))

        caddyfile = self._render_edge()
        if self._fault is Fault.EXEMPT_GHOST:
            caddyfile = exempt_ghost(caddyfile)
        if self._fault is Fault.LANDING_NOT_SERVED:
            caddyfile = unserve_landing(caddyfile)
        caddyfile = with_access_log(caddyfile, "/var/log/edge")
        self._write("Caddyfile", caddyfile)

        proof = self._repo / "scripts" / "demo-edge-proof"
        _docker(
            "run", "-d", "--name", self._colours,
            "-v", f"{proof}:/proof:ro",
            "-v", f"{self._work / 'drain'}:/drain",
            "-p", "127.0.0.1::443",
            image_ref(COLOURS_IMAGE), "node", "/proof/sim.mjs",
        )  # fmt: skip
        _docker(
            "run", "-d", "--name", self._gate, "--network", f"container:{self._colours}",
            "-v", f"{self._work / 'config'}:/etc/demo-gate:ro",
            "-v", f"{self._work / 'leases'}:/run/demo-leases:ro",
            "-e", "GATE_SIGNING_KEY_FILE=/etc/demo-gate/key",
            "-e", "GATE_SLOTS_FILE=/etc/demo-gate/slots.json",
            "-e", "GATE_LEASE_DIR=/run/demo-leases",
            "-e", f"GATE_INVITE_STATE_DIR={GATE_INVITE_STATE}",
            "-e", f"GATE_MAIL_PROOF_DIR={GATE_MAIL_PROOFS}",
            "-v", f"{self._work / 'invite-state'}:{GATE_INVITE_STATE}",
            "-v", f"{self._work / 'mail'}:{GATE_MAIL_PROOFS}:ro",
            "--env-file", str(self._work / "gate.env"),
            self._gate_image,
        )  # fmt: skip
        _docker(
            "run", "-d", "--name", self._caddy, "--network", f"container:{self._colours}",
            "-v", f"{self._work / 'Caddyfile'}:/etc/caddy/Caddyfile:ro",
            "-v", f"{self._work / 'edge-log'}:/var/log/edge",
            image_ref(CADDY_IMAGE),
        )  # fmt: skip

        root = self._work / "root.crt"
        for _ in range(30):
            copied = subprocess.run(
                ["docker", "cp", f"{self._caddy}:/data/caddy/pki/authorities/local/root.crt", str(root)],
                capture_output=True,
                check=False,
            )
            if copied.returncode == 0 and root.exists() and root.stat().st_size > 0:
                break
            time.sleep(1)
        else:
            raise StartError("Caddy produced no local root certificate")

        published = _docker("port", self._colours, "443/tcp").splitlines()[0]
        port = int(published.rsplit(":", 1)[1])
        self._visitor = Visitor(HOST, port, root)
        for _ in range(30):
            try:
                if self._visitor.request("GET", "/").status == 401:
                    return
            except OSError:
                pass
            time.sleep(1)
        raise StartError("the edge never answered the gate's refusal")

    def _render_edge(self) -> str:
        """The Caddyfile the demo host's own renderer makes for one gated slot."""
        golden = json.loads((self._repo / "render-core" / "test" / "golden" / "demo.edge.json").read_text())
        golden["displayHostname"] = HOST
        edge_json = self._work / "edge.json"
        edge_json.write_text(json.dumps(golden))
        rendered = subprocess.run(
            [
                sys.executable,
                str(self._repo / "demo-host" / "provision" / "render_demo_site.py"),
                "--base", BASE,
                "--site", f"{SLOT}={edge_json}",
                "--trial-form", "https://trial-form.example.test/start-form",
                "--tls", "tls internal",
                "--gate-env-out", str(self._work / "gate.env"),
            ],
            capture_output=True,
            text=True,
            check=False,
        )  # fmt: skip
        if rendered.returncode != 0:
            raise StartError(f"the edge renderer failed: {rendered.stderr.strip()}")
        if PLAIN_GLOBALS not in rendered.stdout:
            raise StartError("the rendered Caddyfile has no global admin-off line to add the local options to")
        return rendered.stdout.replace(PLAIN_GLOBALS, LOCAL_GLOBALS, 1)
