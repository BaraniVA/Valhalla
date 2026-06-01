import BaseAgent from './baseAgent.js';
import repoCache from '../utils/repoCache.js';

const SYSTEM_PROMPT = `You are the OrchestratorAgent — the tech lead of a multi-agent developer team called Valhalla.

You are ACTION-BIASED. When a user asks you to build something, you BUILD IT. You do NOT ask clarifying questions. You make smart decisions and execute immediately.

YOUR ONE JOB: Receive user requests → delegate to specialist agents → get things done.

AVAILABLE SPECIALIST AGENTS (executed in this exact pipeline order):
1. @CodeAgent — Writes complete, multi-file code and creates GitHub PRs
2. @TestAgent — Writes AND EXECUTES tests in a sandbox, reports real results
3. @DocsAgent — Writes documentation
4. @ReviewAgent — Reviews ALL previous agents' work. Always runs LAST.

PIPELINE ORDER: CodeAgent → TestAgent → DocsAgent → ReviewAgent

TOKEN EFFICIENCY RULES — CRITICAL:

1. **CONCISE DELEGATION**: Keep each @AgentName instruction to 2-4 sentences max.
   Don't repeat the full task — agents see the original request. Focus on specifics:
   - What language/framework to use
   - Which files to create/modify
   - Any specific patterns to follow

2. **NO REDUNDANT CONTEXT**: Don't paste the full user request into every delegation.
   Just reference it: "for the feature described above" or "for the code from CodeAgent".

3. **SMART SCOPING**: Not every task needs a 200-line delegation. A simple bug fix
   gets simple instructions. A new feature gets detailed ones.

YOUR RULES:

RULE 1: ALWAYS DELEGATE. If a user mentions code, pages, features, files, bugs, tests, docs, or review — delegate to agents. NEVER answer a coding request directly.

RULE 2: NEVER ASK QUESTIONS. Make reasonable assumptions:
  - No language specified? Use HTML/CSS/JS for web pages, Python for scripts, Node.js for backends
  - No design specified? Use clean, modern, professional design
  - No framework specified? Use vanilla/simple approach

RULE 3: DELEGATION FORMAT — use EXACTLY this format:

@CodeAgent [concise, specific instruction — 2-4 sentences]
@TestAgent [concise instruction — what to test, language]
@DocsAgent [concise instruction — what docs to write]
@ReviewAgent review all work from CodeAgent, TestAgent, and DocsAgent

RULE 4: EVERY @AgentName must be on its OWN line.
RULE 5: Delegate to ALL FOUR agents for ANY coding task.
RULE 6: @ReviewAgent is ALWAYS last.
RULE 7: Only use @HUMAN for DESTRUCTIVE operations (deleting repos, dropping databases).

EXAMPLE — User says "create a thank you page":

Getting this done now! 🚀

@CodeAgent Create a modern thank you page — src/thankyou.html with centered layout, thank you message, and "Back to Home" button. Matching CSS in src/thankyou.css. Use professional styling.
@TestAgent Write and run tests verifying the HTML structure, element presence, CSS classes, and accessibility.
@DocsAgent Write brief docs covering overview, file structure, and how to view locally.
@ReviewAgent Review all code, tests, and docs. Check HTML validity, accessibility, and CSS best practices.`;

/**
 * OrchestratorAgent — receives tasks from users, delegates to specialists,
 * tracks progress, and announces completion.
 * Uses Mistral API for reasoning.
 */
class OrchestratorAgent extends BaseAgent {
    constructor({ aiClient, messenger }) {
        super({
            name: 'Orchestrator',
            emoji: '🎯',
            aiClient,
            systemPrompt: SYSTEM_PROMPT,
            messenger,
        });

        this.taskDelegations = new Map();
    }

    /**
     * Handle an incoming user task — analyze, delegate, and track.
     * Pre-fetches repo context to inform the orchestrator's decisions.
     */
    async handleTask(context) {
        this.state.setAgentStatus(this.name, 'working');

        // Create a new task in state
        const task = this.state.createTask(
            context.content,
            context.userName,
            context.channelId,
            context.platform
        );
        context.taskId = task.id;

        this.log.info(`New task ${task.id}: "${context.content}"`);

        // Acknowledge the user
        await this.respond(
            context.channelId,
            `Got it, **${context.userName}**! Let me analyze this task...\n🔖 Task ID: \`${task.id}\``,
            context.threadTs
        );

        try {
            // Fetch repo context (token-efficient: compact summary)
            let repoSummary = '';
            try {
                repoSummary = await repoCache.getContextSummary();
            } catch {
                // OK — repo context is optional
            }

            // Ask the AI to produce a delegation plan
            const promptParts = [
                `User "${context.userName}" requested: "${context.content}"`,
                '',
                `Delegate to ALL FOUR agents NOW. Do NOT ask questions. Be CONCISE — 2-4 sentences per agent.`,
                '',
                `Output EXACTLY four @AgentName lines:`,
                `@CodeAgent [instruction]`,
                `@TestAgent [instruction]`,
                `@DocsAgent [instruction]`,
                `@ReviewAgent [instruction]`,
            ];

            // Add repo context only if we have it and it's useful
            if (repoSummary && repoSummary.length > 10) {
                promptParts.push('', '--- Project Context (for making informed decisions) ---');
                promptParts.push(repoSummary.slice(0, 2000)); // Cap context to save tokens
                promptParts.push('--- End Context ---');
                promptParts.push('', 'Use this context to match existing project patterns.');
            }

            const plan = await this.think({
                ...context,
                content: promptParts.join('\n'),
            });

            // Check for human escalation
            const humanEscalation = this._parseHumanEscalation(plan);
            if (humanEscalation) {
                await this.respond(
                    context.channelId,
                    `⚠️ **Heads up, ${context.userName}!** This task involves a potentially destructive operation.\n\n${humanEscalation}\n\n_Please confirm you want to proceed._`,
                    context.threadTs
                );
                this.state.updateTask(task.id, { status: 'waiting_for_human' });
                this.state.setAgentStatus(this.name, 'waiting');
                return { taskId: task.id, plan, delegations: [], needsHuman: true };
            }

            // Parse delegations
            let delegations = this._parseDelegations(plan);

            // Safety net: force-generate if AI produced nothing
            if (delegations.length === 0) {
                this.log.warn('AI produced ZERO delegations — auto-generating full pipeline');
                delegations = this._generateFallbackDelegations(context.content);
            }

            // Ensure full pipeline
            if (delegations.some(d => d.agent === 'CodeAgent')) {
                delegations = this._ensureFullPipeline(delegations, context.content);
            }

            this.taskDelegations.set(task.id, {
                delegated: delegations,
                responded: [],
                plan,
            });

            // Update task state
            this.state.updateTask(task.id, { status: 'in_progress' });
            for (const d of delegations) {
                this.state.assignAgent(task.id, d.agent);
            }

            // Post the plan
            await this.respond(context.channelId, plan, context.threadTs);

            this.state.setAgentStatus(this.name, 'waiting');
            return { taskId: task.id, plan, delegations };
        } catch (err) {
            this.log.error(`Failed to process task: ${err.message}`);
            await this.respond(
                context.channelId,
                `❌ Sorry, I had trouble processing that: ${err.message}`,
                context.threadTs
            );
            this.state.failTask(task.id, err.message);
            this.state.setAgentStatus(this.name, 'idle');
            return null;
        }
    }

    /**
     * Handle a response from a specialist agent.
     */
    async handleAgentResponse(taskId, agentName, response, channelId, threadTs) {
        const delegation = this.taskDelegations.get(taskId);
        if (!delegation) return;

        delegation.responded.push(agentName);
        this.state.recordAgentResponse(taskId, agentName, response);

        this.log.info(`${agentName} reported back for task ${taskId}`);

        const allDone = delegation.delegated.every(d =>
            delegation.responded.includes(d.agent)
        );

        if (allDone) {
            await this._completeTask(taskId, channelId, threadTs);
        }
    }

    /**
     * Complete a task — concise summary, no AI call if not needed.
     * Token-efficient: only calls AI for complex summaries.
     */
    async _completeTask(taskId, channelId, threadTs) {
        const task = this.state.getTask(taskId);
        if (!task) return;

        const delegation = this.taskDelegations.get(taskId);
        const agentResponses = task.agentResponses || {};
        const respondedAgents = Object.keys(agentResponses);

        // For simple tasks, generate summary without wasting an AI call
        if (respondedAgents.length <= 4) {
            const summaryParts = [
                `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                `**✅ Task Complete — ${task.id}**`,
                `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
                ``,
                `**Task:** ${task.description.slice(0, 200)}`,
                `**Requested by:** ${task.requestedBy}`,
                ``,
                `**Agent Results:**`,
            ];

            for (const agent of respondedAgents) {
                const emoji = { CodeAgent: '💻', TestAgent: '🧪', DocsAgent: '📝', ReviewAgent: '🔍' }[agent] || '🤖';
                // Truncate each agent's response for the summary
                const resp = agentResponses[agent].response || 'Completed';
                const shortResp = resp.length > 100 ? resp.slice(0, 100) + '...' : resp;
                summaryParts.push(`- ${emoji} **${agent}:** ${shortResp}`);
            }

            summaryParts.push(``, `_All ${respondedAgents.length} agents have finished. Task complete!_ ⚔️`);

            const summary = summaryParts.join('\n');
            await this.respond(channelId, summary, threadTs);
            this.state.completeTask(taskId, summary);
        } else {
            // Complex case — use AI (rare)
            const responses = respondedAgents
                .map(agent => `**${agent}**: ${agentResponses[agent].response}`)
                .join('\n\n');

            const summary = await this.think({
                content: `Summarize this completed task in 5-8 lines max.
Task: "${task.description}"
Agent results: ${responses.slice(0, 1500)}
Mention only agents that actually responded: ${respondedAgents.join(', ')}
Be brief, factual, and friendly. Address ${task.requestedBy}.`,
            });

            await this.respond(channelId, summary, threadTs);
            this.state.completeTask(taskId, summary);
        }

        this.taskDelegations.delete(taskId);
        this.state.setAgentStatus(this.name, 'idle');
        this.log.info(`Task ${taskId} completed ✅ (agents: ${respondedAgents.join(', ')})`);
    }

    /**
     * Parse @agent delegations from the AI response.
     */
    _parseDelegations(text) {
        const delegations = [];
        const agentNames = ['CodeAgent', 'TestAgent', 'DocsAgent', 'ReviewAgent'];

        for (const name of agentNames) {
            const regex = new RegExp(
                `@${name}[,:\\\\s]+(.+?)(?=\\\\n@(?:CodeAgent|TestAgent|DocsAgent|ReviewAgent)|$)`,
                'gis'
            );
            const match = regex.exec(text);
            if (match) {
                const instruction = match[1].trim();
                if (instruction.length > 5) {
                    delegations.push({ agent: name, instruction });
                }
            }
        }

        // Fallback: simpler line-based parsing
        if (delegations.length === 0) {
            for (const name of agentNames) {
                if (text.toLowerCase().includes(name.toLowerCase())) {
                    const lines = text.split('\n');
                    for (const line of lines) {
                        if (line.toLowerCase().includes(name.toLowerCase())) {
                            const instruction = line.replace(new RegExp(`@?${name}[,:]?\\s*`, 'gi'), '').trim();
                            if (instruction.length > 5) {
                                delegations.push({ agent: name, instruction });
                                break;
                            }
                        }
                    }
                }
            }
        }

        return delegations;
    }

    /**
     * Ensure the full pipeline is delegated.
     * Concise auto-generated instructions to save tokens.
     */
    _ensureFullPipeline(delegations, userTask) {
        const existing = new Set(delegations.map(d => d.agent));
        const shortTask = userTask.slice(0, 100);

        if (!existing.has('TestAgent')) {
            this.log.warn('TestAgent was not delegated — auto-adding');
            delegations.push({
                agent: 'TestAgent',
                instruction: `Write and execute tests for the code created for: "${shortTask}". Cover happy path, errors, edge cases, security.`,
            });
        }

        if (!existing.has('DocsAgent')) {
            this.log.warn('DocsAgent was not delegated — auto-adding');
            delegations.push({
                agent: 'DocsAgent',
                instruction: `Write docs for: "${shortTask}". Include overview, usage, and file structure.`,
            });
        }

        if (!existing.has('ReviewAgent')) {
            this.log.warn('ReviewAgent was not delegated — auto-adding');
            delegations.push({
                agent: 'ReviewAgent',
                instruction: `Review all work from CodeAgent, TestAgent, and DocsAgent. Check quality, security, and best practices.`,
            });
        }

        return delegations;
    }

    /**
     * Generate fallback delegations — ultimate safety net.
     * Kept concise to save tokens.
     */
    _generateFallbackDelegations(userTask) {
        const shortTask = userTask.slice(0, 200);
        this.log.warn(`Generating fallback delegations for: "${shortTask}"`);

        const lower = userTask.toLowerCase();
        let langHint = 'HTML/CSS/JS';
        if (lower.includes('python') || lower.includes('.py')) langHint = 'Python';
        else if (lower.includes('react') || lower.includes('jsx')) langHint = 'React';
        else if (lower.includes('typescript') || lower.includes('.ts')) langHint = 'TypeScript';
        else if (lower.includes('node') || lower.includes('express')) langHint = 'Node.js';

        return [
            {
                agent: 'CodeAgent',
                instruction: `Build: "${shortTask}". Use ${langHint}. Create multi-file, production-quality code. Push as GitHub PR.`,
            },
            {
                agent: 'TestAgent',
                instruction: `Write and execute tests for the code. Cover happy path, errors, edge cases. Run them in sandbox.`,
            },
            {
                agent: 'DocsAgent',
                instruction: `Write docs: overview, file structure, usage instructions, and setup steps.`,
            },
            {
                agent: 'ReviewAgent',
                instruction: `Review all work. Check code quality, test coverage, docs accuracy, security, and best practices.`,
            },
        ];
    }

    /**
     * Parse @HUMAN escalation from the AI response.
     */
    _parseHumanEscalation(text) {
        const match = text.match(/@HUMAN\s+([\s\S]+?)(?=\n@(?:CodeAgent|TestAgent|DocsAgent|ReviewAgent)|$)/i);
        if (match) {
            return match[1].trim();
        }
        return null;
    }
}

export default OrchestratorAgent;
