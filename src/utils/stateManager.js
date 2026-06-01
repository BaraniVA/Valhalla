import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { v4 as uuidv4 } from 'uuid';
import { createLogger } from './logger.js';
import settings from '../config/settings.js';

const log = createLogger('System', settings.logLevel);

/**
 * JSON file-based state manager for tracking active tasks, agent statuses,
 * and task history. Thread-safe via sync file I/O.
 */
class StateManager {
    constructor(filePath) {
        this.filePath = filePath;
        this._ensureFile();
    }

    _ensureFile() {
        const dir = dirname(this.filePath);
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        if (!existsSync(this.filePath)) {
            this._write(this._defaultState());
            log.info(`State file created at ${this.filePath}`);
        }
    }

    _defaultState() {
        return {
            activeTasks: {},
            agentStatuses: {
                Orchestrator: { status: 'idle', lastActive: null },
                CodeAgent: { status: 'idle', lastActive: null },
                TestAgent: { status: 'idle', lastActive: null },
                DocsAgent: { status: 'idle', lastActive: null },
                ReviewAgent: { status: 'idle', lastActive: null },
            },
            taskHistory: [],
            stats: {
                totalTasks: 0,
                completedTasks: 0,
                failedTasks: 0,
            },
        };
    }

    _read() {
        try {
            const raw = readFileSync(this.filePath, 'utf-8');
            return JSON.parse(raw);
        } catch (err) {
            log.error(`Failed to read state file: ${err.message}`);
            return this._defaultState();
        }
    }

    _write(state) {
        try {
            writeFileSync(this.filePath, JSON.stringify(state, null, 2), 'utf-8');
        } catch (err) {
            log.error(`Failed to write state file: ${err.message}`);
        }
    }

    // ─── Task Management ───

    createTask(description, requestedBy, channelId, platform) {
        const state = this._read();
        const taskId = uuidv4().slice(0, 8);
        const task = {
            id: taskId,
            description,
            requestedBy,
            channelId,
            platform,
            status: 'pending',
            assignedAgents: [],
            agentResponses: {},
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            completedAt: null,
        };
        state.activeTasks[taskId] = task;
        state.stats.totalTasks++;
        this._write(state);
        log.info(`Task ${taskId} created: "${description}"`);
        return task;
    }

    getTask(taskId) {
        const state = this._read();
        return state.activeTasks[taskId] || null;
    }

    getActiveTasks() {
        const state = this._read();
        return Object.values(state.activeTasks).filter(t => t.status !== 'completed' && t.status !== 'failed');
    }

    updateTask(taskId, updates) {
        const state = this._read();
        if (!state.activeTasks[taskId]) return null;
        Object.assign(state.activeTasks[taskId], updates, { updatedAt: new Date().toISOString() });
        this._write(state);
        return state.activeTasks[taskId];
    }

    assignAgent(taskId, agentName) {
        const state = this._read();
        const task = state.activeTasks[taskId];
        if (!task) return null;
        if (!task.assignedAgents.includes(agentName)) {
            task.assignedAgents.push(agentName);
        }
        task.updatedAt = new Date().toISOString();
        this._write(state);
        return task;
    }

    recordAgentResponse(taskId, agentName, response) {
        const state = this._read();
        const task = state.activeTasks[taskId];
        if (!task) return null;
        task.agentResponses[agentName] = {
            response,
            timestamp: new Date().toISOString(),
        };
        task.updatedAt = new Date().toISOString();
        this._write(state);
        return task;
    }

    completeTask(taskId, summary) {
        const state = this._read();
        const task = state.activeTasks[taskId];
        if (!task) return null;
        task.status = 'completed';
        task.completedAt = new Date().toISOString();
        task.summary = summary;
        state.stats.completedTasks++;
        // Move to history
        state.taskHistory.push({ ...task });
        delete state.activeTasks[taskId];
        // Keep only last 50 in history
        if (state.taskHistory.length > 50) {
            state.taskHistory = state.taskHistory.slice(-50);
        }
        this._write(state);
        log.info(`Task ${taskId} completed: "${summary}"`);
        return task;
    }

    failTask(taskId, reason) {
        const state = this._read();
        const task = state.activeTasks[taskId];
        if (!task) return null;
        task.status = 'failed';
        task.failReason = reason;
        task.completedAt = new Date().toISOString();
        state.stats.failedTasks++;
        state.taskHistory.push({ ...task });
        delete state.activeTasks[taskId];
        this._write(state);
        log.warn(`Task ${taskId} failed: "${reason}"`);
        return task;
    }

    // ─── Agent Status ───

    setAgentStatus(agentName, status) {
        const state = this._read();
        if (state.agentStatuses[agentName]) {
            state.agentStatuses[agentName] = {
                status,
                lastActive: new Date().toISOString(),
            };
            this._write(state);
        }
    }

    getAgentStatuses() {
        const state = this._read();
        return state.agentStatuses;
    }

    getStats() {
        const state = this._read();
        return state.stats;
    }
}

// Singleton instance
let instance = null;

export function getStateManager() {
    if (!instance) {
        instance = new StateManager(settings.stateFile);
    }
    return instance;
}

export default StateManager;
