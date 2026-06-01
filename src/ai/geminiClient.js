import { GoogleGenAI } from '@google/genai';
import { createLogger } from '../utils/logger.js';
import settings from '../config/settings.js';

const log = createLogger('DocsAgent', settings.logLevel);

let ai = null;

function getClient() {
    if (!ai) {
        ai = new GoogleGenAI({ apiKey: settings.ai.gemini.apiKey });
    }
    return ai;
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
            const status = err.status || err.statusCode || err.code;
            const retryable = !status || status === 429 || status === 'RESOURCE_EXHAUSTED' || (typeof status === 'number' && status >= 500);
            if (!retryable || attempt === maxRetries) throw err;
            const delay = Math.min(1500 * Math.pow(2, attempt - 1), 10000);
            log.warn(`Gemini attempt ${attempt}/${maxRetries} failed (${status || 'network'}), retrying in ${delay}ms…`);
            await new Promise(r => setTimeout(r, delay));
        }
    }
    throw lastErr;
}

/**
 * Chat with Google Gemini API (used by DocsAgent).
 * Uses the new @google/genai SDK (replaces deprecated @google/generative-ai).
 * Converts OpenAI-style messages to Gemini format.
 * Includes retry logic and response validation.
 * @param {Array<{role: string, content: string}>} messages
 * @param {object} [options]
 * @returns {Promise<string>}
 */
export async function chat(messages, options = {}) {
    return withRetry(async () => {
        const client = getClient();
        const model = options.model || settings.ai.gemini.model;

        // Extract system instruction
        const systemMsg = messages.find(m => m.role === 'system');
        const chatMessages = messages.filter(m => m.role !== 'system');

        // Convert OpenAI-style messages to Gemini Content format
        const contents = chatMessages.map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
        }));

        const response = await client.models.generateContent({
            model,
            contents,
            config: {
                ...(systemMsg && { systemInstruction: systemMsg.content }),
                temperature: options.temperature ?? 0.6,
                maxOutputTokens: options.maxTokens ?? 4096,
            },
        });

        const text = response.text;
        if (!text || text.trim().length === 0) {
            throw new Error('Gemini returned an empty response');
        }
        return text;
    });
}

export default { chat };
