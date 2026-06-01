import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = join(__dirname, '..', '..');

dotenv.config({ path: join(ROOT_DIR, '.env'), override: true });

const settings = {
  // Platform
  platform: process.env.PLATFORM || 'both',

  // Slack
  slack: {
    botToken: process.env.SLACK_BOT_TOKEN,
    appToken: process.env.SLACK_APP_TOKEN,
    signingSecret: process.env.SLACK_SIGNING_SECRET,
  },

  // Discord tokens (one per agent)
  discord: {
    orchestratorToken: process.env.DISCORD_ORCHESTRATOR_TOKEN,
    codeAgentToken: process.env.DISCORD_CODE_AGENT_TOKEN,
    testAgentToken: process.env.DISCORD_TEST_AGENT_TOKEN,
    docsAgentToken: process.env.DISCORD_DOCS_AGENT_TOKEN,
    reviewAgentToken: process.env.DISCORD_REVIEW_AGENT_TOKEN,
  },

  // GitHub
  github: {
    token: process.env.GITHUB_TOKEN,
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    defaultBranch: process.env.GITHUB_DEFAULT_BRANCH || 'main',
  },

  // AI Models
  ai: {
    mistral: {
      apiKey: process.env.MISTRAL_API_KEY,
      model: process.env.MISTRAL_MODEL || 'mistral-small-latest',
    },
    ollama: {
      apiUrl: process.env.OLLAMA_API_URL || 'http://localhost:11434',
      model: process.env.OLLAMA_MODEL || 'codellama',
    },
    groq: {
      apiKey: process.env.GROQ_API_KEY,
      model: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    },
    gemini: {
      apiKey: process.env.GEMINI_API_KEY,
      model: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
    },
    nvidia: {
      apiKey: process.env.NVIDIA_API_KEY,
      model: process.env.NVIDIA_MODEL || 'meta/llama-3.3-70b-instruct',
      apiUrl: process.env.NVIDIA_API_URL || 'https://integrate.api.nvidia.com/v1',
    },
  },

  // App
  logLevel: process.env.LOG_LEVEL || 'info',
  stateFile: process.env.STATE_FILE || join(ROOT_DIR, 'data', 'state.json'),
  rootDir: ROOT_DIR,
};

/**
 * Validate that required settings are present for the chosen platform.
 */
export function validateSettings() {
  const errors = [];
  const platform = settings.platform;

  if (platform === 'slack' || platform === 'both') {
    if (!settings.slack.botToken || settings.slack.botToken.startsWith('xoxb-your'))
      errors.push('SLACK_BOT_TOKEN is required');
    if (!settings.slack.appToken || settings.slack.appToken.startsWith('xapp-your'))
      errors.push('SLACK_APP_TOKEN is required');
  }

  if (platform === 'discord' || platform === 'both') {
    const d = settings.discord;
    if (!d.orchestratorToken || d.orchestratorToken.startsWith('your'))
      errors.push('DISCORD_ORCHESTRATOR_TOKEN is required');
    if (!d.codeAgentToken || d.codeAgentToken.startsWith('your'))
      errors.push('DISCORD_CODE_AGENT_TOKEN is required');
    if (!d.testAgentToken || d.testAgentToken.startsWith('your'))
      errors.push('DISCORD_TEST_AGENT_TOKEN is required');
    if (!d.docsAgentToken || d.docsAgentToken.startsWith('your'))
      errors.push('DISCORD_DOCS_AGENT_TOKEN is required');
    if (!d.reviewAgentToken || d.reviewAgentToken.startsWith('your'))
      errors.push('DISCORD_REVIEW_AGENT_TOKEN is required');
  }

  if (errors.length > 0) {
    console.error('\n⚠️  Configuration Errors:');
    errors.forEach(e => console.error(`   • ${e}`));
    console.error('\n   Please update your .env file and try again.\n');
    process.exit(1);
  }
}

export default settings;
