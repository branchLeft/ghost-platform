#!/bin/sh
# branchLeft entrypoint wrapper. Translates the platform's $PORT
# into Ghost's server__port/server__host env vars, then hands off to the
# upstream image's entrypoint, which still has to run first.
# See docker-entrypoint.branchleft.md#port-translation.
set -e

export server__port="${PORT:-2368}"
export server__host="${SERVER_HOST:-0.0.0.0}"

# --- Storage-adapter fail-closed guard --------------------------------------
# Refuses to boot into Ghost's server process unless every storage feature
# (images, media, files) is configured through the scanning decorator over a
# durable wrapped adapter with its required fields set. An unconfigured or
# bare adapter fails silently instead of loudly, which is why this is
# enforced at boot rather than only documented.
# See docker-entrypoint.branchleft.md#storage-adapter-fail-closed-guard.
check_storage_feature() {
    feature="$1"
    eval "adapter=\${storage__${feature}__adapter:-}"

    case "$adapter" in
        "")
            echo "FATAL: storage__${feature}__adapter is not set." >&2
            echo "Ghost defaults to local-disk storage (Local*Storage), which is silently" >&2
            echo "lost whenever the container is replaced, and even a durable adapter set" >&2
            echo "directly (storage__${feature}__adapter=S3Storage) is silently unscanned." >&2
            echo "Set storage__${feature}__adapter=ScanningStorageAdapter plus" >&2
            echo "storage__${feature}__wraps and the storage__${feature}__wrappedConfig__*" >&2
            echo "variables documented in adapters/scanning-storage/README.md for any" >&2
            echo "real deploy." >&2
            echo "" >&2
            echo "The local-development escape hatch (BRANCHLEFT_ALLOW_LOCAL_STORAGE=true)" >&2
            echo "does not waive this -- it only lets storage__${feature}__wraps name a" >&2
            echo "local adapter instead of S3Storage. Every kind still needs the decorator." >&2
            exit 1
            ;;
        ScanningStorageAdapter)
            : # checked below -- the wrapped adapter, not this name, decides durability.
            ;;
        *)
            echo "FATAL: storage__${feature}__adapter=${adapter} is not the scanning" >&2
            echo "decorator. A bare adapter -- durable or not -- is unscanned silently." >&2
            echo "Set storage__${feature}__adapter=ScanningStorageAdapter plus" >&2
            echo "storage__${feature}__wraps and the storage__${feature}__wrappedConfig__*" >&2
            echo "variables documented in adapters/scanning-storage/README.md for any" >&2
            echo "real deploy." >&2
            echo "" >&2
            echo "The local-development escape hatch (BRANCHLEFT_ALLOW_LOCAL_STORAGE=true)" >&2
            echo "does not waive this -- it only lets storage__${feature}__wraps name a" >&2
            echo "local adapter instead of S3Storage. Every kind still needs the decorator." >&2
            exit 1
            ;;
    esac

    eval "wraps=\${storage__${feature}__wraps:-}"

    if [ -z "$wraps" ]; then
        echo "FATAL: storage__${feature}__adapter=ScanningStorageAdapter but" >&2
        echo "storage__${feature}__wraps is not set -- the decorator has no adapter to" >&2
        echo "delegate to. See adapters/scanning-storage/README.md." >&2
        exit 1
    fi

    # Durability layer -- the one thing the local-development escape hatch
    # waives. Never reached for the decorator check above; a decorator
    # missing or misnamed on any feature refuses regardless of this switch.
    if [ "${BRANCHLEFT_ALLOW_LOCAL_STORAGE:-}" != "true" ]; then
        case "$wraps" in
            Local*Storage)
                echo "FATAL: storage__${feature}__wraps=${wraps} is a local-disk adapter." >&2
                echo "Local disk is not durable -- uploaded media is lost" >&2
                echo "silently when the container is next replaced, decorator or not. Set" >&2
                echo "storage__${feature}__wraps=S3Storage plus the" >&2
                echo "storage__${feature}__wrappedConfig__* variables documented in" >&2
                echo "adapters/scanning-storage/README.md for any real deploy." >&2
                echo "" >&2
                echo "Local development / smoke tests only: set" >&2
                echo "BRANCHLEFT_ALLOW_LOCAL_STORAGE=true to bypass this check (the decorator" >&2
                echo "requirement above still applies)." >&2
                exit 1
                ;;
        esac

        # A wrapped adapter missing its required config only trades one
        # silent failure for another. Gated on $wraps, never on $adapter --
        # $adapter is always ScanningStorageAdapter by this point, so gating
        # on it here would silently skip this check for every real config.
        # See docker-entrypoint.branchleft.md#required-field-check-gating.
        if [ "$wraps" = "S3Storage" ]; then
            missing=""
            eval "v=\${storage__${feature}__wrappedConfig__bucket:-}"
            [ -z "$v" ] && missing="${missing} storage__${feature}__wrappedConfig__bucket"
            eval "v=\${storage__${feature}__wrappedConfig__staticFileURLPrefix:-}"
            [ -z "$v" ] && missing="${missing} storage__${feature}__wrappedConfig__staticFileURLPrefix"
            eval "v=\${storage__${feature}__wrappedConfig__cdnUrl:-}"
            [ -z "$v" ] && missing="${missing} storage__${feature}__wrappedConfig__cdnUrl"
            eval "v=\${storage__${feature}__wrappedConfig__multipartUploadThresholdBytes:-}"
            [ -z "$v" ] && missing="${missing} storage__${feature}__wrappedConfig__multipartUploadThresholdBytes"
            eval "v=\${storage__${feature}__wrappedConfig__multipartChunkSizeBytes:-}"
            [ -z "$v" ] && missing="${missing} storage__${feature}__wrappedConfig__multipartChunkSizeBytes"

            if [ -n "$missing" ]; then
                echo "FATAL: storage__${feature}__wraps=S3Storage but required config is missing:" >&2
                for var_name in $missing; do
                    echo "  - $var_name" >&2
                done
                echo "See adapters/scanning-storage/README.md's environment variable table" >&2
                echo "for what each one means." >&2
                exit 1
            fi
        fi
    fi
}

# --- Bundled-theme refresh --------------------------------------------------
# The upstream entrypoint seeds a bundled theme into the content volume only
# when that theme directory is absent, so a site whose volume already holds an
# older copy keeps it and shows no platform footer credit
# (themes/footer-credit/README.md). Replace such a copy with the image's own,
# which is the copy a new site is seeded with. A copy whose credit partial is
# already the image's own (same bytes) is left alone; a copy with no partial, or
# with an older partial (the old footer wording), is replaced when it matches a
# shipped tree. A theme the image does not bundle is never touched. A copy is replaced only while its files match a tree a shipped image
# installed (themes/shipped-trees.txt, written into the image as
# bundled-theme-pins.txt, one "name sha256" line per tree): a copy the tenant has
# changed matches none and is left as it is.
# The new copy is staged beside the old one and renamed into place, so a failed
# copy never leaves a half-written live theme, and the replaced copy is moved
# aside into the content directory, not deleted. A failure prints a warning and
# leaves the old theme live; it never stops Ghost from starting.
# See docker-entrypoint.branchleft.md#bundled-theme-refresh.

# sha256 of a file, as hex. Fails (non-zero) when the file cannot be read, so a
# partly readable tree never hashes as if it were whole.
sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        out=$(sha256sum "$1") || return 1
    else
        out=$(shasum -a 256 "$1") || return 1
    fi
    printf '%s\n' "${out%% *}"
}

# The content hash themes/lib/treehash.mjs computes, in POSIX sh: sha256 of the
# sorted "<sha256 of file>  <path>" lines (a symlink as "link:<target>  <path>").
# Returns non-zero when any part of the tree cannot be listed or read, so the
# caller leaves the copy alone instead of comparing a partial hash.
tree_sha256() {
    root=$1
    rels=$(cd "$root" && find . \( -type f -o -type l \)) || return 1
    rels=$(printf '%s\n' "$rels" | sed 's|^\./||' | LC_ALL=C sort) || return 1
    lines=$(printf '%s\n' "$rels" | while IFS= read -r rel; do
        if [ -L "$root/$rel" ]; then
            printf 'link:%s  %s\n' "$(readlink "$root/$rel")" "$rel" || exit 1
        else
            digest=$(sha256_of "$root/$rel") || exit 1
            printf '%s  %s\n' "$digest" "$rel"
        fi
    done) || return 1
    if command -v sha256sum >/dev/null 2>&1; then
        printf '%s\n' "$lines" | sha256sum | cut -d' ' -f1
    else
        printf '%s\n' "$lines" | shasum -a 256 | cut -d' ' -f1
    fi
}

# Puts the image's copy of one bundled theme in place of target. The copy is staged
# beside target and renamed into place; the old entry (a copy or a link) moves to the
# backup folder, never deleted. A failure warns and leaves the old entry live, and
# returns 0 so the caller goes on to the next theme. $site_themes and $backup come
# from refresh_bundled_themes.
install_theme() {
    src=$1
    target=$2
    name=$3
    why=$4
    owner=""
    if [ "$(id -u)" = '0' ]; then
        if ! owner=$(stat -c '%u:%g' "$target"); then
            echo "WARNING: could not read the owner of bundled theme $name; it is left as it is" >&2
            return 0
        fi
    fi
    # The staging folder is made by mktemp -d beside the target, so two starts of one
    # volume never share a name (a shared $$ can match in containers).
    staged=$(mktemp -d "$site_themes/.$name.refresh.XXXXXX") || {
        echo "WARNING: could not stage bundled theme $name; the previous copy stays live" >&2
        return 0
    }
    if ! { cp -RL "$src" "$staged/$name" && { [ -z "$owner" ] || chown -R "$owner" "$staged/$name"; }; }; then
        rm -rf "$staged"
        echo "WARNING: could not copy bundled theme $name; the previous copy stays live" >&2
        return 0
    fi
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
    dest="$backup/$name.$stamp"
    n=0
    while [ -e "$dest" ] || [ -L "$dest" ]; do
        n=$((n + 1))
        dest="$backup/$name.$stamp.$n"
    done
    if [ ! -e "$target" ] && [ ! -L "$target" ]; then
        rm -rf "$staged"
        echo "WARNING: bundled theme $name was changed by another start; its result is left as it is" >&2
        return 0
    fi
    if ! mkdir -p "$backup" || ! mv "$target" "$dest"; then
        rm -rf "$staged"
        echo "WARNING: could not move the previous $name theme aside; it stays live" >&2
        return 0
    fi
    # The name is free only now. If another start has taken it, this start leaves that
    # result alone: a copy is never moved into an existing folder or through a link.
    if [ -e "$target" ] || [ -L "$target" ]; then
        rm -rf "$staged"
        echo "WARNING: another start put bundled theme $name in place first; its result is left as it is, and the previous copy is in $backup" >&2
        return 0
    fi
    # Not closed: a start that creates a folder at $target in the instant between the
    # check above and this mv would receive the copy inside it. Only mv -T closes that,
    # and whether the base image's busybox mv has -T is not confirmed here, so mv -T is
    # not used.
    if ! mv "$staged/$name" "$target"; then
        if [ ! -e "$target" ] && [ ! -L "$target" ]; then
            mv "$dest" "$target" 2>/dev/null || true
        fi
        rm -rf "$staged"
        echo "WARNING: could not put bundled theme $name in place; the previous copy stays live" >&2
        return 0
    fi
    rm -rf "$staged"
    echo "refreshed bundled theme $name ($why; previous copy kept in $backup)" >&2
    return 0
}

refresh_bundled_themes() {
    content="${GHOST_CONTENT:-/var/lib/ghost/content}"
    install_dir="${GHOST_INSTALL:-/var/lib/ghost}"
    seed_themes="$install_dir/content.orig/themes"
    pins="$install_dir/bundled-theme-pins.txt"
    site_themes="$content/themes"
    backup="$content/theme-backup-pre-footer-credit"
    partial="partials/platform-footer-credit.hbs"

    [ -d "$seed_themes" ] || return 0
    ghost_versions=$(readlink -f "$install_dir/versions") || ghost_versions="$install_dir/versions"
    for src in "$seed_themes"/*; do
        [ -d "$src" ] || continue
        name=$(basename "$src")
        target="$site_themes/$name"
        # A link into Ghost's own folder (the base image's own theme, which a
        # volume seeded by an earlier image holds) is replaced by the image's real
        # copy. A link the site owner made to anywhere else is theirs: left alone.
        if [ -L "$target" ]; then
            resolved=$(readlink -f "$target") || continue
            [ -e "$src/$partial" ] || continue
            case "$resolved" in
                "$ghost_versions"/*) install_theme "$src" "$target" "$name" "replaced a link into Ghost's own $name" ;;
            esac
            continue
        fi
        # An absent theme is seeded by the upstream entrypoint itself.
        [ -d "$target" ] || continue
        # Never replace a copy with one that lacks the credit.
        [ -f "$src/$partial" ] || continue
        # Only a regular file is read here. A symlink (to anything, a FIFO or a
        # device included) or any other non-file partial is left alone, so a start
        # can never block hashing it.
        if [ -L "$target/$partial" ] || { [ -e "$target/$partial" ] && [ ! -f "$target/$partial" ]; }; then
            continue
        fi
        # A copy whose partial is already the image's own is current. Any other
        # partial (absent, or an older wording) is refreshed below, if it is shipped.
        if [ -f "$target/$partial" ]; then
            current=$(sha256_of "$src/$partial") || current=""
            have=$(sha256_of "$target/$partial") || have=""
            [ -n "$current" ] && [ "$current" = "$have" ] && continue
        fi

        # Only a copy as a shipped image installed it is replaced: its files must
        # hash to one of the listed trees for this theme. Anything else is the
        # tenant's own, and is left alone.
        # A failure here warns and leaves the theme alone: Ghost still starts.
        if ! digest=$(tree_sha256 "$target"); then
            echo "WARNING: could not hash bundled theme $name; it is left as it is" >&2
            continue
        fi
        # A customised copy matches no shipped tree and is left alone without a
        # word: this runs on every start, so it logs only what it changes.
        if ! awk -v n="$name" -v h="$digest" '$1 == n && $2 == h { found = 1 } END { exit !found }' "$pins" 2>/dev/null; then
            continue
        fi

        install_theme "$src" "$target" "$name" "replaced a stale shipped copy"
    done
    return 0
}

case "$*" in
    "node current/index.js"|"node "*"current/index.js"*)
        check_storage_feature images
        check_storage_feature media
        check_storage_feature files
        refresh_bundled_themes || echo "WARNING: the bundled-theme refresh failed; Ghost starts with the themes as they are" >&2
        ;;
esac

exec docker-entrypoint.sh "$@"
