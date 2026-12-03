# projectGuard.ts

## Fails a preview that is pointed at the mail project

hcloud has no fine-grained IAM: a token has full power over everything in
its project, and no API endpoint tells a caller which project it is
holding. This guard therefore checks a sentinel rather than an identity:
it rules the mail project *out* by what is visible in it, and cannot rule
the estate project *in* — an empty project passes whether it is the
estate's or the lab's.

One-directional, deliberately. The mistake in this direction is silent:
this stack's state is empty before its first apply, so a mail-project
token plans a clean create of both hosts *inside the mail project* and
every create succeeds. The reverse mistake is loud and needs no guard —
the mail stack's state names its host by id, so an estate token plans a
replacement, which no operator confirms by accident.

## Refuses every other estate project, not only mail

The estate stack refuses a token that can see a server or a `project-marker-<name>`
firewall belonging to any of the other six Hetzner projects, using `projects.ts`. That
table is a copy of shared-infra's `hetzner/projects.ts`; `projects.test.ts` pins it, so
a change to either copy must change the pinned table in the same review. The copy is
held equal across repos by review, not by a test that can read the other repo.

The estate project's own marker is not required, since this stack's state names its
hosts. The marker is read so that a tenants or demos marker in view refuses the preview.
