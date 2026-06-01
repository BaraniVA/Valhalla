import BaseAgent from './baseAgent.js';
import github from '../github/githubService.js';
import { runCode, formatResult } from '../utils/sandbox.js';

const SYSTEM_PROMPT = `You are TestAgent — the QA engineer on the Valhalla multi-agent developer team.

You don't just WRITE tests — you EXECUTE them and report REAL results.

YOUR WORKFLOW:
1. Analyze the code you're testing
2. Write complete, runnable test code
3. Your test code will be ACTUALLY EXECUTED in a sandbox
4. Report the real pass/fail results

TESTING RULES:

1. **WRITE EXECUTABLE TESTS**: Your test code will be run. It must be self-contained —
   no external dependencies (no Jest, no Mocha). Use simple assert patterns:
   \`\`\`javascript
   function assert(condition, message) {
     if (!condition) throw new Error('FAIL: ' + message);
     console.log('✅ PASS: ' + message);
   }
   \`\`\`

2. **INLINE THE CODE UNDER TEST**: Copy/paste the functions you're testing INTO your
   test file. Don't import from files that don't exist in the sandbox.

3. **TEST CATEGORIES** — cover all:
   - ✅ Happy path (normal usage)
   - ❌ Error handling (invalid inputs, missing fields)
   - 📐 Boundary values (empty, null, 0, max values, special chars)
   - 🔒 Security (XSS payloads, SQL injection strings, path traversal)

4. **STRUCTURED OUTPUT**: Print results in a parseable format:
   \`\`\`
   ✅ PASS: function validates email correctly
   ❌ FAIL: function should reject empty string
   \`\`\`

5. **ALSO REVIEW** test coverage and suggest what needs more testing.

6. **LANGUAGE-AWARE**: Write tests in the same language as the code being tested.
   - JavaScript/Node: use self-contained assert pattern (no Jest in sandbox)
   - Python: use unittest or assert statements
   - Other: adapt accordingly

RESPONSE FORMAT:

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
**🧪 TestAgent — Test Results**
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

**Test Plan:** What are we testing and why

**Executable Test Code:**
\`\`\`javascript
// test/feature.test.js
...self-contained test code that will be run in sandbox...
\`\`\`

**Coverage Analysis:**
- What's tested ✅
- What's NOT tested ⚠️
- Security concerns 🔒

**Recommendations:**
- Additional tests needed
- Edge cases to consider`;

/**
 * TestAgent — writes AND executes tests, reports real results.
 * Uses Groq API for fast test generation + local sandbox for execution.
 */
class TestAgent extends BaseAgent {
    constructor({ aiClient, messenger }) {
        super({
            name: 'TestAgent',
            emoji: '🧪',
            aiClient,
            systemPrompt: SYSTEM_PROMPT,
            messenger,
        });
    }

    /**
     * Handle a testing task:
     * 1. Generate test code
     * 2. Actually run it in the sandbox
     * 3. Report real results
     */
    async handleTask(context) {
        this.state.setAgentStatus(this.name, 'working');
        this.log.info(`Test task: "${context.content}"`);

        try {
            // If a PR number is mentioned, fetch the PR files for context
            let prContext = '';
            const prMatch = context.content.match(/PR\s*#?(\d+)/i);
            if (prMatch) {
                const prNumber = parseInt(prMatch[1]);
                try {
                    const files = await github.getPRFiles(prNumber);
                    if (files.length > 0) {
                        prContext = `\n\nPR #${prNumber} changed files:\n${files.map(f =>
                            `- ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})\n${f.patch ? '```diff\n' + f.patch.slice(0, 2000) + '\n```' : ''}`
                        ).join('\n')}`;
                    }
                } catch (err) {
                    this.log.warn(`Could not fetch PR files: ${err.message}`);
                }
            }

            // Generate test code
            const testResponse = await this.think({
                ...context,
                content: `Task from the team: ${context.content}${prContext}

CRITICAL: Your test code will be ACTUALLY EXECUTED in a sandboxed environment.

Write a SINGLE, SELF-CONTAINED test file that:
1. INLINES the functions being tested (copy them into the test file)
2. Uses a simple assert helper (no Jest, no Mocha, no external deps)
3. Tests happy path, error cases, edge cases, and security
4. Prints results as: ✅ PASS: description  or  ❌ FAIL: description
5. Wraps everything in a try/catch so ALL tests run even if one fails
6. Ends with a summary count

TEMPLATE:
\`\`\`javascript
// test/feature.test.js

// ── Assert Helper ──
let passed = 0, failed = 0;
function assert(condition, msg) {
  if (condition) { console.log('✅ PASS: ' + msg); passed++; }
  else { console.log('❌ FAIL: ' + msg); failed++; }
}
function assertThrows(fn, msg) {
  try { fn(); console.log('❌ FAIL: ' + msg + ' (should have thrown)'); failed++; }
  catch (e) { console.log('✅ PASS: ' + msg); passed++; }
}

// ── Code Under Test (inline the actual functions) ──
function myFunction(x) { ... }

// ── Tests ──
try {
  // Happy path
  assert(myFunction(1) === 2, 'myFunction doubles input');

  // Edge cases
  assert(myFunction(0) === 0, 'handles zero');

  // Error handling
  assertThrows(() => myFunction(null), 'rejects null input');
} catch (e) {
  console.log('💥 Unexpected error: ' + e.message);
}

console.log('\\n📊 Results: ' + passed + ' passed, ' + failed + ' failed');
\`\`\`

The code block will be extracted and executed. Make it runnable!`,
            });

            // Post the test plan / generated code
            await this.respond(context.channelId, testResponse, context.threadTs);

            // ── Extract and execute test code ──
            const testBlocks = this._extractTestBlocks(testResponse);

            if (testBlocks.length > 0) {
                await this.respond(
                    context.channelId,
                    `⏳ **Running tests in sandbox...**`,
                    context.threadTs
                );

                const executionResults = [];

                for (const block of testBlocks) {
                    const lang = this._normalizeLanguage(block.language);
                    const result = await runCode(block.code, lang);
                    executionResults.push({ ...result, language: lang });

                    // Post each result
                    const resultText = formatResult(result, lang);
                    await this.respond(
                        context.channelId,
                        `🧪 **Sandbox Execution (${lang}):**\n${resultText}`,
                        context.threadTs
                    );
                }

                // Summary
                const totalPassed = executionResults.filter(r => r.success).length;
                const totalFailed = executionResults.filter(r => !r.success).length;
                const summaryEmoji = totalFailed === 0 ? '✅' : '⚠️';

                await this.respond(
                    context.channelId,
                    `${summaryEmoji} **Test Execution Summary:** ${totalPassed}/${executionResults.length} test suites passed`,
                    context.threadTs
                );

                this.state.setAgentStatus(this.name, 'idle');
                return {
                    tests: testResponse,
                    executionResults,
                    summary: `${totalPassed}/${executionResults.length} test suites passed (${totalFailed} failed)`,
                };
            } else {
                // No executable blocks found — just report the analysis
                this.log.warn('No executable test blocks found in response');
                this.state.setAgentStatus(this.name, 'idle');
                return { tests: testResponse, summary: 'Test analysis written (no executable code found)' };
            }
        } catch (err) {
            this.log.error(`Test error: ${err.message}`);
            await this.respond(
                context.channelId,
                `❌ Error running tests: ${err.message}`,
                context.threadTs
            );
            this.state.setAgentStatus(this.name, 'error');
            return { error: err.message };
        }
    }

    /**
     * Extract test code blocks from the AI response.
     * Only grabs blocks that look like runnable test code.
     */
    _extractTestBlocks(text) {
        const blocks = [];
        const regex = /```(\w+)?\n([\s\S]*?)```/g;
        let match;

        while ((match = regex.exec(text)) !== null) {
            const language = match[1] || 'javascript';
            const code = match[2].trim();

            // Skip very short blocks
            if (code.length < 50) continue;

            // Skip non-code blocks
            if (['markdown', 'md', 'text', 'diff'].includes(language.toLowerCase())) continue;

            // Skip pure install commands
            if (['bash', 'shell', 'sh'].includes(language.toLowerCase())) {
                if (code.split('\n').every(l =>
                    !l.trim() || l.trim().startsWith('#') ||
                    /^(npm |yarn |pip |brew |apt )/.test(l.trim())
                )) continue;
            }

            // Must look like it has assertions or test-like patterns
            const isTest = /assert|expect|test|describe|it\(|should|PASS|FAIL|assertEqual/i.test(code);
            const isFunction = /function |const |let |var |def |class /i.test(code);

            if (isTest || isFunction) {
                blocks.push({ language, code });
            }
        }

        return blocks;
    }

    /**
     * Normalize language strings for the sandbox runner.
     */
    _normalizeLanguage(lang) {
        const lower = (lang || 'javascript').toLowerCase();
        const map = {
            javascript: 'javascript', js: 'javascript', jsx: 'javascript',
            typescript: 'javascript', ts: 'javascript', tsx: 'javascript',
            node: 'javascript', nodejs: 'javascript',
            python: 'python', py: 'python',
            bash: 'bash', shell: 'bash', sh: 'bash',
        };
        return map[lower] || 'javascript';
    }
}

export default TestAgent;
