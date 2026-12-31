Agents produce more changes than you can comfortably read in a chat, and feedback typed there loses its place. Code Review shows each change as a diff: you accept or reject each hunk, a block of changed lines, and attach comments to exact lines that the agent answers in place.

![Example review: a hunk marked Rejected, and a reviewer's finding under line 26 with resolve buttons](images/diff.light.webp)

A reviewer agent can post findings on the lines they concern, each with a severity. You or an agent can resolve each one as fixed or dismissed. Accepting and rejecting hunks is left to you.

## Walk a large change as a short tour

Guided review groups hunks into ordered steps, each with an explanation from the agent. Accept group or Reject group decides a whole step.

![Example guided step 2 of 3: its explanation, group buttons, and added code below](images/guided.light.webp)

## Send your decisions in one round

Submit round opens a recap of your verdicts and open threads. Undecided hunks never block sending. Send delivers the round through cc, and the agent fixes what you rejected and replies on each thread.

![Example recap titled Send round 1, with hunk counts, threads needing a reply, and a Send button](images/submit.light.webp)

## Review from a phone

On a narrow screen, a step opens full screen, with a back arrow to the list of steps.

![Example guided step on a phone, with group buttons above the added code](images/guided-phone.light.webp)

## What it adds to cc

- A Review page, with an Inbox of open reviews.
- A Show reviews item in project and worktree row menus.
- Tools for agents: open a review, read it, post findings, group hunks, reply and refresh.
- A review-dialog skill that teaches agents to work reviews as author or reviewer.
- A convention for conductors (sessions that coordinate workers), on by default: when you ask for a task to be reviewed in Code Review, the conductor opens a review on the worker's checkout, has reviewers post findings, and holds the merge while blockers remain.

## Good to know

- Needs Node.js 24 or newer on cc's machine, and git 2.17 or newer with standard Unix shell tools wherever a reviewed project lives.
- Reviews are files in your projects folder, under `.code-conductor/plugins/data/code-review`, outside your repositories.
- cc has no sign-in, and neither does this plugin: anyone who can open cc can open and decide reviews as you would.
- Uncommitted reviews let you read work that isn't committed yet, but accepting and rejecting needs a commit.
