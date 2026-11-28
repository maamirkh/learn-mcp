# Step 00: Readiness Check, my results

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | 24.19 |
| npm | Installed |
| Git | Installed |
| Wrangler | Installed |

## Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | In progress | I've forked and cloned the repo. I still need to review the diff, then commit, tag and push this NOTES.md myself in GitHub Desktop. |
| 2. The terminal | Passed | STOCKROOM_ENV printed "dev" in the original PowerShell window and was empty in a new window. |
| 3. Reading TypeScript | Passed | The invalid quantity 2.5 fails validation, `await` waits for `fetch`, and an HTTP 404 returns an error message. |
| 4. HTTP, JSON and APIs | Passed | The GitHub API returned 200, a content type of `application/json` and a `default_branch` of `main`. A missing repo returns 404. |
| 5. SQL basics | Passed | The query returns `Karachi Foods \| 500`. `customers.id` is the primary key and `orders.customer_id` is a foreign key. |
| 6. Keeping secrets safe | Passed | Git ignores `.dev.vars` but allows `.dev.vars.example`, and deployed secrets are set with Wrangler. |
| 7. Working with Claude in a Claude project | Passed | The build-mcp-server skill is available, and Claude confirmed that the server needs to be remote over HTTP. I review, commit and push myself. |
