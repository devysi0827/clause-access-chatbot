const chat = document.getElementById('chat');
const input = document.getElementById('input');
const sendBtn = document.getElementById('send');

const history = [];
let currentAbortController = null;
let isLoading = false;

function addMessage(role, text) {
  const div = document.createElement('div');
  div.className = `message ${role}`;
  div.textContent = text;
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
  return div;
}

function addToolBadge(name) {
  const badge = document.createElement('div');
  badge.className = 'tool-badge';
  const labels = {
    get_github_repos: 'GitHub 레포 목록 조회 중',
    get_repo_content: 'GitHub 파일 조회 중',
    fetch_website: '웹사이트 조회 중',
  };
  badge.textContent = labels[name] || name;
  chat.appendChild(badge);
  chat.scrollTop = chat.scrollHeight;
  return badge;
}

function addThinking() {
  const div = document.createElement('div');
  div.className = 'thinking';
  div.innerHTML = '생각 중 <span class="dots"><span>.</span><span>.</span><span>.</span></span>';
  chat.appendChild(div);
  chat.scrollTop = chat.scrollHeight;
  return div;
}

async function sendMessage() {
  const text = input.value.trim();
  if (!text || isLoading) return;

  isLoading = true;
  currentAbortController = new AbortController();

  input.value = '';
  input.style.height = 'auto';
  sendBtn.textContent = '■';
  sendBtn.classList.add('stop');

  addMessage('user', text);
  history.push({ role: 'user', content: text });

  const thinking = addThinking();
  const badges = [];

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: history }),
      signal: currentAbortController.signal,
    });

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let assistantText = '';
    let assistantDiv = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value);
      const lines = chunk.split('\n').filter((l) => l.startsWith('data: '));

      for (const line of lines) {
        const raw = line.slice(6);
        if (raw === '[DONE]') break;

        try {
          const event = JSON.parse(raw);

          if (event.type === 'tool_call') {
            thinking.remove();
            badges.push(addToolBadge(event.name));
          }

          if (event.type === 'status') {
            thinking.remove();
            // 기존 status badge가 있으면 업데이트, 없으면 생성
            let statusBadge = chat.querySelector('.status-badge');
            if (!statusBadge) {
              statusBadge = document.createElement('div');
              statusBadge.className = 'tool-badge status-badge';
              chat.appendChild(statusBadge);
            }
            statusBadge.textContent = event.content;
            chat.scrollTop = chat.scrollHeight;
          }

          if (event.type === 'text_start') {
            // 새 스트리밍 텍스트 시작 전 정리
            const statusBadge = chat.querySelector('.status-badge');
            if (statusBadge) statusBadge.remove();
          }

          if (event.type === 'text_delta') {
            thinking.remove();
            badges.forEach((b) => b.remove());
            badges.length = 0;
            const statusBadge = chat.querySelector('.status-badge');
            if (statusBadge) statusBadge.remove();

            if (!assistantDiv) {
              assistantDiv = addMessage('assistant', '');
            }
            assistantText += event.content;
            assistantDiv.textContent = assistantText;
            chat.scrollTop = chat.scrollHeight;
          }

          if (event.type === 'text') {
            // non-streaming 호환용 폴백
            badges.forEach((b) => b.remove());
            thinking.remove();
            if (!assistantDiv) {
              assistantDiv = addMessage('assistant', event.content);
            } else {
              assistantDiv.textContent = event.content;
            }
            assistantText = event.content;
            chat.scrollTop = chat.scrollHeight;
          }

          if (event.type === 'error') {
            thinking.remove();
            addMessage('assistant', `오류: ${event.content}`);
          }
        } catch (_) {}
      }
    }

    if (assistantText) {
      history.push({ role: 'assistant', content: assistantText });
    }
  } catch (e) {
    thinking.remove();
    if (e.name === 'AbortError') {
      addMessage('assistant', '⏹ 생성이 중단되었습니다.');
    } else {
      addMessage('assistant', `네트워크 오류: ${e.message}`);
    }
  }

  isLoading = false;
  currentAbortController = null;
  sendBtn.textContent = '↑';
  sendBtn.classList.remove('stop');
  input.focus();
}

sendBtn.addEventListener('click', () => {
  if (isLoading) {
    currentAbortController?.abort();
  } else {
    sendMessage();
  }
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
});

input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
});
