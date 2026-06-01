import pkg from '@slack/bolt';
const { App } = pkg;
import { createLogger } from '../utils/logger.js';
import settings from '../config/settings.js';

const log = createLogger('System', settings.logLevel);

/**
 * Slack Bot Manager — uses a single Slack app with Bolt SDK.
 * In Slack, agents are represented as different bot personas
 * by posting messages with custom username and icon_emoji overrides.
 */
class SlackBotManager {
    constructor() {
        this.app = null;
        this.messageHandler = null;
        this.botUserId = null;

        // Agent personas for Slack messages
        this.personas = {
            Orchestrator: { username: 'OrchestratorAgent', icon_emoji: ':dart:' },
            CodeAgent: { username: 'CodeAgent', icon_emoji: ':computer:' },
            TestAgent: { username: 'TestAgent', icon_emoji: ':test_tube:' },
            DocsAgent: { username: 'DocsAgent', icon_emoji: ':memo:' },
            ReviewAgent: { username: 'ReviewAgent', icon_emoji: ':mag:' },
        };
    }

    /**
     * Register a message handler.
     * @param {Function} handler - (message, platform) => void
     */
    onMessage(handler) {
        this.messageHandler = handler;
    }

    /**
     * Initialize the Slack Bolt app with Socket Mode.
     */
    async initialize() {
        try {
            this.app = new App({
                token: settings.slack.botToken,
                appToken: settings.slack.appToken,
                signingSecret: settings.slack.signingSecret,
                socketMode: true,
            });

            // Get bot's own user ID to avoid self-replies
            const authResult = await this.app.client.auth.test({
                token: settings.slack.botToken,
            });
            this.botUserId = authResult.user_id;
            log.info(`Slack bot connected as <@${this.botUserId}> (${authResult.user})`);

            // Listen for app mentions (@OrchestratorAgent in channels)
            this.app.event('app_mention', async ({ event, say }) => {
                await this._handleEvent(event, say);
            });

            // Listen for direct messages
            this.app.event('message', async ({ event, say }) => {
                // Only handle DMs (no subtype = real user message)
                if (event.channel_type === 'im' && !event.subtype && event.user !== this.botUserId) {
                    await this._handleEvent(event, say);
                }
            });

            // Start the app
            await this.app.start();
            log.info('Slack bot is running in Socket Mode ✅');
        } catch (err) {
            log.error(`Failed to start Slack bot: ${err.message}`);
            throw err;
        }
    }

    async _handleEvent(event) {
        // Clean bot mention from message
        const content = event.text
            .replace(/<@[A-Z0-9]+>/g, '')
            .trim();

        if (!content) return;

        // Look up the user's display name
        let userName = event.user;
        try {
            const userInfo = await this.app.client.users.info({
                token: settings.slack.botToken,
                user: event.user,
            });
            userName = userInfo.user.real_name || userInfo.user.name;
        } catch {
            // Use user ID as fallback
        }

        const msgData = {
            platform: 'slack',
            channelId: event.channel,
            userId: event.user,
            userName,
            content,
            threadTs: event.thread_ts || event.ts, // Reply in thread
            raw: event,
        };

        if (this.messageHandler) {
            this.messageHandler(msgData);
        }
    }

    /**
     * Send a message to a Slack channel from a specific agent persona.
     * Uses chat.postMessage with username/icon override to mimic different agents.
     * @param {string} channelId
     * @param {string} agentName
     * @param {string} content
     * @param {string} [threadTs] - Thread timestamp for threaded replies
     */
    async sendMessage(channelId, agentName, content, threadTs) {
        if (!this.app) {
            log.error('Slack app not initialized');
            return;
        }

        const persona = this.personas[agentName] || this.personas.Orchestrator;

        try {
            await this.app.client.chat.postMessage({
                token: settings.slack.botToken,
                channel: channelId,
                text: content,
                username: persona.username,
                icon_emoji: persona.icon_emoji,
                ...(threadTs && { thread_ts: threadTs }),
            });
        } catch (err) {
            log.error(`Slack send error (${agentName}): ${err.message}`);
        }
    }

    /**
     * Send a rich message with blocks (for formatted output).
     */
    async sendRichMessage(channelId, agentName, text, blocks, threadTs) {
        if (!this.app) return;

        const persona = this.personas[agentName] || this.personas.Orchestrator;

        try {
            await this.app.client.chat.postMessage({
                token: settings.slack.botToken,
                channel: channelId,
                text, // Fallback text
                blocks,
                username: persona.username,
                icon_emoji: persona.icon_emoji,
                ...(threadTs && { thread_ts: threadTs }),
            });
        } catch (err) {
            log.error(`Slack rich send error (${agentName}): ${err.message}`);
        }
    }

    /**
     * Graceful shutdown.
     */
    async shutdown() {
        if (this.app) {
            log.info('Shutting down Slack bot...');
            await this.app.stop();
        }
    }
}

export default SlackBotManager;
