/**
 * Color-coded logger for multi-agent system.
 * Each agent gets a unique color for easy visual identification.
 */

const COLORS = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    white: '\x1b[37m',
    gray: '\x1b[90m',
};

const AGENT_COLORS = {
    Orchestrator: COLORS.yellow,
    CodeAgent: COLORS.cyan,
    TestAgent: COLORS.green,
    DocsAgent: COLORS.magenta,
    ReviewAgent: COLORS.blue,
    System: COLORS.white,
    GitHub: COLORS.gray,
};

const LEVEL_PRIORITY = { debug: 0, info: 1, warn: 2, error: 3 };

class Logger {
    constructor(name = 'System', minLevel = 'info') {
        this.name = name;
        this.color = AGENT_COLORS[name] || COLORS.white;
        this.minLevel = minLevel;
    }

    _shouldLog(level) {
        return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[this.minLevel];
    }

    _format(level, message) {
        const timestamp = new Date().toISOString().slice(11, 19);
        const levelIcon = { debug: '🔍', info: 'ℹ️ ', warn: '⚠️ ', error: '❌' }[level];
        return `${COLORS.dim}${timestamp}${COLORS.reset} ${levelIcon} ${this.color}${COLORS.bold}[${this.name}]${COLORS.reset} ${message}`;
    }

    debug(msg) { if (this._shouldLog('debug')) console.log(this._format('debug', msg)); }
    info(msg) { if (this._shouldLog('info')) console.log(this._format('info', msg)); }
    warn(msg) { if (this._shouldLog('warn')) console.warn(this._format('warn', msg)); }
    error(msg) { if (this._shouldLog('error')) console.error(this._format('error', msg)); }
}

/**
 * Create a logger for a specific agent/module.
 * @param {string} name - Agent or module name
 * @param {string} level - Minimum log level
 * @returns {Logger}
 */
export function createLogger(name, level = 'info') {
    return new Logger(name, level);
}

export default Logger;
