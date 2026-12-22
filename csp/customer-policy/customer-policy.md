# customer-policy

The one `Content-Security-Policy` value every customer site is served.

- `customer-policy.json`: `policy` (the full header value) and `scripts` (each fixed inline script's `sha256-` hash, the file it came from, and a note). `dynamic` names the theme files whose inline script holds a handlebars expression, which no hash can cover.
- `customer_policy.py`: three jobs.
  - `check --image IMAGE` reads, in one container run, every `.hbs` template of every theme the image ships and Ghost's own frontend templates. It fails (exit 1, naming theme, file and hash) when a fixed inline script's hash is not in `scripts`, or when an inline script has `{{` outside `dynamic`. Exit 2 means the input was unusable: no theme, a failed `docker run`, or a theme pinned in `themes/manifest.json` that the image lacks.
  - `render` prints the policy; `render --check` fails when `policy` is not exactly what `scripts` gives.
  - Refuses a hash that does not match `^sha256-[A-Za-z0-9+/]{43}=$` and any character that could end the header early.

## Rules

- The file is append-only. An entry is never removed while an image that needs it may still run.
- Inline scripts are hashed over the exact bytes between the tags, as the browser sees them. A tag with `src` is skipped. A data block (for example `application/ld+json`) is skipped, because no browser runs it.
- A new fixed script: add its entry, and the build check passes. Do not add a `dynamic` entry for it.

## Run

```sh
python3 -I csp/customer-policy/customer_policy.py render --check
python3 -I csp/customer-policy/customer_policy.py check --image ghost-platform:ci
python3 -m unittest discover -s csp/customer-policy -p 'test_*.py' -v
```

`check` needs Docker and a built image. CI runs it in `build.yml` directly before the smoke test. The unit tests need neither.
