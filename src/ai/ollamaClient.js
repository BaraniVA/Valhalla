import { createLogger } from '../utils/logger.js';
import settings from '../config/settings.js';

const log = createLogger('CodeAgent', settings.logLevel);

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
            if (attempt === maxRetries) throw err;
            const delay = Math.min(1500 * Math.pow(2, attempt - 1), 15000);
            log.warn(`Ollama attempt ${attempt}/${maxRetries} failed, retrying in ${delay}ms…`);
            await new Promise(r => setTimeout(r, delay));
        }
    }
    throw lastErr;
}

/**
 * Chat with local Ollama instance (used by CodeAgent).
 * Uses the Ollama REST API directly - no SDK needed.
 * Includes retry logic, timeout, and response validation.
 * @param {Array<{role: string, content: string}>} messages
 * @param {object} [options]
 * @returns {Promise<string>}
 */
export async function chat(messages, options = {}) {
    const url = `${settings.ai.ollama.apiUrl}/api/chat`;
    const model = options.model || settings.ai.ollama.model;

    return withRetry(async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 120000); // 2 min timeout

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model,
                    messages,
                    stream: false,
                    options: {
                        temperature: options.temperature ?? 0.3,
                        num_predict: options.maxTokens ?? 8192,
                    },
                }),
                signal: controller.signal,
            });

            if (!response.ok) {
                const text = await response.text();
                throw new Error(`Ollama returned ${response.status}: ${text}`);
            }

            const data = await response.json();
            const content = data.message?.content;
            if (!content || content.trim().length === 0) {
                throw new Error('Ollama returned an empty response');
            }
            return content;
        } finally {
            clearTimeout(timeout);
        }
    });
}

/**
 * Check if Ollama is running and model is available.
 * @returns {Promise<boolean>}
 */
export async function healthCheck() {
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);

        try {
            const res = await fetch(`${settings.ai.ollama.apiUrl}/api/tags`, {
                signal: controller.signal,
            });
            if (!res.ok) return false;
            const data = await res.json();
            const models = data.models?.map(m => m.name) || [];
            const modelName = settings.ai.ollama.model;
            const available = models.some(m => m.startsWith(modelName));
            if (!available) {
                log.warn(`Ollama model "${modelName}" not found. Available: ${models.join(', ')}`);
                log.warn(`Run: ollama pull ${modelName}`);
            }
            return available;
        } finally {
            clearTimeout(timeout);
        }
    } catch {
        log.warn('Ollama is not running. Start it with: ollama serve');
        return false;
    }
}

export default { chat, healthCheck };
