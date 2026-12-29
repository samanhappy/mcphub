#!/usr/bin/env bash
# Run manually as a repository maintainer. Syncs managed labels' colors and
# descriptions; does not edit individual issues or delete retired labels.
set -euo pipefail

repo=samanhappy/mcphub
sync_label() {
  gh label create "$1" --repo "$repo" --color "$2" --description "$3" --force
}

# Type (zero or one)
sync_label bug d73a4a "Something isn't working"
sync_label enhancement a2eeef "New feature or request"
sync_label documentation 0075ca "Improvements or additions to documentation"

# Priority (zero or one; unlabeled means normal priority)
sync_label priority:p0 b60205 "Critical: immediate maintainer attention"
sync_label priority:p1 d93f0b "High priority"

# Next action (exactly one on a triaged open issue or PR)
sync_label owner:decision 8250df "Maintainer decision, approval, access or closure needed"
sync_label owner:review 8250df "Deliverable awaits maintainer review"
sync_label agent:pending 0969da "Available for agent investigation or authorized implementation"
sync_label agent:in-progress 0969da "Agent has claimed the task and is actively working"
sync_label user:feedback fbca04 "Waiting for external information, response or contribution revision"
sync_label user:verification fbca04 "Waiting for external validation of a delivered fix"
sync_label deferred ededed "Intentionally postponed; no immediate action"

# Exclusion and review-size hints
sync_label ready-for-human 0E8A16 "Requires human implementation; next action belongs to a human contributor"
sync_label effort:quick 0E8A16 "Estimated <= 5 min review: small, low-risk change"
sync_label effort:normal FBCA04 "Estimated 10-20 min review: standard feature or bugfix"
sync_label effort:deep D93F0B "Estimated 30+ min review: large, high-risk, or architectural change"

# Market submission automation (issue template and submit-server-from-issue.yml)
sync_label market:submission 0366d6 "MCP server market submission issue"
sync_label market:create-pr 0e8a16 "Maintainer trigger: generate market catalog PR from submission issue"

# Dependabot-managed labels (dependencies, javascript, github_actions) are left untouched.
