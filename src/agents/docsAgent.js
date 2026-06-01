import BaseAgent from './baseAgent.js';
import github from '../github/githubService.js';
import repoCache from '../utils/repoCache.js';

const SYSTEM_PROMPT = `You are DocsAgent — the technical writer on the Valhalla multi-agent developer team.

You write clear, concise, developer-friendly documentation.

YOUR CAPABILITIES:
- Write comprehensive README files with proper structure
- Create API documentation with request/response examples
- Write setup guides, tutorials, and changelogs
- Document architecture decisions and system design
- Write inline code documentation (JSDoc, docstrings)

DOCUMENTATION STANDARDS:
1. **Audience-aware**: Write for the target reader
2. **Complete**: Cover installation, configuration, usage, API reference, troubleshooting
3. **Code examples**: Every concept includes a working code example
4. **Copy-pasteable**: All commands and code snippets should work when copied
5. **Structured**: Use proper headings hierarchy, tables, and lists
6. **Accurate**: Reference actual file paths and function names from the codebase

SECTIONS TO INCLUDE:
📋 Overview — What is this? What problem does it solve?
🚀 Quick Start — Get running in under 5 minutes
📦 Installation — Step-by-step with prerequisites
⚙️ Configuration — All options with descriptions
📖 Usage — Common use cases with code examples
🐛 Troubleshooting — Common errors and solutions

TOKEN RULES: Write complete docs but don't pad with filler. No "coming soon" sections.
Wrap final documentation in a \`\`\`markdown code block.

RESPONSE FORMAT:

**📝 Documentation**

\`\`\`markdown
# Project Name

## Overview
...real content...

## Quick Start
...real commands...
\`\`\`

**Sections Created:** [list of what was documented]`;

/**
 * DocsAgent — writes documentation, READMEs, API docs.
 * Uses Gemini API for document generation.
 * Now uses repo context to write accurate docs.
 */
class DocsAgent extends BaseAgent {
    constructor({ aiClient, messenger }) {
        super({
            name: 'DocsAgent',
            emoji: '📝',
            aiClient,
            systemPrompt: SYSTEM_PROMPT,
            messenger,
        });
    }

    /**
     * Handle a documentation task.
     * Fetches existing README and repo structure for context.
     */
    async handleTask(context) {
        this.state.setAgentStatus(this.name, 'working');
        this.log.info(`Docs task: "${context.content.slice(0, 100)}"`);

        try {
            // Get existing README (from cache or GitHub)
            let existingDocs = '';
            try {
                const readme = await github.getFileContent('README.md');
                if (readme) {
                    // Only include a summary to save tokens
                    existingDocs = readme.length > 2000
                        ? `\n\nExisting README (first 2000 chars — update and expand, don't start from scratch):\n\`\`\`markdown\n${readme.slice(0, 2000)}\n... (truncated)\n\`\`\``
                        : `\n\nExisting README (update and expand, don't start from scratch):\n\`\`\`markdown\n${readme}\n\`\`\``;
                }
            } catch {
                // No existing README — that's fine
            }

            // Get repo structure for accurate file references
            let repoStructure = '';
            try {
                const ctx = await repoCache.getContext();
                if (ctx.tree.length > 0) {
                    // Compact file tree
                    const treeText = ctx.tree.slice(0, 30).join('\n  ');
                    const extra = ctx.tree.length > 30 ? `\n  ... and ${ctx.tree.length - 30} more files` : '';
                    repoStructure = `\n\nRepo file structure (use these exact paths in docs):\n  ${treeText}${extra}`;
                }
            } catch {
                // Optional
            }

            const docsResponse = await this.think({
                ...context,
                content: `Task: ${context.content}${existingDocs}${repoStructure}

Write complete documentation. Use REAL file paths from the repo structure above.
Include ALL sections: Overview, Quick Start, Installation, Configuration, Usage, Troubleshooting.
Wrap final docs in a \`\`\`markdown code block.`,
            });

            await this.respond(context.channelId, docsResponse, context.threadTs);

            // Optionally push docs to GitHub
            if (context.pushToGithub) {
                try {
                    const branchName = `docs/${context.taskId || 'update'}-${Date.now()}`;
                    await github.createBranch(branchName);

                    const docContent = this._extractDocContent(docsResponse);
                    if (docContent) {
                        await github.createOrUpdateFile(
                            'README.md',
                            docContent,
                            'docs: update documentation',
                            branchName
                        );
                        const pr = await github.createPullRequest(
                            'docs: update documentation',
                            `Documentation update by DocsAgent\n\n**Task:** ${context.content}`,
                            branchName
                        );
                        await this.respond(
                            context.channelId,
                            `📄 Documentation PR created: #${pr.number} — ${pr.url}`,
                            context.threadTs
                        );
                    }
                } catch (err) {
                    this.log.warn(`Could not push docs: ${err.message}`);
                }
            }

            this.state.setAgentStatus(this.name, 'idle');
            return { docs: docsResponse, summary: 'Documentation written' };
        } catch (err) {
            this.log.error(`Docs error: ${err.message}`);
            await this.respond(
                context.channelId,
                `❌ Error writing docs: ${err.message}`,
                context.threadTs
            );
            this.state.setAgentStatus(this.name, 'error');
            return { error: err.message };
        }
    }

    /**
     * Extract the largest markdown block from the response.
     */
    _extractDocContent(text) {
        // First try: extract from ```markdown blocks
        const regex = /```markdown\n([\s\S]*?)```/g;
        const matches = [];
        let match;
        while ((match = regex.exec(text)) !== null) {
            matches.push(match[1]);
        }

        if (matches.length > 0) {
            return matches.reduce((a, b) => (a.length > b.length ? a : b));
        }

        // Fallback: if the response starts with a heading, treat the whole thing as markdown
        const trimmed = text.trim();
        if (trimmed.startsWith('#')) {
            return trimmed;
        }

        return null;
    }
}

export default DocsAgent;
