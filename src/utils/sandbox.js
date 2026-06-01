import { createContext, Script } from 'node:vm';
import { spawn } from 'node:child_process';
import { writeFileSync, unlinkSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger } from './logger.js';
import settings from '../config/settings.js';

const log = createLogger('Sandbox', settings.logLevel);

const SANDBOX_DIR = join(settings.rootDir, 'data', '.sandbox');
const TIMEOUT_MS = 15_000;  // 15 second max execution
const MAX_OUTPUT = 8_000;   // 8 KB max output

/**
 * Ensure the sandbox temp directory exists.
 */
function ensureSandboxDir() {
    if (!existsSync(SANDBOX_DIR)) {
        mkdirSync(SANDBOX_DIR, { recursive: true });
    }
}

/**
 * Truncate output to a safe size for posting in chat.
 */
function truncateOutput(text, maxLen = MAX_OUTPUT) {
    if (text.length <= maxLen) return text;
    return text.slice(0, maxLen) + `\n... (truncated, ${text.length} chars total)`;
}

/**
 * Run JavaScript code in a sandboxed Node.js vm context.
 * - No access to require, process, fs, net, etc.
 * - Strict timeout enforcement
 * - Console output is captured
 *
 * @param {string} code - JavaScript code to execute
 * @returns {Promise<{success: boolean, output: string, error: string|null, durationMs: number}>}
 */
export async function runJavaScript(code) {
    const start = Date.now();
    const logs = [];

    try {
        // Create a minimal sandbox context
        const sandbox = {
            console: {
                log: (...args) => logs.push(args.map(String).join(' ')),
                error: (...args) => logs.push('[ERROR] ' + args.map(String).join(' ')),
                warn: (...args) => logs.push('[WARN] ' + args.map(String).join(' ')),
                info: (...args) => logs.push(args.map(String).join(' ')),
            },
            setTimeout: (fn, ms) => {
                if (ms > 5000) ms = 5000; // Cap timeouts
                return globalThis.setTimeout(fn, ms);
            },
            clearTimeout: globalThis.clearTimeout,
            JSON,
            Math,
            Date,
            Array,
            Object,
            String,
            Number,
            Boolean,
            Map,
            Set,
            RegExp,
            Error,
            TypeError,
            RangeError,
            Promise,
            Symbol,
            parseInt,
            parseFloat,
            isNaN,
            isFinite,
            encodeURIComponent,
            decodeURIComponent,
            // Explicitly block dangerous APIs
            require: undefined,
            process: undefined,
            global: undefined,
            globalThis: undefined,
            __dirname: undefined,
            __filename: undefined,
            import: undefined,
        };

        const ctx = createContext(sandbox);
        const script = new Script(code, {
            filename: 'sandbox.js',
            timeout: TIMEOUT_MS,
        });

        const result = script.runInContext(ctx, { timeout: TIMEOUT_MS });

        // If the code returns a value, log it
        if (result !== undefined) {
            logs.push(`→ ${typeof result === 'object' ? JSON.stringify(result, null, 2) : String(result)}`);
        }

        return {
            success: true,
            output: truncateOutput(logs.join('\n')),
            error: null,
            durationMs: Date.now() - start,
        };
    } catch (err) {
        return {
            success: false,
            output: truncateOutput(logs.join('\n')),
            error: err.message || String(err),
            durationMs: Date.now() - start,
        };
    }
}

/**
 * Run code as a child process (supports any language with a local interpreter).
 * - Creates a temp file, executes it, captures stdout/stderr
 * - Enforced timeout via kill
 * - Temp file is cleaned up after execution
 *
 * @param {string} code - Source code to execute
 * @param {string} language - 'javascript'|'python'|'bash'|'node'
 * @returns {Promise<{success: boolean, output: string, error: string|null, durationMs: number}>}
 */
export async function runInProcess(code, language = 'javascript') {
    ensureSandboxDir();

    const id = randomUUID().slice(0, 8);
    const ext = { javascript: 'mjs', node: 'mjs', python: 'py', bash: 'sh', sh: 'sh' }[language] || 'txt';
    const tmpFile = join(SANDBOX_DIR, `run_${id}.${ext}`);

    // Determine the command to run the file
    const commands = {
        javascript: ['node', ['--experimental-vm-modules', tmpFile]],
        node: ['node', [tmpFile]],
        python: ['python', [tmpFile]],
        bash: ['bash', [tmpFile]],
        sh: ['sh', [tmpFile]],
    };

    const [cmd, args] = commands[language] || commands.javascript;

    return new Promise((resolve) => {
        const start = Date.now();

        try {
            writeFileSync(tmpFile, code, 'utf-8');
        } catch (err) {
            resolve({
                success: false,
                output: '',
                error: `Could not write temp file: ${err.message}`,
                durationMs: Date.now() - start,
            });
            return;
        }

        let stdout = '';
        let stderr = '';
        let killed = false;

        const child = spawn(cmd, args, {
            cwd: SANDBOX_DIR,
            timeout: TIMEOUT_MS,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                // Minimal env — no secrets, no PATH to sensitive binaries
                PATH: process.env.PATH,
                HOME: SANDBOX_DIR,
                NODE_ENV: 'sandbox',
            },
        });

        const timer = setTimeout(() => {
            killed = true;
            child.kill('SIGKILL');
        }, TIMEOUT_MS);

        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
            if (stdout.length > MAX_OUTPUT * 2) {
                killed = true;
                child.kill('SIGKILL');
            }
        });

        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
            if (stderr.length > MAX_OUTPUT * 2) {
                killed = true;
                child.kill('SIGKILL');
            }
        });

        child.on('close', (exitCode) => {
            clearTimeout(timer);

            // Clean up temp file
            try { unlinkSync(tmpFile); } catch { /* ignore */ }

            const output = truncateOutput(stdout);
            const errorOutput = stderr.trim();

            if (killed) {
                resolve({
                    success: false,
                    output,
                    error: 'Execution timed out or output too large (killed after 15s)',
                    durationMs: Date.now() - start,
                });
            } else if (exitCode !== 0) {
                resolve({
                    success: false,
                    output,
                    error: truncateOutput(errorOutput || `Process exited with code ${exitCode}`),
                    durationMs: Date.now() - start,
                });
            } else {
                resolve({
                    success: true,
                    output,
                    error: errorOutput ? truncateOutput(errorOutput) : null,
                    durationMs: Date.now() - start,
                });
            }
        });

        child.on('error', (err) => {
            clearTimeout(timer);
            try { unlinkSync(tmpFile); } catch { /* ignore */ }
            resolve({
                success: false,
                output: '',
                error: `Could not spawn ${cmd}: ${err.message}`,
                durationMs: Date.now() - start,
            });
        });
    });
}

/**
 * Smart runner — picks the right execution strategy based on language.
 * For JavaScript: tries in-vm first (faster, more isolated), falls back to child process.
 * For Python/bash: always uses child process.
 *
 * @param {string} code - Code to run
 * @param {string} language - Language identifier
 * @returns {Promise<{success: boolean, output: string, error: string|null, durationMs: number, method: string}>}
 */
export async function runCode(code, language = 'javascript') {
    const lang = language.toLowerCase();
    log.info(`Running ${lang} code (${code.length} chars)...`);

    let result;

    if (['javascript', 'js'].includes(lang)) {
        // Try VM sandbox first — faster and more isolated
        result = await runJavaScript(code);
        result.method = 'vm-sandbox';

        // If VM fails due to unsupported APIs (require, fetch, etc.), try child process
        if (!result.success && result.error?.includes('is not defined')) {
            log.info('VM sandbox failed — retrying as child process...');
            result = await runInProcess(code, 'node');
            result.method = 'child-process';
        }
    } else if (['python', 'py'].includes(lang)) {
        result = await runInProcess(code, 'python');
        result.method = 'child-process';
    } else if (['bash', 'sh', 'shell'].includes(lang)) {
        result = await runInProcess(code, 'bash');
        result.method = 'child-process';
    } else if (['node', 'nodejs'].includes(lang)) {
        result = await runInProcess(code, 'node');
        result.method = 'child-process';
    } else {
        result = {
            success: false,
            output: '',
            error: `Unsupported language: ${lang}. Supported: javascript, python, bash`,
            durationMs: 0,
            method: 'none',
        };
    }

    const emoji = result.success ? '✅' : '❌';
    log.info(`${emoji} ${lang} execution finished in ${result.durationMs}ms (${result.method})`);

    return result;
}

/**
 * Format sandbox results for display in chat.
 */
export function formatResult(result, language = 'javascript') {
    const parts = [];

    parts.push(`**Execution:** ${result.success ? '✅ Passed' : '❌ Failed'} (${result.durationMs}ms, ${result.method})`);

    if (result.output) {
        parts.push(`**Output:**\n\`\`\`\n${result.output}\n\`\`\``);
    }

    if (result.error) {
        parts.push(`**Error:**\n\`\`\`\n${result.error}\n\`\`\``);
    }

    return parts.join('\n\n');
}

export default { runCode, runJavaScript, runInProcess, formatResult };
