# ⚔️ Valhalla — Multi-Agent Developer Assistant

A production-grade multi-agent system where 5 AI-powered bots collaborate on development tasks in **Slack** and **Discord**. Agents communicate visibly in channels so your team can watch them coordinate like real teammates.

## 🤖 The Agents

| Agent | AI Provider | Role |
|-------|------------|------|
| 🎯 **OrchestratorAgent** | Mistral API | Receives tasks, delegates, tracks progress |
| 💻 **CodeAgent** | Ollama (local) | Writes code, creates PRs, fixes bugs |
| 🧪 **TestAgent** | Groq API | Writes tests, runs CI checks |
| 📝 **DocsAgent** | Gemini API | Writes documentation, updates README |
| 🔍 **ReviewAgent** | NVIDIA NIM | Reviews code quality, security checks |

## 🔄 How It Works

```
User → @OrchestratorAgent "add login form with validation"
         ↓
Orchestrator → analyzes task → delegates:
         ↓
  @CodeAgent → writes LoginForm.jsx → creates PR #23
  @TestAgent → writes tests → reports results
         ↓
Orchestrator → "Task complete! PR #23 ready for review ✅"
```

## 📋 Prerequisites

- **Node.js** 18+ installed
- **Ollama** installed locally (for CodeAgent) — [ollama.ai](https://ollama.ai)
- API keys for: Mistral, Groq, Google Gemini, NVIDIA NIM
- GitHub Personal Access Token
- Slack App or Discord Bot(s) created

## 🚀 Quick Start

### 1. Install Dependencies

```bash
cd Valhalla
npm install
```

### 2. Pull Ollama Model

```bash
ollama pull codellama
```

### 3. Configure Environment

Edit `.env` and fill in your API keys:

```bash
# Required for Slack
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_SIGNING_SECRET=...

# OR for Discord (5 bot tokens)
DISCORD_ORCHESTRATOR_TOKEN=...
DISCORD_CODE_AGENT_TOKEN=...
# ... etc

# AI API Keys
MISTRAL_API_KEY=...
GROQ_API_KEY=...
GEMINI_API_KEY=...
NVIDIA_API_KEY=...

# GitHub
GITHUB_TOKEN=ghp_...
GITHUB_OWNER=your-username
GITHUB_REPO=your-repo
```

### 4. Start Valhalla

```bash
# Run both Slack and Discord
npm start

# Or only Slack
PLATFORM=slack npm start

# Or only Discord
PLATFORM=discord npm start

# Dev mode with auto-restart
npm run dev
```

## 🔧 Platform Setup

### Slack Setup

1. Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App**
2. Choose **From scratch**, name it `Valhalla`, pick your workspace
3. Enable **Socket Mode** under Settings → Socket Mode → Toggle on
4. Generate an **App-Level Token** with `connections:write` scope → this is your `SLACK_APP_TOKEN`
5. Go to **OAuth & Permissions** → add these Bot Token Scopes:
   - `app_mentions:read`
   - `chat:write`
   - `chat:write.customize` (allows agent personas)
   - `im:history`
   - `im:read`
   - `im:write`
   - `users:read`
6. **Install to Workspace** → copy the `Bot User OAuth Token` → this is your `SLACK_BOT_TOKEN`
7. Go to **Event Subscriptions** → Toggle on → subscribe to:
   - `app_mention`
   - `message.im`
8. Copy the **Signing Secret** from Basic Information → this is your `SLACK_SIGNING_SECRET`
9. Invite the bot to your channel: `/invite @Valhalla`

### Discord Setup

1. Go to [discord.com/developers/applications](https://discord.com/developers/applications)
2. Create **5 applications** (one per agent):
   - `Valhalla Orchestrator`
   - `Valhalla CodeAgent`
   - `Valhalla TestAgent`
   - `Valhalla DocsAgent`
   - `Valhalla ReviewAgent`
3. For each app:
   - Go to **Bot** → copy the token
   - Enable **Message Content Intent**
   - Go to **OAuth2** → URL Generator → select `bot` scope
   - Select permissions: `Send Messages`, `Read Messages/Message Content`
   - Use the generated URL to invite each bot to your server
4. Add all 5 tokens to your `.env`

### GitHub Setup

1. Go to [github.com/settings/tokens](https://github.com/settings/tokens)
2. Generate a **Personal Access Token (classic)** with scopes: `repo`, `workflow`
3. Add to `.env` along with your owner/repo name

## 💬 Usage

### In Slack
```
@Valhalla add a user registration form with email validation
```

### In Discord
```
@Valhalla Orchestrator create a REST API for user management
```

### Example Workflows

**Feature Development:**
```
@Valhalla build a dark mode toggle component
```
→ CodeAgent writes the component → TestAgent writes tests → DocsAgent updates docs → ReviewAgent reviews quality

**Code Review:**
```
@Valhalla review PR #42
```
→ ReviewAgent fetches the PR diff and provides detailed feedback

**Documentation:**
```
@Valhalla update the README with new API endpoints
```
→ DocsAgent reads existing README and generates updated docs

## 📁 Project Structure

```
Valhalla/
├── .env                      # Environment variables (API keys)
├── package.json              # Dependencies
├── README.md                 # This file
├── data/
│   └── state.json            # Task state (auto-created)
└── src/
    ├── index.js              # Entry point & orchestration
    ├── config/
    │   └── settings.js       # Environment config
    ├── utils/
    │   ├── logger.js         # Color-coded console logger
    │   └── stateManager.js   # JSON state management
    ├── ai/
    │   ├── mistralClient.js  # Mistral (Orchestrator)
    │   ├── ollamaClient.js   # Ollama local (CodeAgent)
    │   ├── groqClient.js     # Groq (TestAgent)
    │   ├── geminiClient.js   # Gemini (DocsAgent)
    │   └── nvidiaClient.js   # NVIDIA NIM (ReviewAgent)
    ├── github/
    │   └── githubService.js  # GitHub API integration
    ├── discord/
    │   └── botManager.js     # Discord multi-bot manager
    ├── slack/
    │   └── botManager.js     # Slack Bolt SDK manager
    └── agents/
        ├── baseAgent.js      # Abstract base agent
        ├── orchestratorAgent.js
        ├── codeAgent.js
        ├── testAgent.js
        ├── docsAgent.js
        └── reviewAgent.js
```

## ⚡ Architecture

```
User Message (Slack/Discord)
        │
        ▼
  ┌──────────────┐
  │ Orchestrator  │ ← Mistral API
  │ (Team Lead)   │
  └──┬───┬───┬──┘
     │   │   │
     ▼   ▼   ▼
  ┌────┐┌────┐┌─────┐┌──────┐
  │Code││Test││ Docs ││Review│
  │    ││    ││      ││      │
  └─┬──┘└─┬──┘└──┬───┘└──┬───┘
    │     │      │       │
    ▼     ▼      ▼       ▼
  ┌──────────────────────────┐
  │       GitHub API          │
  │  Issues │ PRs │ Actions   │
  └──────────────────────────┘
```

## 📝 License

MIT
