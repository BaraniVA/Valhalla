import Groq from 'groq-sdk';
import { createLogger } from '../utils/logger.js';
import settings from '../config/settings.js';

const log = createLogger('TestAgent', settings.logLevel);

let client = null;

function getClient() {
    if (!client) {
        client = new Groq({ apiKey: settings.ai.groq.apiKey });
    }
    return client;
}

/**
 * Retry wrapper for AI calls with exponential backoff.
 */
async function withRetry(fn, maxRetries = 3) {
    let lastErr;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            const status = err.status || err.statusCode;
            const retryable = !status || status === 429 || status >= 500;
            if (!retryable || attempt === maxRetries) throw err;
            const delay = Math.min(1000 * Math.pow(2, attempt - 1), 8000);
            log.warn(`Groq attempt ${attempt}/${maxRetries} failed (${status || 'network'}), retrying in ${delay}ms…`);
            await new Promise(r => setTimeout(r, delay));
        }
    }
    throw lastErr;
}

/**
 * Chat with Groq API (used by TestAgent).
 * Includes retry logic and response validation.
 * @param {Array<{role: string, content: string}>} messages
 * @param {object} [options]
 * @returns {Promise<string>}
 */
export async function chat(messages, options = {}) {
    return withRetry(async () => {
        const response = await getClient().chat.completions.create({
            model: options.model || settings.ai.groq.model,
            messages,
            temperature: options.temperature ?? 0.5,
            max_tokens: options.maxTokens ?? 4096,
        });

        const content = response.choices?.[0]?.message?.content;
        if (!content || content.trim().length === 0) {
            throw new Error('Groq returned an empty response');
        }
        return content;
    });
}

export default { chat };
