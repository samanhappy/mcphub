# Scheduled PR follow-up in Codex

Use a scheduled task in a dedicated MCPHub project chat to follow future pull requests through CI and review. Each run returns to the same chat. A maintainer enabling this task grants standing authorization to repair, commit, and use normal pushes for verified, in-scope fixes on eligible same-repository PR head branches. Apply the repository's [implementation boundaries](issue-tracker.md#implementation-authorization) and [contribution checks](git-and-contribution.md).

The [GitHub coordinator](github-coordination.md#task-identity-and-linked-artifacts) owns follow-up for tracked tasks. The scheduled task can observe those PRs while the assigned worker handles changes. Check the queue in the primary checkout because task assignments also cover PRs linked to tracked issues and persist while a task is waiting.

## Set up the chat

1. Open a chat in the MCPHub project and give it a recognizable name, such as **MCPHub PR follow-up**.
2. Confirm the chat can load the current `ship` skill and can list PRs, read check results and job logs, and read review threads with their resolution status.
3. Send the prompt below in that chat and keep **this chat** as the destination. Record the activation time when creating the task. Review the task and its runs in **Scheduled**. A local project task needs the desktop app running and the project available on disk. GitHub credentials and sandbox permissions apply to each run. [Codex scheduled tasks in a chat](https://learn.chatgpt.com/docs/automations?surface=app#app-schedule-a-task-inside-a-chat)

## Prompt to send in the project chat

> Create a scheduled task in this chat named **MCPHub PR follow-up**. Record its activation time in this chat and run every 15 minutes. Follow open, non-draft pull requests in `samanhappy/mcphub` created after activation. Keep following an eligible PR when its head changes.
>
> I authorize this task by default to repair, commit, and use normal pushes for verified, in-scope CI and review fixes on existing same-repository PR head branches in `samanhappy/mcphub`. Apply the repository's implementation boundaries. Use read-only follow-up for forks, the default branch, protected branches, and PRs already being modified by another automation.
>
> Read `docs/agents/github-coordination.md` on each run. Apply its PR ownership checks, shared automated repair budget, and handoff rules. If the coordinator takes ownership, stop writing and send the handoff with the repair history.
>
> Use the current `ship` skill's **Follow CI and review** workflow for each eligible PR, within this prompt's authorization. Make authorized repairs in an isolated worktree. Recheck pending results and any new SHA on the next run. If the skill cannot be loaded, report the blocker and pause repairs.
>
> Keep the repair history required by the coordination protocol in this chat, together with processed checks and review comments. Limit each PR to one repair push per run.
>
> Keep unchanged runs quiet. Leave CI reruns to the coordinator, and leave merge decisions, public replies, and thread resolution to the maintainer.
