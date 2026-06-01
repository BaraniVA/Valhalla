import { Octokit } from '@octokit/rest';
import { createLogger } from '../utils/logger.js';
import settings from '../config/settings.js';

const log = createLogger('GitHub', settings.logLevel);

let octokit = null;

function getOctokit() {
    if (!octokit) {
        octokit = new Octokit({
            auth: settings.github.token,
            request: { timeout: 30000 },
        });
    }
    return octokit;
}

const owner = () => settings.github.owner;
const repo = () => settings.github.repo;

// ─── Retry Helper ───

/**
 * Retry an async function with exponential backoff.
 * Retries on network errors, 5xx, 409 (conflict), and 429 (rate limit).
 */
async function withRetry(fn, label, maxRetries = 3) {
    let lastErr;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            const status = err.status || err.response?.status;
            const retryable =
                !status ||                       // network error
                status === 409 ||                // conflict / race condition
                status === 429 ||                // rate limit
                (status >= 500 && status < 600); // server error

            if (!retryable || attempt === maxRetries) {
                log.error(`[${label}] Failed after ${attempt} attempt(s): ${err.message}`);
                throw err;
            }

            // Exponential backoff: 1s, 2s, 4s …
            const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);

            // For rate limits, respect Retry-After header if present
            const retryAfter = err.response?.headers?.['retry-after'];
            const waitMs = retryAfter ? parseInt(retryAfter) * 1000 : delay;

            log.warn(`[${label}] Attempt ${attempt}/${maxRetries} failed (HTTP ${status || 'network'}), retrying in ${waitMs}ms…`);
            await new Promise(r => setTimeout(r, waitMs));
        }
    }
    throw lastErr;
}

/**
 * Create a GitHub issue.
 */
export async function createIssue(title, body, labels = []) {
    return withRetry(async () => {
        const { data } = await getOctokit().issues.create({
            owner: owner(),
            repo: repo(),
            title,
            body,
            labels,
        });
        log.info(`Issue #${data.number} created: "${title}"`);
        return { number: data.number, url: data.html_url, title: data.title };
    }, 'createIssue');
}

/**
 * Create a new branch from the default branch.
 * Uses octokit.request() to avoid the known Octokit URL-encoding bug
 * where `heads/main` gets encoded as `heads%2Fmain` in git.getRef().
 *
 * If the default branch doesn't exist (empty repo), initializes the repo
 * with an empty commit so branches can be created.
 *
 * If the branch already exists (e.g. from a previous failed run), it is
 * reused instead of throwing.
 */
export async function createBranch(branchName) {
    return withRetry(async () => {
        let sha;

        try {
            const { data: ref } = await getOctokit().request(
                'GET /repos/{owner}/{repo}/git/ref/heads/{branch}',
                {
                    owner: owner(),
                    repo: repo(),
                    branch: settings.github.defaultBranch,
                }
            );
            sha = ref.object.sha;
        } catch (refErr) {
            if (refErr.status === 404 || refErr.status === 409) {
                log.warn(`Branch "${settings.github.defaultBranch}" not found (HTTP ${refErr.status}) — initializing repo with an empty commit`);
                sha = await _initializeEmptyRepo();
            } else {
                throw refErr;
            }
        }

        try {
            await getOctokit().git.createRef({
                owner: owner(),
                repo: repo(),
                ref: `refs/heads/${branchName}`,
                sha,
            });
            log.info(`Branch "${branchName}" created`);
        } catch (createErr) {
            if (createErr.status === 422 && /reference already exists/i.test(createErr.message)) {
                // Branch already exists — reuse it (idempotent)
                log.warn(`Branch "${branchName}" already exists — reusing it`);
            } else if (createErr.status === 403) {
                log.error(
                    `Failed to create branch: Token lacks write permissions. ` +
                    `Go to https://github.com/settings/tokens and ensure your token has "Contents: Read and Write" permission for this repo.`
                );
                throw createErr;
            } else {
                throw createErr;
            }
        }

        return branchName;
    }, 'createBranch');
}

/**
 * Bootstrap an empty GitHub repo by creating a tree + commit + ref
 * for the default branch. Returns the SHA of the initial commit.
 */
async function _initializeEmptyRepo() {
    const ok = getOctokit();

    // 1. Create an empty tree
    const { data: tree } = await ok.git.createTree({
        owner: owner(),
        repo: repo(),
        tree: [
            {
                path: '.gitkeep',
                mode: '100644',
                type: 'blob',
                content: '',
            },
        ],
    });

    // 2. Create a commit from the tree
    const { data: commit } = await ok.git.createCommit({
        owner: owner(),
        repo: repo(),
        message: 'Initial commit (auto-created by Valhalla)',
        tree: tree.sha,
        parents: [],
    });

    // 3. Create the default branch ref pointing at the commit
    await ok.git.createRef({
        owner: owner(),
        repo: repo(),
        ref: `refs/heads/${settings.github.defaultBranch}`,
        sha: commit.sha,
    });

    log.info(`Initialized repo with default branch "${settings.github.defaultBranch}"`);
    return commit.sha;
}

/**
 * Create or update a file in the repo.
 * Handles SHA conflicts by re-fetching the latest SHA on 409.
 */
export async function createOrUpdateFile(path, content, message, branch) {
    return withRetry(async () => {
        let sha;
        try {
            const { data } = await getOctokit().repos.getContent({
                owner: owner(),
                repo: repo(),
                path,
                ref: branch,
            });
            sha = data.sha;
        } catch {
            // File doesn't exist yet — that's fine
        }

        const { data } = await getOctokit().repos.createOrUpdateFileContents({
            owner: owner(),
            repo: repo(),
            path,
            message,
            content: Buffer.from(content).toString('base64'),
            branch,
            ...(sha && { sha }),
        });

        log.info(`File "${path}" ${sha ? 'updated' : 'created'} on branch "${branch}"`);
        return data;
    }, `createOrUpdateFile(${path})`);
}

/**
 * Create a pull request.
 * If a PR already exists for this head branch, returns the existing one.
 */
export async function createPullRequest(title, body, headBranch, baseBranch) {
    return withRetry(async () => {
        try {
            const { data } = await getOctokit().pulls.create({
                owner: owner(),
                repo: repo(),
                title,
                body,
                head: headBranch,
                base: baseBranch || settings.github.defaultBranch,
            });
            log.info(`PR #${data.number} created: "${title}"`);
            return { number: data.number, url: data.html_url, title: data.title };
        } catch (err) {
            // If a PR already exists for this branch, find and return it
            if (err.status === 422 && /pull request already exists/i.test(err.message)) {
                log.warn(`PR already exists for branch "${headBranch}" — finding existing PR`);
                const { data: prs } = await getOctokit().pulls.list({
                    owner: owner(),
                    repo: repo(),
                    head: `${owner()}:${headBranch}`,
                    state: 'open',
                });
                if (prs.length > 0) {
                    const existing = prs[0];
                    return { number: existing.number, url: existing.html_url, title: existing.title };
                }
            }
            throw err;
        }
    }, 'createPullRequest');
}

/**
 * Get file contents from the repo.
 */
export async function getFileContent(path, ref) {
    try {
        return await withRetry(async () => {
            const { data } = await getOctokit().repos.getContent({
                owner: owner(),
                repo: repo(),
                path,
                ...(ref && { ref }),
            });

            if (data.content) {
                return Buffer.from(data.content, 'base64').toString('utf-8');
            }
            return null;
        }, `getFileContent(${path})`);
    } catch (err) {
        // 404 is expected for missing files — don't throw
        if (err.status === 404) return null;
        log.error(`Failed to get file content: ${err.message}`);
        return null;
    }
}

/**
 * List open pull requests.
 */
export async function listPullRequests(state = 'open') {
    try {
        return await withRetry(async () => {
            const { data } = await getOctokit().pulls.list({
                owner: owner(),
                repo: repo(),
                state,
                per_page: 10,
            });
            return data.map(pr => ({
                number: pr.number,
                title: pr.title,
                url: pr.html_url,
                state: pr.state,
                user: pr.user.login,
            }));
        }, 'listPullRequests');
    } catch (err) {
        log.error(`Failed to list PRs: ${err.message}`);
        return [];
    }
}

/**
 * Get PR diff / changed files.
 */
export async function getPRFiles(prNumber) {
    try {
        return await withRetry(async () => {
            const { data } = await getOctokit().pulls.listFiles({
                owner: owner(),
                repo: repo(),
                pull_number: prNumber,
            });
            return data.map(f => ({
                filename: f.filename,
                status: f.status,
                additions: f.additions,
                deletions: f.deletions,
                patch: f.patch,
            }));
        }, 'getPRFiles');
    } catch (err) {
        log.error(`Failed to get PR files: ${err.message}`);
        return [];
    }
}

/**
 * Trigger a GitHub Actions workflow.
 */
export async function triggerWorkflow(workflowId, ref, inputs = {}) {
    try {
        await withRetry(async () => {
            await getOctokit().actions.createWorkflowDispatch({
                owner: owner(),
                repo: repo(),
                workflow_id: workflowId,
                ref: ref || settings.github.defaultBranch,
                inputs,
            });
        }, 'triggerWorkflow');
        log.info(`Workflow "${workflowId}" triggered`);
        return true;
    } catch (err) {
        log.error(`Failed to trigger workflow: ${err.message}`);
        return false;
    }
}

/**
 * Add a comment to a PR.
 */
export async function addPRComment(prNumber, body) {
    return withRetry(async () => {
        const { data } = await getOctokit().issues.createComment({
            owner: owner(),
            repo: repo(),
            issue_number: prNumber,
            body,
        });
        log.info(`Comment added to PR #${prNumber}`);
        return data;
    }, 'addPRComment');
}

/**
 * Validate GitHub configuration — checks that the token, owner, and repo
 * are correct and accessible. Call this at startup to catch config errors
 * early instead of failing silently during agent tasks.
 * @returns {Promise<boolean>}
 */
export async function validateConnection() {
    const errors = [];

    if (!settings.github.token) {
        errors.push('GITHUB_TOKEN is not set');
    }
    if (!settings.github.owner) {
        errors.push('GITHUB_OWNER is not set');
    }
    if (!settings.github.repo) {
        errors.push('GITHUB_REPO is not set');
    }

    if (errors.length > 0) {
        errors.forEach(e => log.error(e));
        return false;
    }

    try {
        const { data: repoData } = await getOctokit().repos.get({
            owner: owner(),
            repo: repo(),
        });
        log.info(`GitHub connected: ${repoData.full_name} (${repoData.private ? 'private' : 'public'})`);

        // Check if the default branch exists (repo may be empty)
        try {
            await getOctokit().request(
                'GET /repos/{owner}/{repo}/git/ref/heads/{branch}',
                {
                    owner: owner(),
                    repo: repo(),
                    branch: settings.github.defaultBranch,
                }
            );
            log.info(`Default branch "${settings.github.defaultBranch}" exists`);
        } catch {
            log.warn(
                `Default branch "${settings.github.defaultBranch}" not found — the repo may be empty. ` +
                `The first file push will initialize it automatically.`
            );
        }

        return true;
    } catch (err) {
        if (err.status === 404) {
            log.error(
                `Repository "${owner()}/${repo()}" not found. ` +
                `Check GITHUB_OWNER and GITHUB_REPO in your .env file. ` +
                `Note: GitHub usernames are case-sensitive and cannot contain underscores.`
            );
        } else if (err.status === 401) {
            log.error('GitHub authentication failed — check your GITHUB_TOKEN');
        } else {
            log.error(`GitHub connection error: ${err.message}`);
        }
        return false;
    }
}

export default {
    createIssue,
    createBranch,
    createOrUpdateFile,
    createPullRequest,
    getFileContent,
    listPullRequests,
    getPRFiles,
    triggerWorkflow,
    addPRComment,
    validateConnection,
};
