# The platform's footer credit in the bundled themes

Every bundled theme prints the platform's default footer credit, the owner's wording "Published on PublicPress. Powered by Ghost." with PublicPress and Ghost as links, in place of Ghost's own credit line. The credit already carries a "Powered by Ghost" link to ghost.org, so Ghost's own line is removed and the credit shows once. `render-core` names the credit for every tenant in `ghost-settings.json` as `footerCredit` (`segments`, each a `text` and an optional `url`, and `keepGhostCredit: false`; `render-core/src/settings.md`). Ghost has no setting that holds it and a theme cannot read that file, so the image build puts it in the themes.

## What is here

- `platform-footer-credit.hbs`: the partial, one line of markup: a `<span class="platform-footer-credit">` holding each `render-core` segment in order, escaped, a segment with a `url` as `<a href=URL rel="noopener">TEXT</a>`. The wording and the addresses are the owner's; when they change they change here and in `render-core` together, and `test_footer_credit.py` fails if they differ.
- `<theme>.patch`: one patch per bundled theme that puts a `{{> platform-footer-credit}}` call where Ghost's own credit was, and removes that credit. The footers differ, so each theme has its own:
  - `gh-powered-by` themes (London, Ruby, Edition, Digest, Bulletin, Journal): the call replaces the "Powered by Ghost" line.
  - Casper: its one-line credit becomes three lines so the call sits inside the same `gh-powered-by` element.
  - Source: the call replaces the credit inside `gh-footer-copyright`.
  - Headline, Solo, Episode: these showed Ghost's credit only while no custom footer text was set. The copyright line keeps its title and year without Ghost's credit, and the call goes after that condition, so the platform's credit, and so Ghost's link, shows either way. A tenant's custom footer text still replaces the copyright line, as the theme has always allowed, and no longer hides the credit.
  - Starter: the call replaces "Published with Ghost" in `default.hbs` and in `error.hbs`.
- `apply.sh THEMES_DIR`: applies each patch with no fuzz and copies the partial into the theme's `partials/`. It fails when a patch no longer applies, when a patch names a theme that is not there, and when a theme has no patch.

## How it runs

The Dockerfile's themes step runs `apply.sh` on `/var/lib/ghost/content.orig/themes` after `verify.mjs` has checked every pin, so the patches apply to the pinned bytes. Casper and Source are real copies there, fetched and pinned like the others, so they are patched in the same way; Ghost's own copies under `versions/` are never written. `patch` is installed and removed in the same layer, as for the Ghost-core overlays.

The base image's entrypoint copies a theme into a site's content directory only when that theme is not already there. A site whose content volume already holds an older copy would keep it, so the platform's wrapper entrypoint (`docker-entrypoint.branchleft.sh`, `refresh_bundled_themes`) replaces any bundled theme copy that lacks `partials/platform-footer-credit.hbs` before Ghost starts. It runs on every container start, so a site picks up the credit on its next deploy with no per-tenant step. The replaced copy is moved to `theme-backup-pre-footer-credit/` in the content directory, not deleted.

## Adding or bumping a theme

A new bundled theme needs a patch (`<theme>.patch`, made against the pinned theme tree, paths `a/` and `b/`). A bump that moves the footer lines makes the build fail at `apply.sh`; re-derive that theme's patch. Both are checked by `test_footer_credit.py`, which requires each patch to remove one Ghost credit link for each call it adds, and the built image by `themes/image/themes.image.test.mjs`, which renders every theme's home page and error page and requires the platform's credit exactly as `render-core` names it, once, and no other Ghost credit link.
