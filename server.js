import 'dotenv/config';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import fetch from 'node-fetch';

const app = express();
app.use(express.json());
app.use(express.static('.'));

const anthropic = new Anthropic({ apiKey: process.env.CLAUDE_KEY });
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const SKYLABS_URL = process.env.SKYLABS;

// ─── Tools ───────────────────────────────────────────────────────────────────

const tools = [
  {
    name: 'get_github_repos',
    description: '내 GitHub 레포지토리 목록을 가져옵니다.',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_repo_content',
    description: '특정 GitHub 레포지토리의 파일 목록 또는 파일 내용을 가져옵니다.',
    input_schema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: '레포 소유자 (username 또는 org)' },
        repo: { type: 'string', description: '레포 이름' },
        path: { type: 'string', description: '파일 또는 디렉토리 경로 (기본값: 루트)' },
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'fetch_website',
    description: '웹사이트의 내용을 가져옵니다.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '가져올 웹사이트 URL' },
      },
      required: ['url'],
    },
  },
];

// ─── Tool Handlers ────────────────────────────────────────────────────────────

const FETCH_TIMEOUT = 10000; // 10초 타임아웃

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function getGithubRepos() {
  const res = await fetchWithTimeout('https://api.github.com/user/repos?per_page=100&sort=updated', {
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
    },
  });
  const repos = await res.json();
  if (!Array.isArray(repos)) return JSON.stringify(repos);
  return JSON.stringify(
    repos.map((r) => ({
      name: r.full_name,
      description: r.description,
      private: r.private,
      updated_at: r.updated_at,
      language: r.language,
    }))
  );
}

async function getRepoContent(owner, repo, path = '') {
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${path}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
    },
  });
  const data = await res.json();
  if (Array.isArray(data)) {
    return JSON.stringify(data.map((f) => ({ name: f.name, type: f.type, path: f.path })));
  }
  if (data.encoding === 'base64' && data.content) {
    return Buffer.from(data.content, 'base64').toString('utf-8');
  }
  return JSON.stringify(data);
}

async function fetchWebsite(url) {
  try {
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ChatBot/1.0)' },
    });
    const html = await res.text();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 8000);
    return text;
  } catch (e) {
    if (e.name === 'AbortError') return `Error: ${url} 요청이 ${FETCH_TIMEOUT / 1000}초 타임아웃되었습니다.`;
    return `Error fetching ${url}: ${e.message}`;
  }
}

async function runTool(name, input) {
  if (name === 'get_github_repos') return await getGithubRepos();
  if (name === 'get_repo_content') return await getRepoContent(input.owner, input.repo, input.path);
  if (name === 'fetch_website') return await fetchWebsite(input.url);
  return 'Unknown tool';
}

// ─── Chat Endpoint ────────────────────────────────────────────────────────────

app.post('/api/chat', async (req, res) => {
  const { messages } = req.body;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  // 클라이언트가 연결을 끊으면 플래그 설정 (res.on('close')를 사용해야 SSE가 유지됨)
  let aborted = false;
  res.on('close', () => { aborted = true; });

  // 마지막 사용자 메시지에서 키워드 감지 → 우선순위 힌트
  const lastUserMsg = messages.filter((m) => m.role === 'user').at(-1)?.content || '';
  let priorityHint = '';
  if (/스카이랩스/.test(lastUserMsg)) {
    priorityHint = '\n\n[우선순위] 이 질문은 스카이랩스 관련입니다. fetch_website 도구를 가장 먼저 사용하세요.';
  } else if (/github/i.test(lastUserMsg)) {
    priorityHint = '\n\n[우선순위] 이 질문은 GitHub 관련입니다. get_github_repos 또는 get_repo_content 도구를 가장 먼저 사용하세요.';
  }

  const systemPrompt = `당신은 GitHub와 웹 정보를 조회할 수 있는 AI 어시스턴트입니다.
사용자의 질문에 답할 때 필요하면 도구를 사용하세요.
- GitHub 레포 관련 질문 → get_github_repos 또는 get_repo_content 사용
- 웹사이트 정보 질문 → fetch_website 사용 (Skylabs 관련이면 ${SKYLABS_URL} 사용)
한국어로 답변하세요.${priorityHint}`;

  const safeWrite = (data) => {
    if (!res.writableEnded) {
      try { res.write(data); } catch (_) {}
    }
  };

  try {
    let currentMessages = [...messages];

    while (true) {
      if (aborted) break;

      const stream = await anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 4096,
        system: systemPrompt,
        tools,
        messages: currentMessages,
        stream: true,
      });

      // 스트리밍 이벤트 처리 — 최종 메시지를 직접 조립
      let stopReason = null;
      const contentBlocks = [];
      let currentBlock = null;

      for await (const event of stream) {
        if (aborted) break;

        if (event.type === 'content_block_start') {
          currentBlock = { ...event.content_block };
          if (currentBlock.type === 'text') currentBlock.text = '';
        }

        if (event.type === 'content_block_delta') {
          if (event.delta.type === 'text_delta') {
            currentBlock.text += event.delta.text;
            safeWrite(`data: ${JSON.stringify({ type: 'text_delta', content: event.delta.text })}\n\n`);
          }
          if (event.delta.type === 'input_json_delta') {
            if (!currentBlock._jsonParts) currentBlock._jsonParts = [];
            currentBlock._jsonParts.push(event.delta.partial_json);
          }
        }

        if (event.type === 'content_block_stop') {
          if (currentBlock.type === 'tool_use') {
            const raw = (currentBlock._jsonParts || []).join('');
            try {
              currentBlock.input = raw ? JSON.parse(raw) : {};
            } catch {
              currentBlock.input = {};
            }
            delete currentBlock._jsonParts;
          }
          contentBlocks.push(currentBlock);
          currentBlock = null;
        }

        if (event.type === 'message_delta') {
          stopReason = event.delta.stop_reason;
        }
      }

      if (stopReason === 'tool_use') {
        const toolUseBlocks = contentBlocks.filter((b) => b.type === 'tool_use');

        for (const block of toolUseBlocks) {
          safeWrite(`data: ${JSON.stringify({ type: 'tool_call', name: block.name })}\n\n`);
        }

        currentMessages = [
          ...currentMessages,
          { role: 'assistant', content: contentBlocks },
        ];

        const toolResults = await Promise.all(
          toolUseBlocks.map(async (block) => {
            safeWrite(`data: ${JSON.stringify({ type: 'status', content: `${block.name} 실행 중...` })}\n\n`);
            const result = await runTool(block.name, block.input);
            safeWrite(`data: ${JSON.stringify({ type: 'status', content: `${block.name} 완료` })}\n\n`);
            return {
              type: 'tool_result',
              tool_use_id: block.id,
              content: result,
            };
          })
        );

        currentMessages = [
          ...currentMessages,
          { role: 'user', content: toolResults },
        ];
      } else {
        break;
      }
    }
  } catch (e) {
    console.error('[chat error]', e.message, e.status || '');
    if (!aborted) {
      safeWrite(`data: ${JSON.stringify({ type: 'error', content: e.message })}\n\n`);
    }
  }

  safeWrite('data: [DONE]\n\n');
  res.end();
});

// ─── Start ────────────────────────────────────────────────────────────────────

const PORT = 3000;
app.listen(PORT, () => {
  console.log(`서버 실행 중: http://localhost:${PORT}`);
});
