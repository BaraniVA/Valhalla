import { Client, GatewayIntentBits, Partials } from 'discord.js';
import { createLogger } from '../utils/logger.js';
import settings from '../config/settings.js';

const log = createLogger('System', settings.logLevel);

/**
 * Discord Bot Manager — creates and manages 5 separate Discord bot clients.
 * Each agent has its own bot with a unique token, name, and avatar.
 */
class DiscordBotManager {
    constructor() {
        this.bots = new Map(); // agentName -> { client, ready }
        this.messageHandler = null;
    }

    /**
     * Register a message handler that receives all incoming messages.
     * @param {Function} handler - (message, platform) => void
     */
    onMessage(handler) {
        this.messageHandler = handler;
    }

    /**
     * Initialize all 5 Discord bot clients.
     */
    async initialize() {
        const botConfigs = [
            { name: 'Orchestrator', token: settings.discord.orchestratorToken },
            { name: 'CodeAgent', token: settings.discord.codeAgentToken },
            { name: 'TestAgent', token: settings.discord.testAgentToken },
            { name: 'DocsAgent', token: settings.discord.docsAgentToken },
            { name: 'ReviewAgent', token: settings.discord.reviewAgentToken },
        ];

        for (const config of botConfigs) {
            if (!config.token || config.token.startsWith('your')) {
                log.warn(`Skipping Discord bot "${config.name}" — no token provided`);
                continue;
            }

            const client = new Client({
                intents: [
                    GatewayIntentBits.Guilds,
                    GatewayIntentBits.GuildMessages,
                    GatewayIntentBits.MessageContent,
                    GatewayIntentBits.DirectMessages,
                ],
                partials: [Partials.Channel, Partials.Message],
            });

            client.once('ready', () => {
                log.info(`Discord bot "${config.name}" online as ${client.user.tag}`);
            });

            // All bots listen for mentions from USERS.
            // The Orchestrator handles general messages.
            // Other agent bots handle direct @mentions for direct agent calling.
            client.on('messageCreate', (message) => {
                // Ignore messages from any bot
                if (message.author.bot) return;

                const mentioned = message.mentions.users.has(client.user.id);
                const isDM = !message.guild;

                if (config.name === 'Orchestrator') {
                    // Orchestrator responds when mentioned or in DM
                    if (!mentioned && !isDM) return;
                } else {
                    // Specialist agents only respond when directly mentioned
                    if (!mentioned) return;
                }

                // Clean the mention from the message content
                let content = message.content
                    .replace(/<@!?\d+>/g, '')
                    .trim();

                if (!content) return;

                // For specialist bot mentions, prepend the agent name
                // so the message router in index.js can detect the direct call
                if (config.name !== 'Orchestrator') {
                    content = `@${config.name} ${content}`;
                }

                const msgData = {
                    platform: 'discord',
                    channelId: message.channel.id,
                    userId: message.author.id,
                    userName: message.author.username,
                    content,
                    raw: message,
                };

                if (this.messageHandler) {
                    this.messageHandler(msgData);
                }
            });

            try {
                await client.login(config.token);
                this.bots.set(config.name, { client, ready: true });
            } catch (err) {
                log.error(`Failed to start Discord bot "${config.name}": ${err.message}`);
                this.bots.set(config.name, { client: null, ready: false });
            }
        }

        log.info(`Discord: ${[...this.bots.values()].filter(b => b.ready).length}/5 bots online`);
    }

    /**
     * Send a message to a Discord channel from a specific agent's bot.
     * @param {string} channelId
     * @param {string} agentName
     * @param {string} content
     */
    async sendMessage(channelId, agentName, content) {
        const bot = this.bots.get(agentName);
        if (!bot || !bot.ready) {
            // Fallback to Orchestrator bot if the specific agent bot isn't available
            const fallback = this.bots.get('Orchestrator');
            if (fallback?.ready) {
                const channel = await fallback.client.channels.fetch(channelId);
                await channel.send(`**[${agentName}]** ${content}`);
                return;
            }
            log.error(`Cannot send message — no Discord bot available for "${agentName}"`);
            return;
        }

        try {
            const channel = await bot.client.channels.fetch(channelId);
            // Split long messages (Discord limit: 2000 chars)
            if (content.length > 1900) {
                const chunks = this._splitMessage(content, 1900);
                for (const chunk of chunks) {
                    await channel.send(chunk);
                }
            } else {
                await channel.send(content);
            }
        } catch (err) {
            log.error(`Discord send error (${agentName}): ${err.message}`);
        }
    }

    _splitMessage(text, maxLen) {
        const chunks = [];
        while (text.length > 0) {
            if (text.length <= maxLen) {
                chunks.push(text);
                break;
            }
            // Try to break at a newline
            let splitAt = text.lastIndexOf('\n', maxLen);
            if (splitAt === -1 || splitAt < maxLen / 2) splitAt = maxLen;
            chunks.push(text.slice(0, splitAt));
            text = text.slice(splitAt);
        }
        return chunks;
    }

    /**
     * Graceful shutdown.
     */
    async shutdown() {
        for (const [name, bot] of this.bots) {
            if (bot.client) {
                log.info(`Shutting down Discord bot "${name}"...`);
                bot.client.destroy();
            }
        }
    }
}

export default DiscordBotManager;
