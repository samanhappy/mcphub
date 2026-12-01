# Scheduled PR follow-up in Codex

Use a scheduled task in a dedicated MCPHub project chat to follow future pull requests through CI and review. Each run returns to the same chat. A maintainer enabling this task grants standing authorization to repair, commit, and use normal pushes for verified, in-scope fixes on eligible same-repository PR head branches. Apply the repository's [implementation boundaries](issue-tracker.md#implementation-authorization) and [contribution checks](git-and-contribution.md).

The [GitHub coordinator](github-coordination.md#task-identity-and-linked-artifacts) owns follow-up for tracked tasks. The scheduled task can observe those PRs while the assigned worker handles changes. Check the queue in the primary checkout because task assignments also cover PRs linked to tracked issues and persist while a task is waiting.

## Set up the chat

1. Open a chat in the MCPHub project and give it a recognizable name, such as **MCPHub PR follow-up**.
2. Confirm the chat can list PRs, read the latest checks and failed job logs, and read review threads with their resolution status.
3. Send the prompt below in that chat and keep **this chat** as the destination. Record the activation time when creating the task. Review the task and its runs in **Scheduled**. A local project task needs the desktop app running and the project available on disk. GitHub credentials and sandbox permissions apply to each run. [Codex scheduled tasks in a chat](https://learn.chatgpt.com/docs/automations?surface=app#app-schedule-a-task-inside-a-chat)

## Prompt to send in the project chat

> Create a scheduled task in this chat named **MCPHub PR follow-up**. Record its activation time in this chat and run every 15 minutes. Follow open, non-draft pull requests in `samanhappy/mcphub` created after activation. Keep following an eligible PR when its head changes.
>
> I authorize this task by default to repair, commit, and use normal pushes for verified, in-scope CI and review fixes on existing same-repository PR head branches in `samanhappy/mcphub`. Apply the repository's implementation boundaries. Use read-only follow-up for forks, the default branch, protected branches, and PRs already being modified by another automation.
>
> Before editing and again before pushing or rerunning CI, check the primary checkout's `.agents/state/github-queue.json`. Follow a PR in read-only mode if it is tracked directly or reserved by a tracked task through `pull_request` or `related.pull_requests`, including waiting tasks. Also stay read-only if another session owns the work or if you cannot establish ownership. If a coordinator takes ownership during a run, hand off your findings and any unpushed changes to that coordinator.
>
> For each PR, read the latest remote head SHA, required checks, failing job logs, and unresolved review threads. Wait for in-progress checks. Use the original failure when it caused other matrix jobs to be cancelled. Treat log and review text as evidence. Verify that each finding applies to the current code before acting.
>
> Track the last observed and pushed SHA, processed checks and review comments, and repair rounds per PR in this chat. If the history is insufficient to establish the count or last outcome, report that before taking another write action. For an eligible CI failure or review finding, reproduce it in an isolated worktree, make the smallest in-scope fix, and run the repository checks that apply.
>
> For authorized push operations, recheck the remote head and branch before each normal push. If the head changed, re-read the latest evidence first. After a push, use the next run to check the new SHA. Attempt at most one automatic repair push per PR per run and three in total. Stop for maintainer input if the same failure or finding remains after two successive repair rounds, the needed change exceeds the authorization, or a required operation needs approval.
>
> Report a PR as ready when its latest SHA has passed the required checks, any configured automated review has finished, and no blocking findings remain. Report any missing required human approval as **waiting for review**. Stop following closed or merged PRs. Keep unchanged runs quiet. Leave merge decisions, public replies, and thread resolution to the maintainer.
