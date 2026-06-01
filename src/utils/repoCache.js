import github from '../github/githubService.js';
import { createLogger } from './logger.js';
import settings from '../config/settings.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';

const log = createLogger('RepoCache', settings.logLevel);

/**
 * In-memory + disk cache for the GitHub repo structure.
 * Avoids burning API calls / tokens by caching the file tree,
 * key file contents, and PR history.
 *
 * Usage:
 *   const ctx = await repoCache.getContext();
 *   // ctx.tree       → ['src/index.js', 'src/utils/auth.js', ...]
 *   // ctx.keyFiles   → { 'package.json': '{ "name": ... }', ... }
 *   // ctx.recentPRs  → [{ number, title, state }, ...]
 */
class RepoCache {
    constructor() {
        this._tree = null;
        this._keyFiles = {};
        this._recentPRs = [];
        this._lastFetch = 0;
        this._ttl = 5 * 60 * 1000; // 5-minute TTL
        this._cacheFile = join(settings.rootDir, 'data', 'repo_cache.json');
        this._loadDiskCache();
    }

    /**
     * Check if the cache is still fresh.
     */
    _isFresh() {
        return this._tree !== null && (Date.now() - this._lastFetch) < this._ttl;
    }

    /**
     * Load cached repo data from disk (survives restarts).
     */
    _loadDiskCache() {
        try {
            if (existsSync(this._cacheFile)) {
                const raw = readFileSync(this._cacheFile, 'utf-8');
                const data = JSON.parse(raw);
                // Only use disk cache if it's less than 15 minutes old
                if (data.timestamp && (Date.now() - data.timestamp) < 15 * 60 * 1000) {
                    this._tree = data.tree || null;
                    this._keyFiles = data.keyFiles || {};
                    this._recentPRs = data.recentPRs || [];
                    this._lastFetch = data.timestamp;
                    log.info(`Loaded repo cache from disk (${this._tree?.length || 0} files)`);
                }
            }
        } catch {
            // Disk cache is optional — ignore errors
        }
    }

    /**
     * Save current cache to disk.
     */
    _saveDiskCache() {
        try {
            const dir = dirname(this._cacheFile);
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
            writeFileSync(this._cacheFile, JSON.stringify({
                tree: this._tree,
                keyFiles: this._keyFiles,
                recentPRs: this._recentPRs,
                timestamp: this._lastFetch,
            }, null, 2), 'utf-8');
        } catch (err) {
            log.warn(`Could not save repo cache to disk: ${err.message}`);
        }
    }

    /**
     * Fetch the full repo tree from GitHub.
     * Uses the Git Trees API (single request for entire repo).
     */
    async _fetchTree() {
        try {
            const { Octokit } = await import('@octokit/rest');
            const octokit = new Octokit({
                auth: settings.github.token,
                request: { timeout: 30000 },
            });

            const { data } = await octokit.git.getTree({
                owner: settings.github.owner,
                repo: settings.github.repo,
                tree_sha: settings.github.defaultBranch,
                recursive: 'true',
            });

            // Return just the file paths (not directories)
            return data.tree
                .filter(item => item.type === 'blob')
                .map(item => item.path);
        } catch (err) {
            log.warn(`Could not fetch repo tree: ${err.message}`);
            return [];
        }
    }

    /**
     * Fetch key project files that give agents context about the repo.
     * Only fetches files that exist in the tree — no wasted calls.
     */
    async _fetchKeyFiles(tree) {
        const keyFilePaths = [
            'package.json',
            'tsconfig.json',
            'pyproject.toml',
            'requirements.txt',
            'Cargo.toml',
            'go.mod',
            'pom.xml',
            '.eslintrc.json',
            '.prettierrc',
        ];

        const result = {};

        for (const path of keyFilePaths) {
            if (tree.includes(path)) {
                try {
                    const content = await github.getFileContent(path);
                    if (content) {
                        // Truncate large files to save tokens
                        result[path] = content.length > 2000
                            ? content.slice(0, 2000) + '\n... (truncated)'
                            : content;
                    }
                } catch {
                    // Skip files that fail to fetch
                }
            }
        }

        return result;
    }

    /**
     * Refresh the cache from GitHub.
     * Fetches tree + key files + recent PRs in parallel.
     */
    async refresh() {
        log.info('Refreshing repo cache from GitHub...');

        try {
            const [tree, recentPRs] = await Promise.all([
                this._fetchTree(),
                github.listPullRequests('open').catch(() => []),
            ]);

            this._tree = tree;
            this._recentPRs = recentPRs;

            // Fetch key files (depends on tree)
            if (tree.length > 0) {
                this._keyFiles = await this._fetchKeyFiles(tree);
            }

            this._lastFetch = Date.now();
            this._saveDiskCache();

            log.info(`Repo cache refreshed: ${tree.length} files, ${Object.keys(this._keyFiles).length} key files, ${recentPRs.length} open PRs`);
        } catch (err) {
            log.error(`Failed to refresh repo cache: ${err.message}`);
        }
    }

    /**
     * Get the repo context — refreshes if stale.
     * Returns a compact object that agents can include in their prompts.
     */
    async getContext() {
        if (!this._isFresh()) {
            await this.refresh();
        }

        return {
            tree: this._tree || [],
            keyFiles: this._keyFiles,
            recentPRs: this._recentPRs,
        };
    }

    /**
     * Build a compact text summary for injecting into agent prompts.
     * Designed to give maximum context with minimum tokens.
     */
    async getContextSummary() {
        const ctx = await this.getContext();

        const parts = [];

        // File tree (compact)
        if (ctx.tree.length > 0) {
            // Group by top-level directory for compactness
            const dirs = {};
            for (const path of ctx.tree) {
                const topDir = path.includes('/') ? path.split('/')[0] : '(root)';
                if (!dirs[topDir]) dirs[topDir] = [];
                dirs[topDir].push(path);
            }

            const treeSummary = Object.entries(dirs)
                .map(([dir, files]) => {
                    if (files.length <= 5) {
                        return files.map(f => `  ${f}`).join('\n');
                    }
                    return `  ${dir}/ (${files.length} files: ${files.slice(0, 3).map(f => f.split('/').pop()).join(', ')}...)`;
                })
                .join('\n');

            parts.push(`REPO FILE TREE:\n${treeSummary}`);
        }

        // Key files
        for (const [path, content] of Object.entries(ctx.keyFiles)) {
            parts.push(`FILE: ${path}\n${content}`);
        }

        // Recent PRs
        if (ctx.recentPRs.length > 0) {
            const prList = ctx.recentPRs
                .slice(0, 5)
                .map(pr => `  #${pr.number}: ${pr.title} (${pr.state})`)
                .join('\n');
            parts.push(`RECENT OPEN PRs:\n${prList}`);
        }

        return parts.join('\n\n');
    }

    /**
     * Invalidate the cache — forces a refresh on next access.
     */
    invalidate() {
        this._lastFetch = 0;
        log.info('Repo cache invalidated');
    }

    /**
     * Get a specific file's content (with caching).
     * Useful for agents that need to read existing code before modifying.
     */
    async getFile(path) {
        // Check if we have it in key files already
        if (this._keyFiles[path]) {
            return this._keyFiles[path];
        }

        // Otherwise fetch from GitHub
        try {
            const content = await github.getFileContent(path);
            return content;
        } catch {
            return null;
        }
    }
}

// Singleton
const repoCache = new RepoCache();
export default repoCache;
