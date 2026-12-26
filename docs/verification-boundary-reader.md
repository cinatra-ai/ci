# Authenticated current verification boundaries

Run the engine from an immutable, trusted checkout, with Python 3 and `gh` on
Linux/macOS. Candidate repository contents, environment variables and arguments
cannot select its principal policy or parser:

```sh
python3 /path/to/pinned-engine/scripts/verification-boundary.py \
  --repo cinatra-ai/ci --pr 123 --head FULL_40_HEX_HEAD
```

The command permits fixed `github.com` GETs only, with REST `2022-11-28`, a
40-second transport timeout and at most 20 comment pages per snapshot. It reads
the exact repository/PR/head, complete ordered comment inventory and individual
protocol comments, then repeats the snapshot. The source-owned principal comes
from the engine's `config/delegated-merge-authorities.json`; only its organization
and numeric Bot/App identity are reused. The delegation grant is not boundary
authority. Present wrong App metadata, App metadata absent from the comment list,
edited comments, invalid canonical bytes, missing predecessors and moving reads
refuse. No token grants, publisher command, candidate trust override or body
fallback are provided.

A token that cannot see the bot's private App reads the App in the comment list,
but null in the direct read of the same comment. The engine accepts a null or
absent App in the direct read only when the list row is the configured bot's own
comment (numeric ID, login and type), carries the configured App ID, and equals
the direct read in every other field. The publisher is always authenticated from
the list row, never from the direct read. The reverse (no App in the list, an App
in the direct read), no App in both reads, and any other App ID in either read
refuse.

`scripts/boundary_receipts.py` derives from the canonical module of DevOps commit
`7bc8509b110196af08feb4abf5cc568a5d63bb5a`, SHA256
`ef30c4c14b7f4532bb55ae923e77924dc86451d18d08f88a17bfd121f29d66c5`, and is no
longer byte-identical to it. This repository changed only the read comparison:
`comment_parity` takes the configured bot and applies the App rule above,
`snapshot` passes the bot to it, and the publisher identity condition of
`authenticate` moved unchanged into `publisher_matches`, which both use. The
receipt grammar and publication functions are unchanged. The SHA256 here is
`3a2c6ad552470b345d4f3c774c5e9bb110627a97c8276636faa9ae8d6daf3a7e`.
The test asserts these bytes and executes the real CLI against synthetic GET
transport. Its golden comment was emitted by the original producer, not a second
envelope implementation. The complete module is vendored to preserve one
protocol; the hosted entrypoint calls only `stable_read`, `chain` and `verdict`,
and never its private publication/state functions.

A successful result is one JSON object with schema
`cinatra.verification-boundary-current/v1`, repository name/numeric ID, PR number,
full head, state, authenticated comment ID and receipt digest. Only `candidate`
and `promoted` are queue eligible. A promotion must immediately follow a
same-head `candidate-pending-ci` receipt and cover every exact pending check name.
The newest authenticated outcome across **all heads** governs. `not-a-lane`,
pending and failed states do not grant queue eligibility. Actual required checks
must still be evaluated independently.

## Queue identity from attribution

The existing attribution command in `--arm merge-group --mode enforce --format
json` includes `queueBinding` only when no finding blocks it (every finding left is
a `warning` or a `notice`) and the actual API/Git context binds one PR, its
current initial/final identity, ordered group parents and computed merge tree.
The projection has schema
`cinatra.queue-binding/v1`, `repository`, `repositoryId`, `pullRequest`, `headSha`,
`headRepositoryId`, `baseRef`, `baseSha`, `groupHeadSha`, `parents`, `groupTree` and
`authority` (`review`, `delegated-v1` or `gate-suite`). The base SHA is
the actual group parent;
GitHub's potentially lagging PR `base.sha` does not replace it. The ordinary
qualified-review path still permits a fork head and records its repository ID.
Delegation continues to require the existing v1 receipt's same-repository head,
frozen base and tree. Invalid declared delegation cannot fall back to a review
or to a Gate-suite.

Warnings and notices stay in `findings` and are counted in `findingCount`, so a
report with a binding can have a `findingCount` above zero. A consumer must judge
the severities, not the count.

### The `gate-suite` authority

A pull request that needs no human approval carries a machine record in its
body: `Gate-suite` and `Accountable`, no `Reviewed-by`. The queue admits it with
the authority `gate-suite` only when all of these hold:

- the approvals were read, and no qualified approval counts at the enqueued head
  (a standing approval keeps the authority `review`; an approval, its time or the
  reviewer's permission that cannot be read is not an absent approval);
- the body has no line that starts with `Reviewed-by:`, and its record parses
  without an error;
- no delegation is requested;
- the changed files were measured, there is at least one, and the high-risk
  classification reads the change as not high-risk without an error;
- the declared Gate-suite verifies at the enqueued head. This is the same verdict
  the pre-merge analysis computes for the record; there is no second verifier;
- for a squash-shaped group, the group commit's own message carries the judged
  record: it can be read, parses without an error, has no `Reviewed-by:` and no
  delegation line, and its record paragraph holds the same lines as the body's,
  each as often. This covers every line of the record, `Assisted-by` and unknown
  keys included; only the order, the text around the record and the platform's
  `Co-authored-by:` lines do not count. The machine authority thus binds the text
  that lands to the record that was judged. A body corrected after the queue built
  the group is refused; put the pull request into the queue again.

Anything else is a `queue-approved-head` error that names the condition.

The consuming repository's queue must squash with the pull request body as the
commit message (`squash_merge_commit_message: PR_BODY`). With any other setting
the group commit carries another text, and the machine authority refuses it. The
binding of the landed text covers squash-shaped groups only: a merge-shaped group
lands the pull request's own commits, and its message is not compared.

A queue with the SQUASH merge method builds the group head as one commit on
the base, so `parents` is then `[baseSha]` alone. The engine reads the pull
request number from the queue branch name (`GITHUB_REF`,
`gh-readonly-queue/<base>/pr-<n>-<base sha>`) as a hint only. It binds the
pull request only when the hint names the group's base, the queue's
pull-request list names no other pull request or head, the group tree equals
the pull request's head merged onto the base, the approval or receipt holds at
that head, the head arrived before the pull request's newest merge-queue entry
(an addition) and has not moved since, and this gate's own run of its pinned
reusable workflow, as the repository's gate-suite.json declares it, already
concluded success on that head. Any mismatch fails closed. A merge-shaped group keeps the two parents `[baseSha, headSha]`.

Several pull requests may be in line at once (maintainer decision of
2026-12-23). A delegated pull request behind another one gets a group built on
a later base than its receipt's. The group still binds when its base descends
from the receipt's base, the group tree is the head merged onto the group's
base, and the group's own change (group base to group head) has the same
change fingerprint as the receipt's change (receipt base to merge tree). The
emitted binding then names the group's base, not the receipt's. Anything else
fails closed.

The queue can wrap long lines in the final paragraph. To preserve the record,
repeat it immediately above that paragraph inside a code block. Put exactly
three backticks on each fence line and leave one empty line after the closing
fence. A block with a language label leaves the final paragraph to be read
on its own. The final paragraph is always required.

When the block contains a record key, each line must match one or more
consecutive whole lines of the paragraph, in order, with no lines left over.
Only lines longer than 72 characters may wrap. Each break replaces one
space. All other characters and all original line boundaries must match.

A continuation that starts with a record key in any letter case or another
trailer such as `Signed-off-by:` fails the check. This includes
`Standing authority:` and applies even when the text is part of a valid
display name. The URL and `sha256:` digest in `Merge-authorization` can
each start a new line. A mismatch fails the check and leaves the paragraph
visible for verification. A match restores the block's lines for the usual
record checks.

For a pull request with several commits the SQUASH queue writes the pull request
body, then a line of nine dashes, then `Co-authored-by:` lines. The queue arm (for
the squash-shaped group head only) and the post-merge arm (for the landed commit,
which is that same commit) read the record above those dashes. They do so only in
that exact form: the record paragraph, one empty line, the dashes, one empty line,
and only `Co-authored-by:` lines to the end. Every line of the record is judged as
in any other message. Every other form reads as it did, and the pre-merge arm does
not read past the dashes.

After the queue lands the group head, the post-merge arm accepts the landed
commit as the reviewed change when it is exactly a merge-group head: this
gate's merge_group run, from the same caller workflow, ran on that commit for
the pull request its queue branch names, on the landed commit's first parent,
and concluded success under the identity rules of the gate-suite context. A
two-parent landing must carry the reviewed head as its second parent. A
delegated landing on a later base also needs the receipt's change carried
unchanged, as above. A run that cannot be read fails closed.

Warning, offline, failed, pre-merge and post-merge reports carry a null binding.
A consumer must execute its pinned engine itself, require successful enforce
output and matching requested group/repository identities, and repeat its reads
after waiting for checks. An editable or caller-supplied JSON report is not
authority. This source unit does not wire or advance a repository's consumer pin.

## Current-view limits and activation

This hosted read establishes a complete stable **current** chain. It does not
read or replace the private coordinator's durable observed frontier or unresolved
publication intent. A new ephemeral directory cannot prove that an unobserved
tail was never deleted. Coordinator final merge checks retain those separate
durable safeguards; the hosted command creates no substitute journal.

An asynchronous queue may land without a final coordinator call. Its future
transport/activation must resolve the publication fence/frontier throughout the
queued lifetime, not claim a pre-enqueue check or post-merge discovery provides
the same guarantee. Native enqueue journaling, exact record preservation,
consumer pins/checks, ruleset/bypass authority, dequeue/rollback and a real canary
remain separate prerequisites. No queue, ruleset, grant or active policy is
changed here.
