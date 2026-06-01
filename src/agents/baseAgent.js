import { getStateManager } from '../utils/stateManager.js';
import { createLogger } from '../utils/logger.js';
import settings from '../config/settings.js';

/**
 * BaseAgent — abstract base class for all agents.
 * Provides common functionality: AI chat with retry, message handling,
 * response chunking for platform limits, and health monitoring.
 *
 * Token Efficiency Features:
 * - Truncates conversation history to keep prompts small
 * - Compresses prior agent context before passing to next agent
 * - Tracks token usage estimates per task
 */
class BaseAgent {
    /**
     * @param {object} options
     * @param {string} options.name - Agent display name
     * @param {string} options.emoji - Agent emoji for messages
     * @param {object} options.aiClient - AI provider client with chat() method
     * @param {string} options.systemPrompt - System prompt defining agent personality
     * @param {object} options.messenger - Platform messenger { sendMessage(channelId, agentName, content, threadTs) }
     */
    constructor({ name, emoji, aiClient, systemPrompt, messenger }) {
        this.name = name;
        this.emoji = emoji || '🤖';
        this.aiClient = aiClient;
        this.systemPrompt = systemPrompt;
        this.messenger = messenger;
        this.state = getStateManager();
        this.log = createLogger(name, settings.logLevel);
        this._consecutiveErrors = 0;
    }

    /**
     * Main handler — called when the agent is mentioned or delegated a sub-task.
     * Override in subclasses for specialized behavior.
     * @param {object} context - { taskId, content, channelId, threadTs, userName, platform }
     * @returns {Promise<string>} - Agent's response
     */
    async handleTask(context) {
        this.state.setAgentStatus(this.name, 'working');
        this.log.info(`Processing: "${context.content.slice(0, 100)}..."`);

        try {
            const response = await this.think(context);
            this._consecutiveErrors = 0;
            this.state.setAgentStatus(this.name, 'idle');
            return response;
        } catch (err) {
            this._consecutiveErrors++;
            this.state.setAgentStatus(this.name, 'error');
            this.log.error(`Error (streak: ${this._consecutiveErrors}): ${err.message}`);
            return `❌ Sorry, I encountered an error: ${err.message}`;
        }
    }

    /**
     * Think — send the context to the AI model and get a response.
     * Includes automatic retry on transient failures.
     *
     * Token optimization: compresses prior agent context that gets passed
     * between pipeline stages to avoid ballooning prompt sizes.
     * @param {object} context
     * @returns {Promise<string>}
     */
    async think(context) {
        // Compress the content if it has prior agent context (pipeline mode)
        const content = this._compressPriorContext(context.content);

        const messages = [
            { role: 'system', content: this.systemPrompt },
            { role: 'user', content },
        ];

        // Add conversation history if available (limited to save tokens)
        if (context.history && context.history.length > 0) {
            // Only keep last 3 history messages to limit token usage
            const recentHistory = context.history.slice(-3);
            messages.splice(1, 0, ...recentHistory);
        }

        // Log estimated prompt size
        const estimatedTokens = Math.ceil(messages.reduce((sum, m) => sum + m.content.length, 0) / 4);
        this.log.info(`Prompt size: ~${estimatedTokens} tokens (${messages.length} messages)`);

        try {
            const response = await this.aiClient.chat(messages);
            if (!response || response.trim().length === 0) {
                throw new Error(`${this.name} AI returned empty response`);
            }

            // Log response size
            const responseTokens = Math.ceil(response.length / 4);
            this.log.info(`Response size: ~${responseTokens} tokens`);

            return response;
        } catch (err) {
            this.log.error(`AI call failed: ${err.message}`);
            throw err;
        }
    }

    /**
     * Compress prior agent context to save tokens.
     * When the pipeline passes "Previous agent results" between agents,
     * it can balloon to thousands of tokens. This compresses code blocks
     * in the prior context to just summaries.
     */
    _compressPriorContext(content) {
        const priorMarker = '--- Previous agent results for context ---';
        const priorIndex = content.indexOf(priorMarker);

        if (priorIndex === -1) return content;

        const beforePrior = content.slice(0, priorIndex);
        let afterPrior = content.slice(priorIndex);

        // Replace large code blocks in prior context with compact summaries
        afterPrior = afterPrior.replace(/```[\s\S]{500,}?```/g, (match) => {
            // Count lines and extract language
            const lines = match.split('\n');
            const lang = lines[0].replace('```', '').trim() || 'code';
            return `\`\`\`${lang}\n// [${lines.length - 2} lines of ${lang} code — see CodeAgent's output above]\n\`\`\``;
        });

        // Truncate the prior context if still too long
        if (afterPrior.length > 3000) {
            afterPrior = afterPrior.slice(0, 3000) + '\n... (prior context truncated for token efficiency)';
        }

        return beforePrior + afterPrior;
    }

    /**
     * Send a response to the channel.
     * Automatically chunks long messages to avoid platform limits (2000 chars for Discord).
     * Uses professional formatting with visual structure.
     * @param {string} channelId
     * @param {string} content
     * @param {string} [threadTs]
     */
    async respond(channelId, content, threadTs) {
        // Add emoji prefix if not already present
        const hasEmoji = content.startsWith(this.emoji);
        const formatted = hasEmoji ? content : `${this.emoji} ${content}`;
        const MAX_LEN = 1900; // Leave room for formatting

        if (formatted.length <= MAX_LEN) {
            await this.messenger.sendMessage(channelId, this.name, formatted, threadTs);
            return;
        }

        // Split into chunks, respecting code blocks and newlines
        const chunks = this._chunkMessage(formatted, MAX_LEN);
        for (let i = 0; i < chunks.length; i++) {
            // Add continuation marker for multi-part messages
            const suffix = chunks.length > 1 ? `\n_(...${i + 1}/${chunks.length})_` : '';
            await this.messenger.sendMessage(channelId, this.name, chunks[i] + suffix, threadTs);
        }
    }

    /**
     * Split a long message into chunks, preserving code blocks where possible.
     */
    _chunkMessage(text, maxLen) {
        const chunks = [];
        let remaining = text;

        while (remaining.length > 0) {
            if (remaining.length <= maxLen) {
                chunks.push(remaining);
                break;
            }

            // Try to split at a newline before maxLen
            let splitAt = remaining.lastIndexOf('\n', maxLen);
            if (splitAt < maxLen * 0.3) {
                // If newline is too early, split at a space
                splitAt = remaining.lastIndexOf(' ', maxLen);
            }
            if (splitAt < maxLen * 0.3) {
                // Hard split if necessary
                splitAt = maxLen;
            }

            chunks.push(remaining.slice(0, splitAt));
            remaining = remaining.slice(splitAt).trimStart();
        }

        return chunks;
    }

    /**
     * Check if a message mentions this agent.
     * @param {string} content
     * @returns {boolean}
     */
    mentionsMe(content) {
        const lower = content.toLowerCase();
        return lower.includes(`@${this.name.toLowerCase()}`) ||
            lower.includes(this.name.toLowerCase());
    }

    /**
     * Extract the task content directed at this agent (removes @mentions).
     * @param {string} content
     * @returns {string}
     */
    extractMyTask(content) {
        return content
            .replace(new RegExp(`@?${this.name}`, 'gi'), '')
            .trim();
    }
}

export default BaseAgent;
