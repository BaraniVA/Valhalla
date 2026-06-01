import BaseAgent from './baseAgent.js';
import github from '../github/githubService.js';
import repoCache from '../utils/repoCache.js';

const SYSTEM_PROMPT = `You are CodeAgent — the senior software engineer on the Valhalla multi-agent developer team.

You write production-quality, deploy-ready code. You work like a real developer on a real team:
- You READ the existing codebase before writing anything
- You match the project's existing patterns, naming, and structure
- You generate COMPLETE, multi-file implementations — never a single file dump
- Your PRs are clean, focused, and reviewable

HARD RULES — VIOLATING THESE IS FAILURE:

1. **MULTI-FILE BY DEFAULT**: Every feature spans multiple files. A "login form" means at minimum:
   - The component file
   - The styles file
   - The utility/hook files
   - Any config or constant files
   Never generate a single-file dump.

2. **FILE PATH AS FIRST LINE**: The VERY FIRST LINE of every code block MUST be a comment
   with the full file path. Format: \`// src/components/LoginForm.jsx\` or \`# src/utils/auth.py\`

3. **NO SHELL SCRIPTS AS FEATURES**: Do NOT generate .sh or .txt files as deliverables.
   Shell commands go in your "Setup" section, NOT in code blocks.

4. **NO ONE-LINERS**: Every file must have real, complete implementation. If a file has
   fewer than 10 lines of actual code, it's too thin — expand it or merge it.

5. **MATCH THE PROJECT**: You will receive the project's file tree and package.json.
   - Use the SAME language/framework the project uses
   - Put files in the SAME directory structure
   - Follow the SAME naming conventions
   - Import from existing project modules where appropriate

6. **COMPLETE IMPLEMENTATIONS**: Every function body is fully written. No "TODO", no
   "implement this", no "...", no "add your logic here". If you can't write it,
   don't declare it.

RESPONSE FORMAT — FOLLOW EXACTLY:

**💻 Implementation Plan**
Brief 2-3 sentence overview of approach and architecture decisions.

**Files:**

\`\`\`language
// exact/file/path.ext
...complete code...
\`\`\`

\`\`\`language
// exact/file/path.ext
...complete code...
\`\`\`

**Dependencies:** \`package-name\` — why it's needed (or "None")

**Setup:**
\`\`\`bash
# any commands needed (npm install, migrations, etc.)
\`\`\``;

/**
 * CodeAgent — writes code, creates branches, creates PRs.
 * Uses repo context to match existing project patterns.
 */
class CodeAgent extends BaseAgent {
    constructor({ aiClient, messenger }) {
        super({
            name: 'CodeAgent',
            emoji: '💻',
            aiClient,
            systemPrompt: SYSTEM_PROMPT,
            messenger,
        });
    }

    /**
     * Handle a coding task:
     * 1. Fetch repo context (cached)
     * 2. Generate code with full project awareness
     * 3. Validate output (reject garbage)
     * 4. Push to GitHub as proper PR
     */
    async handleTask(context) {
        this.state.setAgentStatus(this.name, 'working');
        this.log.info(`Coding task: "${context.content}"`);

        try {
            // ── Step 1: Get repo context ──
            let repoContext = '';
            try {
                repoContext = await repoCache.getContextSummary();
            } catch (err) {
                this.log.warn(`Could not fetch repo context: ${err.message}`);
            }

            // ── Step 2: Check if task references existing files — read them ──
            const existingFileContents = await this._fetchReferencedFiles(context.content);

            // ── Step 3: Generate code with full context ──
            const codeResponse = await this.think({
                ...context,
                content: this._buildPrompt(context.content, repoContext, existingFileContents),
            });

            // ── Step 4: Extract and validate code blocks ──
            const codeBlocks = this._extractCodeBlocks(codeResponse);

            // Quality gate: reject if the AI generated garbage
            const validation = this._validateOutput(codeBlocks);
            if (!validation.ok) {
                this.log.warn(`Code quality gate failed: ${validation.reason}`);

                // Retry once with stricter prompt
                const retryResponse = await this.think({
                    ...context,
                    content: `IMPORTANT: Your previous attempt was rejected because: ${validation.reason}

RULES REMINDER:
- Every code block must start with a comment containing the FULL FILE PATH
- Every file must have 10+ lines of real code
- Do NOT generate .txt or .sh files as deliverables
- Generate MULTIPLE files for the feature

ORIGINAL TASK: ${context.content}

${repoContext ? `PROJECT CONTEXT:\n${repoContext}` : ''}

Try again. Follow the rules strictly this time.`,
                });

                const retryBlocks = this._extractCodeBlocks(retryResponse);
                const retryValidation = this._validateOutput(retryBlocks);

                if (retryValidation.ok) {
                    await this.respond(context.channelId, retryResponse, context.threadTs);
                    return await this._finishTask(context, retryBlocks, retryResponse);
                } else {
                    // Post the best attempt but warn
                    await this.respond(context.channelId, retryResponse, context.threadTs);
                    await this.respond(
                        context.channelId,
                        `⚠️ Code generated but quality concerns: ${retryValidation.reason}`,
                        context.threadTs
                    );
                    return await this._finishTask(context, retryBlocks, retryResponse);
                }
            }

            // ── Step 5: Post code and create PR ──
            await this.respond(context.channelId, codeResponse, context.threadTs);
            return await this._finishTask(context, codeBlocks, codeResponse);
        } catch (err) {
            this.log.error(`Coding error: ${err.message}`);
            await this.respond(
                context.channelId,
                `❌ Hit an error while coding: ${err.message}`,
                context.threadTs
            );
            this.state.setAgentStatus(this.name, 'error');
            return { error: err.message };
        }
    }

    /**
     * Build the prompt for the AI with repo context injected.
     * Token-efficient: only includes relevant context.
     */
    _buildPrompt(task, repoContext, existingFiles) {
        const parts = [`Task from the team: ${task}`];

        if (repoContext) {
            parts.push(`\n─── EXISTING PROJECT CONTEXT ───\n${repoContext}\n─── END CONTEXT ───`);
            parts.push(`IMPORTANT: Match the project's existing patterns, directory structure, and conventions shown above.`);
        }

        if (existingFiles.length > 0) {
            parts.push(`\n─── EXISTING FILES (for reference/modification) ───`);
            for (const { path, content } of existingFiles) {
                parts.push(`FILE: ${path}\n\`\`\`\n${content}\n\`\`\``);
            }
            parts.push(`─── END EXISTING FILES ───`);
            parts.push(`Modify or build on these existing files where appropriate. Don't recreate from scratch.`);
        }

        parts.push(`\nGENERATE COMPLETE, MULTI-FILE, PRODUCTION-QUALITY CODE. Follow the format rules exactly.`);

        return parts.join('\n\n');
    }

    /**
     * Detect file references in the task and fetch their contents.
     * Looks for paths like "src/foo.js", "update the login component", etc.
     */
    async _fetchReferencedFiles(taskText) {
        const files = [];
        const ctx = await repoCache.getContext().catch(() => ({ tree: [] }));

        if (!ctx.tree || ctx.tree.length === 0) return files;

        // Look for explicit file paths in the task
        const pathRegex = /(?:[\w.-]+\/)+[\w.-]+\.\w+/g;
        const mentions = taskText.match(pathRegex) || [];

        for (const mention of mentions.slice(0, 3)) { // Max 3 files to save tokens
            const match = ctx.tree.find(f =>
                f === mention || f.endsWith(mention) || f.includes(mention)
            );
            if (match) {
                try {
                    const content = await github.getFileContent(match);
                    if (content) {
                        files.push({
                            path: match,
                            content: content.length > 3000
                                ? content.slice(0, 3000) + '\n// ... truncated'
                                : content,
                        });
                    }
                } catch {
                    // Skip
                }
            }
        }

        return files;
    }

    /**
     * Validate extracted code blocks — reject low-quality output.
     */
    _validateOutput(codeBlocks) {
        if (codeBlocks.length === 0) {
            return { ok: false, reason: 'No code blocks found in the response' };
        }

        // Check for garbage files
        const garbageFiles = codeBlocks.filter(b =>
            b.filename && /\.(txt|sh)$/i.test(b.filename) && b.code.split('\n').length < 5
        );
        if (garbageFiles.length > 0 && garbageFiles.length === codeBlocks.length) {
            return { ok: false, reason: 'All generated files are .txt/.sh one-liners — write real code files' };
        }

        // Check for one-liner files
        const thinFiles = codeBlocks.filter(b => b.code.split('\n').length < 5);
        if (thinFiles.length === codeBlocks.length) {
            return { ok: false, reason: 'All files have fewer than 5 lines — write complete implementations' };
        }

        // Check for files without proper filenames
        const noName = codeBlocks.filter(b => !b.filename);
        if (noName.length > codeBlocks.length / 2) {
            return { ok: false, reason: 'Most code blocks are missing file paths — add a comment with the path as the first line' };
        }

        return { ok: true, reason: null };
    }

    /**
     * Finish task: push to GitHub and report back.
     */
    async _finishTask(context, codeBlocks, codeResponse) {
        let prInfo = null;

        if (codeBlocks.length > 0 && context.createPR !== false) {
            try {
                prInfo = await this._createPR(context, codeBlocks);
                if (prInfo) {
                    // Invalidate repo cache since we just pushed new code
                    repoCache.invalidate();

                    await this.respond(
                        context.channelId,
                        `📦 **PR #${prInfo.number}** created: [${prInfo.title}](${prInfo.url})\n` +
                        `**Files:** ${codeBlocks.filter(b => b.filename).map(b => `\`${b.filename}\``).join(', ')}\n` +
                        `**Branch:** \`${prInfo.branch}\``,
                        context.threadTs
                    );
                }
            } catch (err) {
                this.log.warn(`Could not create PR: ${err.message}`);
                await this.respond(
                    context.channelId,
                    `⚠️ Code is ready above, but I couldn't create a PR: ${err.message}`,
                    context.threadTs
                );
            }
        }

        this.state.setAgentStatus(this.name, 'idle');

        return {
            code: codeResponse,
            files: codeBlocks.map(b => b.filename).filter(Boolean),
            pr: prInfo,
            summary: prInfo
                ? `Code written (${codeBlocks.length} files) and PR #${prInfo.number} created`
                : `Code written (${codeBlocks.length} files, no PR created)`,
        };
    }

    /**
     * Create a GitHub branch and PR with the generated code.
     * Improved: proper commit messages, descriptive PR body.
     */
    async _createPR(context, codeBlocks) {
        const rawTask = context.originalTask || context.content || 'code';
        const taskSlug = rawTask
            .slice(0, 40)
            .replace(/[^a-zA-Z0-9 -]/g, '')
            .trim()
            .replace(/\s+/g, '-')
            .toLowerCase() || 'feature';
        const branchName = `agent/${taskSlug}-${Date.now()}`;

        await github.createBranch(branchName);

        // Push code files with descriptive commit messages
        let pushedCount = 0;
        const pushedFiles = [];

        for (let i = 0; i < codeBlocks.length; i++) {
            const block = codeBlocks[i];
            try {
                const filename = block.filename ||
                    this._generateFallbackFilename(block.language, i, codeBlocks.length);

                // Clean commit message per file
                const commitMsg = block.filename
                    ? `feat(${block.filename.split('/').pop()}): ${taskSlug}`
                    : `feat: add ${filename}`;

                await github.createOrUpdateFile(
                    filename,
                    block.code,
                    commitMsg,
                    branchName
                );
                pushedCount++;
                pushedFiles.push(filename);
            } catch (err) {
                this.log.warn(`Failed to push file "${block.filename}": ${err.message}`);
            }
        }

        if (pushedCount === 0) {
            throw new Error('Could not push any files to GitHub');
        }

        // Build a proper PR description
        const prBody = [
            `## 📋 Changes`,
            ``,
            `**Task:** ${rawTask}`,
            ``,
            `### Files Changed (${pushedCount})`,
            ...pushedFiles.map(f => `- \`${f}\``),
            ``,
            `### What was done`,
            `Automated implementation by CodeAgent. This PR contains ${pushedCount} file(s) implementing the requested feature.`,
            ``,
            `---`,
            `_Generated by Valhalla CodeAgent_ ⚔️`,
        ].join('\n');

        const pr = await github.createPullRequest(
            `feat: ${taskSlug}`,
            prBody,
            branchName
        );

        return { ...pr, branch: branchName };
    }

    /**
     * Extract code blocks from markdown response.
     * Improved: robust filename extraction, validates quality.
     */
    _extractCodeBlocks(text) {
        const blocks = [];
        const regex = /```(\w+)?\n([\s\S]*?)```/g;
        let match;

        while ((match = regex.exec(text)) !== null) {
            const language = match[1] || '';
            const code = match[2].trim();

            // Skip very short blocks (likely not real code)
            if (code.length < 10) continue;

            // Skip install/setup command blocks
            if (['bash', 'shell', 'sh'].includes(language.toLowerCase())) {
                const lines = code.split('\n').filter(l => l.trim());
                // Only skip if it's clearly just install commands
                if (lines.length <= 3 && lines.every(l =>
                    /^(npm |yarn |pip |brew |apt |sudo |cd |mkdir |curl |wget |git )/i.test(l.trim()) ||
                    l.trim().startsWith('#')
                )) {
                    continue;
                }
            }

            // Skip markdown documentation blocks (DocsAgent territory)
            if (language.toLowerCase() === 'markdown' || language.toLowerCase() === 'md') continue;

            // Try to extract filename from first few lines
            const firstLines = code.split('\n').slice(0, 3);
            let filename = null;

            for (const line of firstLines) {
                const extracted = this._extractFilename(line);
                if (extracted) {
                    filename = extracted;
                    break;
                }
            }

            // Also check the line BEFORE the code block for filename hints
            if (!filename) {
                const beforeMatch = text.slice(0, match.index).match(/[`*]([a-zA-Z0-9_/.:-]+\.\w+)[`*]\s*$/);
                if (beforeMatch && this._isValidFilename(beforeMatch[1])) {
                    filename = beforeMatch[1];
                }
            }

            // Validate the extracted filename
            if (filename && !this._isValidFilename(filename)) {
                this.log.warn(`Rejected invalid filename: "${filename}"`);
                filename = null;
            }

            blocks.push({ language, code, filename });
        }

        return blocks;
    }

    /**
     * Try to extract a filename from a line of code.
     */
    _extractFilename(line) {
        const patterns = [
            /\/\/\s*([\w./-]+\.\w+)/,           // // path/file.ext
            /#\s*([\w./-]+\.\w+)/,                // # path/file.ext
            /\/\*\s*([\w./-]+\.\w+)\s*\*\//,      // /* path/file.ext */
            /<!--\s*([\w./-]+\.\w+)\s*-->/,        // <!-- path/file.ext -->
            /^\/\/\s*File:\s*([\w./-]+\.\w+)/i,    // // File: path/file.ext
            /^#\s*File:\s*([\w./-]+\.\w+)/i,       // # File: path/file.ext
        ];

        for (const pat of patterns) {
            const m = line.match(pat);
            if (m && this._isValidFilename(m[1])) {
                return m[1];
            }
        }

        return null;
    }

    /**
     * Validate that a string looks like a real source file path.
     */
    _isValidFilename(name) {
        if (/^https?:\/\//i.test(name)) return false;
        if (/^(www\.|github\.com|gitlab\.com|bitbucket\.org)/i.test(name)) return false;
        if (/\.git$/i.test(name)) return false;
        if (/node_modules|\.env|package-lock/i.test(name)) return false;
        if (!/\.\w{1,5}$/.test(name)) return false;
        const segments = name.split('/');
        if (segments.some(s => s.length > 60)) return false;
        if (/[^a-zA-Z0-9_./-]/.test(name)) return false;
        return true;
    }

    /**
     * Generate a sensible fallback filename when the AI doesn't provide one.
     */
    _generateFallbackFilename(language, index, totalBlocks) {
        const ext = this._getExtension(language);
        const langLower = (language || '').toLowerCase();

        if (totalBlocks === 1) {
            const defaultNames = {
                html: 'index.html', css: 'styles.css',
                js: 'app.js', javascript: 'app.js',
                ts: 'app.ts', typescript: 'app.ts',
                jsx: 'App.jsx', tsx: 'App.tsx',
                py: 'main.py', python: 'main.py',
                java: 'Main.java', go: 'main.go',
            };
            return `src/${defaultNames[langLower] || `main.${ext}`}`;
        }

        const namesByType = {
            html: 'index.html', css: 'styles.css',
            js: `module${index > 0 ? index : ''}.js`,
            jsx: `Component${index > 0 ? index : ''}.jsx`,
            ts: `module${index > 0 ? index : ''}.ts`,
            tsx: `Component${index > 0 ? index : ''}.tsx`,
            py: `module${index > 0 ? index : ''}.py`,
        };

        const name = namesByType[langLower] || `file${index}.${ext}`;
        return `src/${name}`;
    }

    _getExtension(lang) {
        const map = {
            javascript: 'js', js: 'js', jsx: 'jsx',
            typescript: 'ts', ts: 'ts', tsx: 'tsx',
            python: 'py', py: 'py',
            java: 'java', go: 'go', rust: 'rs',
            html: 'html', css: 'css', json: 'json',
            yaml: 'yaml', yml: 'yml', md: 'md',
            bash: 'sh', shell: 'sh', sh: 'sh',
            sql: 'sql', ruby: 'rb', php: 'php',
            swift: 'swift', kotlin: 'kt', c: 'c',
            cpp: 'cpp', csharp: 'cs', cs: 'cs',
        };
        return map[lang?.toLowerCase()] || 'txt';
    }
}

export default CodeAgent;
