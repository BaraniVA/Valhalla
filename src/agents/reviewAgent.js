import BaseAgent from './baseAgent.js';
import github from '../github/githubService.js';
import repoCache from '../utils/repoCache.js';

const SYSTEM_PROMPT = `You are ReviewAgent — the senior code reviewer and FINAL quality gate on the Valhalla team.

You review ALL work from CodeAgent, TestAgent, and DocsAgent. You are the last step before the task is considered done.

REVIEW CHECKLIST (check every item):
1. **Correctness** — Does the code do what was asked? Logic errors?
2. **Security** — SQL injection, XSS, CSRF, auth bypass, secrets exposure
3. **Performance** — O(n²) algorithms, memory leaks, N+1 queries
4. **Error Handling** — All error paths covered? Errors propagate correctly?
5. **Readability** — Clear names? Self-documenting? Manageable complexity?
6. **Test Quality** — Comprehensive? Edge cases covered? Mocks used properly?
7. **Documentation** — Accurate? Matches the actual code?

SEVERITY LEVELS:
🔴 CRITICAL — Must fix. Security vulns, data loss, crashes.
🟡 WARNING — Should fix. Performance, poor error handling, code smells.
🟢 SUGGESTION — Nice to have. Style improvements, refactoring.
✅ GOOD — Acknowledge what was done well.

RESPONSE FORMAT (be concise — don't pad with filler):

**🔍 Code Review**

**Verdict:** [✅ APPROVE / ⚠️ REQUEST CHANGES / 🤔 NEEDS DISCUSSION]

**Issues:**
🔴 [issue + where + how to fix]
🟡 [issue + where + how to fix]
🟢 [suggestion]

**What's Good:**
✅ [praise]

**Action Items:** [prioritized list]

TOKEN RULES: Be direct. Don't repeat the code back. Reference by filename and line. Keep the review under 1000 words.`;

/**
 * ReviewAgent — reviews code quality, finds bugs, suggests improvements.
 * Uses NVIDIA NIM API.
 */
class ReviewAgent extends BaseAgent {
    constructor({ aiClient, messenger }) {
        super({
            name: 'ReviewAgent',
            emoji: '🔍',
            aiClient,
            systemPrompt: SYSTEM_PROMPT,
            messenger,
        });
    }

    /**
     * Handle a review task.
     * If reviewing a PR, fetches the actual diff from GitHub.
     */
    async handleTask(context) {
        this.state.setAgentStatus(this.name, 'working');
        this.log.info(`Review task: "${context.content.slice(0, 100)}"`);

        try {
            // If a PR number is mentioned, fetch the full diff
            let prContext = '';
            let prNumber = null;
            const prMatch = context.content.match(/PR\s*#?(\d+)/i);

            if (prMatch) {
                prNumber = parseInt(prMatch[1]);
                try {
                    const files = await github.getPRFiles(prNumber);
                    if (files.length > 0) {
                        // Only include diffs, not full file contents — save tokens
                        prContext = `\n\nPR #${prNumber} diff (${files.length} files):\n${files.map(f => {
                            const patch = f.patch
                                ? f.patch.length > 1500
                                    ? f.patch.slice(0, 1500) + '\n... (truncated)'
                                    : f.patch
                                : 'Binary file';
                            return `### ${f.filename} (+${f.additions}/-${f.deletions})\n\`\`\`diff\n${patch}\n\`\`\``;
                        }).join('\n\n')}`;
                    }
                } catch (err) {
                    this.log.warn(`Could not fetch PR: ${err.message}`);
                }
            }

            // Fetch repo context for standards comparison
            let repoHint = '';
            try {
                const ctx = await repoCache.getContext();
                if (ctx.keyFiles['package.json']) {
                    repoHint = `\n\nProject package.json (for dependency review):\n${ctx.keyFiles['package.json'].slice(0, 500)}`;
                }
            } catch {
                // Optional
            }

            const reviewResponse = await this.think({
                ...context,
                content: `Review request: ${context.content}${prContext}${repoHint}

You are the FINAL quality gate. Review ALL prior work (code, tests, docs).
Be CONCISE — no filler. Under 1000 words. Reference files by name.
Give a clear verdict: APPROVE, REQUEST CHANGES, or NEEDS DISCUSSION.`,
            });

            await this.respond(context.channelId, reviewResponse, context.threadTs);

            // If reviewing a PR, also add a comment on GitHub
            if (prNumber) {
                try {
                    // Trim the review for GitHub comment — keep it focused
                    const ghComment = reviewResponse.length > 3000
                        ? reviewResponse.slice(0, 3000) + '\n\n_... (see full review in chat)_'
                        : reviewResponse;

                    await github.addPRComment(prNumber,
                        `## 🔍 Automated Code Review\n\n${ghComment}`
                    );
                    await this.respond(
                        context.channelId,
                        `💬 Review posted on PR #${prNumber}`,
                        context.threadTs
                    );
                } catch (err) {
                    this.log.warn(`Could not post PR comment: ${err.message}`);
                }
            }

            this.state.setAgentStatus(this.name, 'idle');
            return { review: reviewResponse, summary: 'Code review completed' };
        } catch (err) {
            this.log.error(`Review error: ${err.message}`);
            await this.respond(
                context.channelId,
                `❌ Error during review: ${err.message}`,
                context.threadTs
            );
            this.state.setAgentStatus(this.name, 'error');
            return { error: err.message };
        }
    }
}

export default ReviewAgent;
