import settings, { validateSettings } from './config/settings.js';
import { createLogger } from './utils/logger.js';
import { getStateManager } from './utils/stateManager.js';

// AI Clients
import mistralClient from './ai/mistralClient.js';
import ollamaClient from './ai/ollamaClient.js';
import groqClient from './ai/groqClient.js';
import geminiClient from './ai/geminiClient.js';
import nvidiaClient from './ai/nvidiaClient.js';

// GitHub
import github from './github/githubService.js';
import repoCache from './utils/repoCache.js';

// Platform Managers
import DiscordBotManager from './discord/botManager.js';
import SlackBotManager from './slack/botManager.js';

// Agents
import OrchestratorAgent from './agents/orchestratorAgent.js';
import CodeAgent from './agents/codeAgent.js';
import TestAgent from './agents/testAgent.js';
import DocsAgent from './agents/docsAgent.js';
import ReviewAgent from './agents/reviewAgent.js';

const log = createLogger('System', settings.logLevel);

// ─── Global State ───

let discordManager = null;
let slackManager = null;
let agents = {};

// ─── Unified Messenger ───

/**
 * Platform-agnostic messenger that routes messages to
 * the correct platform (Slack or Discord).
 */
const messenger = {
    async sendMessage(channelId, agentName, content, threadTs) {
        // Determine which platform to use based on the channel
        // Discord channel IDs are numeric strings, Slack uses alphanumeric
        const isSlackChannel = /^[A-Z]/.test(channelId);

        if (isSlackChannel && slackManager) {
            await slackManager.sendMessage(channelId, agentName, content, threadTs);
        } else if (discordManager) {
            await discordManager.sendMessage(channelId, agentName, content);
        } else {
            log.warn(`No platform available to send message to channel ${channelId}`);
        }
    },
};

// ─── Agent Initialization ───

function initializeAgents() {
    agents = {
        Orchestrator: new OrchestratorAgent({
            aiClient: mistralClient,
            messenger,
        }),
        CodeAgent: new CodeAgent({
            aiClient: ollamaClient,
            messenger,
        }),
        TestAgent: new TestAgent({
            aiClient: groqClient,
            messenger,
        }),
        DocsAgent: new DocsAgent({
            aiClient: geminiClient,
            messenger,
        }),
        ReviewAgent: new ReviewAgent({
            aiClient: nvidiaClient,
            messenger,
        }),
    };

    log.info('All 5 agents initialized');
    return agents;
}

// ─── Agent Execution Order ───

/**
 * Defines the execution priority for each agent.
 * Lower number = runs first. Agents execute sequentially so each
 * step can build on the work of the previous one:
 *   1. CodeAgent   — writes the code
 *   2. TestAgent   — writes tests for the code
 *   3. DocsAgent   — documents the code and tests
 *   4. ReviewAgent — reviews ALL previous agents' work (code + tests + docs)
 */
const AGENT_EXECUTION_ORDER = {
    CodeAgent: 1,
    TestAgent: 2,
    DocsAgent: 3,
    ReviewAgent: 4,
};

// ─── Message Handler ───

/**
 * Detect if the user is directly calling a specific agent.
 * Supports: "@CodeAgent ...", "CodeAgent ...", "@codeagent ...", etc.
 * Returns the agent name if matched, null otherwise.
 */
function detectDirectAgentCall(content) {
    const agentNames = ['CodeAgent', 'TestAgent', 'DocsAgent', 'ReviewAgent'];
    const lower = content.toLowerCase();

    for (const name of agentNames) {
        // Match @AgentName or AgentName at start, or anywhere with @
        if (
            lower.startsWith(`@${name.toLowerCase()}`) ||
            lower.startsWith(name.toLowerCase()) ||
            lower.includes(`@${name.toLowerCase()}`)
        ) {
            return name;
        }
    }
    return null;
}

/**
 * Strip the agent mention from the message content.
 */
function stripAgentMention(content, agentName) {
    return content
        .replace(new RegExp(`@?${agentName}[,:]?\\s*`, 'gi'), '')
        .trim();
}

/**
 * Format agent output for professional presentation.
 * Structures raw AI output into clean sections.
 */
function formatAgentOutput(agentName, emoji, rawOutput) {
    // Don't double-format if already has the emoji prefix
    if (rawOutput.startsWith(emoji)) {
        rawOutput = rawOutput.slice(emoji.length).trim();
    }

    const divider = '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━';
    const header = `${emoji} **${agentName}**`;

    // For short responses (no code blocks), keep it simple
    if (rawOutput.length < 300 && !rawOutput.includes('```')) {
        return `${header}\n${rawOutput}`;
    }

    // Structure longer responses with visual hierarchy
    return `${divider}\n${header}\n${divider}\n\n${rawOutput}`;
}

/**
 * Central message handler — receives messages from all platforms
 * and routes them through the agent system.
 *
 * Routing logic:
 * 1. If user directly @mentions an agent (e.g. "@CodeAgent create a login page")
 *    → Route directly to that agent, skip orchestrator delegation flow
 * 2. Otherwise → Route through Orchestrator for full pipeline execution
 */
async function handleIncomingMessage(msgData) {
    const { content, channelId, userName, threadTs, platform } = msgData;

    log.info(`[${platform}] ${userName}: "${content}"`);

    // ─── Direct Agent Calling ───
    // Detect if user is calling a specific agent directly
    const directAgent = detectDirectAgentCall(content);

    if (directAgent) {
        const agent = agents[directAgent];
        if (!agent) {
            log.warn(`Direct call to unknown agent: ${directAgent}`);
            await messenger.sendMessage(
                channelId,
                'System',
                `⚠️ Agent "${directAgent}" is not available.`,
                threadTs
            );
            return;
        }

        const task = stripAgentMention(content, directAgent);
        if (!task) {
            await messenger.sendMessage(
                channelId,
                agent.name,
                formatAgentOutput(agent.name, agent.emoji, `Hey **${userName}**! What would you like me to do? Just tell me your task.`),
                threadTs
            );
            return;
        }

        log.info(`Direct call to ${directAgent}: "${task}"`);
        await messenger.sendMessage(
            channelId,
            agent.name,
            formatAgentOutput(agent.name, agent.emoji, `On it, **${userName}**! Working on your request...`),
            threadTs
        );

        try {
            const result = await agent.handleTask({
                content: task,
                channelId,
                userName,
                threadTs,
                platform,
                originalTask: task,
            });

            // If it's CodeAgent and returned PR info, the agent already posted
            // For other agents, format and post the summary
            if (result && typeof result === 'object' && result.summary) {
                log.info(`${directAgent} completed: ${result.summary}`);
            }
        } catch (err) {
            log.error(`Direct ${directAgent} call failed: ${err.message}`);
            await messenger.sendMessage(
                channelId,
                agent.name,
                formatAgentOutput(agent.name, agent.emoji, `❌ Sorry, I hit an error: ${err.message}`),
                threadTs
            );
        }
        return;
    }

    // ─── Orchestrator Pipeline ───
    // Route to Orchestrator for task analysis and full pipeline
    const orchestrator = agents.Orchestrator;
    let result;
    try {
        result = await orchestrator.handleTask({
            content,
            channelId,
            userName,
            threadTs,
            platform,
        });
    } catch (err) {
        log.error(`Orchestrator failed critically: ${err.message}`);
        await messenger.sendMessage(
            channelId,
            'System',
            `⚠️ The Orchestrator encountered an unexpected error. Please try again. Error: ${err.message}`,
            threadTs
        );
        return;
    }

    if (!result || !result.delegations || result.delegations.length === 0) {
        log.info('No delegations produced — task handled directly by Orchestrator');
        return;
    }

    // Sort delegations by priority: Code → Test → Docs → Review
    const sortedDelegations = [...result.delegations].sort(
        (a, b) => (AGENT_EXECUTION_ORDER[a.agent] || 99) - (AGENT_EXECUTION_ORDER[b.agent] || 99)
    );

    // Execute delegations sequentially in the correct order.
    // Each agent receives a summary of previous agent results so
    // it can build on prior work (e.g., TestAgent sees CodeAgent's output).
    const pipelineResults = [];

    // Announce pipeline start
    const agentList = sortedDelegations.map(d => {
        const a = agents[d.agent];
        return a ? `${a.emoji} ${a.name}` : d.agent;
    }).join(' → ');
    await messenger.sendMessage(
        channelId,
        'Orchestrator',
        `🎯 **Pipeline started:** ${agentList}\n_Each agent builds on the previous one's work._`,
        threadTs
    );

    for (const delegation of sortedDelegations) {
        const agent = agents[delegation.agent];
        if (!agent) {
            log.warn(`Unknown agent: ${delegation.agent}`);
            continue;
        }

        // Build compact context from previous agents — only summaries, not full output
        const priorContext = pipelineResults.length > 0
            ? '\n\n--- Previous agent results for context ---\n' +
              pipelineResults.map(r => {
                  // Truncate long summaries to save tokens
                  const short = r.summary.length > 300
                      ? r.summary.slice(0, 300) + '...'
                      : r.summary;
                  return `**${r.agent}:** ${short}`;
              }).join('\n')
            : '';

        log.info(`Delegating to ${delegation.agent}: "${delegation.instruction}"`);

        // Announce which agent is working now
        await messenger.sendMessage(
            channelId,
            'Orchestrator',
            `⏳ **${agent.emoji} ${agent.name}** is now working...`,
            threadTs
        );

        const agentResult = await executeAgentTask(agent, {
            taskId: result.taskId,
            content: delegation.instruction + priorContext,
            channelId,
            threadTs,
            userName,
            platform,
            originalTask: content,
        });

        pipelineResults.push({
            agent: delegation.agent,
            summary: agentResult || 'Completed',
        });
    }
}

/**
 * Execute a delegated task and report back to the orchestrator.
 * Returns a summary string for the pipeline context.
 * Never throws — failures are reported gracefully.
 */
async function executeAgentTask(agent, context) {
    try {
        const result = await agent.handleTask(context);

        // Report back to orchestrator
        const orchestrator = agents.Orchestrator;
        const summary = typeof result === 'string'
            ? result
            : (result.summary || result.error || 'Task completed');

        await orchestrator.handleAgentResponse(
            context.taskId,
            agent.name,
            summary,
            context.channelId,
            context.threadTs
        );

        return summary;
    } catch (err) {
        log.error(`Agent ${agent.name} failed: ${err.message}`);

        const failureSummary = `Failed: ${err.message}`;

        // Report failure but don't crash the pipeline
        try {
            const orchestrator = agents.Orchestrator;
            await orchestrator.handleAgentResponse(
                context.taskId,
                agent.name,
                failureSummary,
                context.channelId,
                context.threadTs
            );
        } catch (reportErr) {
            log.error(`Could not report failure to orchestrator: ${reportErr.message}`);
        }

        return failureSummary;
    }
}

// ─── Startup ───

async function start() {
    console.log(`
╔══════════════════════════════════════════════════════╗
║                                                      ║
║     ⚔️  VALHALLA — Multi-Agent Dev Assistant  ⚔️      ║
║                                                      ║
║     Pipeline: 💻 Code → 🧪 Test → 📝 Docs → 🔍 Review ║
║     🎯 Orchestrator coordinates all agents           ║
║                                                      ║
║     ✨ Direct agent calling: @CodeAgent, @TestAgent   ║
║     🤔 Human escalation for complex tasks            ║
║                                                      ║
╚══════════════════════════════════════════════════════╝
  `);

    // Validate configuration
    log.info('Validating configuration...');
    validateSettings();

    // Initialize state manager
    log.info('Initializing state manager...');
    getStateManager();

    // Initialize agents
    log.info('Initializing agents...');
    initializeAgents();

    // Check GitHub connectivity
    log.info('Checking GitHub connectivity...');
    const githubOk = await github.validateConnection();
    if (!githubOk) {
        log.warn('GitHub is not configured correctly — agents will not be able to create branches/PRs');
    }

    // Warm the repo cache — agents will have instant access to repo structure
    if (githubOk) {
        log.info('Warming repo cache...');
        try {
            await repoCache.refresh();
            log.info('Repo cache warmed — agents have project context');
        } catch (err) {
            log.warn(`Could not warm repo cache: ${err.message}`);
        }
    }

    // Check Ollama health (for CodeAgent)
    log.info('Checking Ollama availability...');
    const ollamaOk = await ollamaClient.healthCheck();
    if (!ollamaOk) {
        log.warn('Ollama is not available — CodeAgent will have limited functionality');
    }

    // Start platforms
    const platform = settings.platform;

    if (platform === 'slack' || platform === 'both') {
        log.info('Starting Slack bot...');
        slackManager = new SlackBotManager();
        slackManager.onMessage(handleIncomingMessage);
        await slackManager.initialize();
    }

    if (platform === 'discord' || platform === 'both') {
        log.info('Starting Discord bots...');
        discordManager = new DiscordBotManager();
        discordManager.onMessage(handleIncomingMessage);
        await discordManager.initialize();
    }

    log.info('🚀 Valhalla is online and ready for tasks!');
    log.info(`Platform: ${platform}`);
    log.info(`State file: ${settings.stateFile}`);
}

// ─── Graceful Shutdown ───

async function shutdown() {
    log.info('Shutting down Valhalla...');

    if (discordManager) await discordManager.shutdown();
    if (slackManager) await slackManager.shutdown();

    log.info('Valhalla shut down gracefully. See you in the halls! ⚔️');
    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (err) => {
    log.error(`Unhandled rejection: ${err.message}`);
});

// ─── Run ───

start().catch((err) => {
    log.error(`Fatal startup error: ${err.message}`);
    console.error(err);
    process.exit(1);
});
