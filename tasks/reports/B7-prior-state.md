# B7 prior state

Recorded before the B7r rebuild. Main was `458052a15bee`. These worktrees and branches were not removed.

Every worktree was clean (`git status --short` printed nothing) and `git log --oneline main..HEAD` printed nothing. Each HEAD is `05496c8`, which main already contains, so none of these branches have a commit that main lacks.

| Worktree | Branch | status --short | main..HEAD |
|---|---|---|---|
| `/Users/abcd/Documents/Zoom/wt/B7-T-101` | `task/T-101-native-audio-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-102` | `task/T-102-native-display-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-103` | `task/T-103-native-connectivity-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-104` | `task/T-104-native-power-diagnostics-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-105` | `task/T-105-native-apps-windows-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-121` | `task/T-121-dev-env-runtimes-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-122` | `task/T-122-git-gh-secret-scan-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-123` | `task/T-123-test-parsers-ports-http-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-124` | `task/T-124-docker-cloud-cli-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-125` | `task/T-125-ide-refactor-codex-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-130` | `task/T-130-utilities-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-131` | `task/T-131-specialist-agents-b7` | empty | empty |
| `/Users/abcd/Documents/Zoom/wt/B7-T-132` | `task/T-132-phase1-golden-suites-b7` | empty | empty |

The B7r worktrees are separate. Do not reuse or delete the directories above.
