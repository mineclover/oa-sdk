/**
 * Zero-Build Studio HTML Console UI renderer separated from HTTP routing (`studio-server.ts`).
 * Loads registered workspaces dynamically from `GET /api/studio/workspaces`.
 */

import type { StudioWorkspaceDescriptor } from './workspace-registry.js'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderStudioHtml(
  workspaces: readonly Pick<StudioWorkspaceDescriptor, 'id' | 'label'>[] = [
    { id: 'spec-ops', label: 'spec-ops (Interface & Spec Pipeline)' },
    {
      id: 'evidence-flow-graph',
      label: 'evidence-flow-graph (관계 그래프 · 미싱링크 검증)',
    },
  ],
): string {
  const workspaceOptions = workspaces
    .map(
      (ws) =>
        `        <option value="${escapeHtml(ws.id)}">${escapeHtml(ws.label)}</option>`,
    )
    .join('\n')

  return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Spec-Ops Mastra + AI SDK v7 Studio</title>
  <style>
    :root {
      --bg: #0f172a; --panel: #1e293b; --border: #334155;
      --text: #e2e8f0; --muted: #94a3b8; --accent: #38bdf8;
      --ok: #34d399; --warn: #fbbf24; --err: #f87171;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--text); }
    header { padding: 16px 24px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
    h1 { margin: 0; font-size: 18px; }
    .badge { padding: 3px 10px; border-radius: 999px; font-size: 12px; background: #0284c733; color: var(--accent); border: 1px solid #0284c788; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; padding: 20px 24px; max-width: 1400px; margin: 0 auto; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
    .card h2 { margin: 0 0 12px; font-size: 15px; color: var(--accent); }
    label { display: block; font-size: 12px; color: var(--muted); margin-top: 10px; margin-bottom: 4px; }
    input, select, textarea { width: 100%; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border); background: #0f172a; color: var(--text); font-size: 13px; }
    textarea { min-height: 90px; font-family: ui-monospace, SFMono-Regular, monospace; }
    button { margin-top: 12px; padding: 8px 14px; border-radius: 6px; border: none; background: var(--accent); color: #0f172a; font-weight: 600; cursor: pointer; }
    button.ok { background: var(--ok); }
    button.err { background: var(--err); color: #0f172a; margin-left: 8px; }
    pre { background: #020617; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow: auto; max-height: 360px; font-size: 12px; line-height: 1.45; }
    .event-log { display: flex; flex-direction: column; gap: 6px; max-height: 280px; overflow: auto; }
    .ev { padding: 6px 10px; border-radius: 6px; font-size: 12px; background: #0f172a; border-left: 3px solid var(--accent); }
    .ev.ok { border-left-color: var(--ok); }
    .ev.warn { border-left-color: var(--warn); }
    .ev.err { border-left-color: var(--err); }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Spec-Ops Studio <span style="font-weight:400;color:var(--muted)">Mastra + Vercel AI SDK v7 + OpenAI GPT-6</span></h1>
    </div>
    <div>
      <span class="badge" id="healthBadge">Checking health...</span>
    </div>
  </header>

  <div class="grid">
    <div class="card">
      <h2>1. 문서 작성 &amp; 5-게이트 자동 복구 (.dountil + HITL)</h2>
      <label>대상 워크스페이스</label>
      <select id="workspaceSelect" onchange="reloadRecipesAndGraph()">
${workspaceOptions}
      </select>
      <label>대상 레시피 (자동 또는 지정)</label>
      <select id="authorRecipe"><option value="">자동 매칭 (registry filePatterns)</option></select>
      <label>품질/라우팅 정책</label>
      <select id="authorQuality">
        <option value="cost-first">cost-first (gpt-6-luna 주력, 실패 시 승격)</option>
        <option value="balanced">balanced (luna / terra / sol)</option>
        <option value="high-quality">high-quality (gpt-6.2-sol)</option>
      </select>
      <label>사전 케이스 ID (선택) 또는 자유 프롬프트</label>
      <input id="authorCaseId" placeholder="예: case-01-api-spec-add (비우면 아래 프롬프트 사용)" />
      <label>대상 경로 (쉼표 구분)</label>
      <input id="authorTargets" value="docs/specs/authoring-interface-spec.md" />
      <label>작성 지시 프롬프트</label>
      <textarea id="authorPrompt">IF-009 Webhook Dispatch 인터페이스를 추가하고 검증 시나리오와 README 허브 링크를 유지하세요.</textarea>
      <button onclick="startAuthorStream()">문서 작성 스트림 실행</button>
      <button class="ok" style="margin-left:8px" onclick="inspectActiveGraph()">그래프 · 미싱링크 검사</button>
    </div>

    <div class="card">
      <h2>2. md-meta 신규 레시피 생성 &amp; sync-marker 컴파일</h2>
      <label>신규 레시피 ID (kebab-case)</label>
      <input id="newRecipeId" value="webhook-event-spec" />
      <label>도메인 요구사항 설명</label>
      <textarea id="newRecipeDesc">웹훅 이벤트 규약 문서용 shared-marker-profile/v1을 정의하세요. id(WH-001 형식), status(enum), deliveryPolicy(at-least-once/exactly-once), retryCeilingMs(정수 metric)를 포함하세요.</textarea>
      <button onclick="startRecipeStream()">레시피 생성 · 컴파일 스트림 실행</button>
    </div>

    <div class="card">
      <h2>3. 실시간 AI SDK v7 Stream 로그</h2>
      <div class="event-log" id="eventLog"></div>
    </div>

    <div class="card">
      <h2>4. Mastra HITL 승인 게이트 (suspend / resume)</h2>
      <div id="hitlMeta" style="font-size:12px;color:var(--muted)">대기 중인 suspended 실행 없음</div>
      <div id="hitlActions" style="display:none">
        <label>검토자 코멘트</label>
        <input id="reviewerNote" value="4-gate verified in Studio" />
        <button class="ok" onclick="resumeActiveRun(true)">승인 (Approve)</button>
        <button class="err" onclick="resumeActiveRun(false)">반려 (Reject)</button>
      </div>
      <pre id="previewBox">{}</pre>
    </div>
  </div>

  <script>
    let activeRunId = null;
    const workspaceCatalogById = {};

    async function loadWorkspaces() {
      try {
        const res = await fetch('/api/studio/workspaces').then(r => r.json());
        const sel = document.getElementById('workspaceSelect');
        if (Array.isArray(res.workspaces) && res.workspaces.length > 0) {
          sel.innerHTML = '';
          for (const ws of res.workspaces) {
            workspaceCatalogById[ws.id] = ws;
            const opt = document.createElement('option');
            opt.value = ws.id;
            opt.textContent = ws.label || ws.id;
            sel.appendChild(opt);
          }
        }
      } catch (_) {}
    }

    async function reloadRecipesAndGraph() {
      const ws = document.getElementById('workspaceSelect').value;
      const cat = await fetch('/api/studio/recipes?workspace=' + encodeURIComponent(ws)).then(r => r.json());
      const sel = document.getElementById('authorRecipe');
      sel.innerHTML = '<option value="">자동 매칭 (registry filePatterns)</option>';
      for (const e of cat.entries || []) {
        const opt = document.createElement('option');
        opt.value = e.id;
        opt.textContent = e.id + ' (' + e.version + ')';
        sel.appendChild(opt);
      }
      const meta = workspaceCatalogById[ws];
      if (meta) {
        if (ws !== 'spec-ops') {
          document.getElementById('authorCaseId').value = '';
        }
        if (Array.isArray(meta.defaultTargetPaths) && meta.defaultTargetPaths.length > 0) {
          document.getElementById('authorTargets').value = meta.defaultTargetPaths.join(', ');
        }
        if (meta.samplePrompt) {
          document.getElementById('authorPrompt').value = meta.samplePrompt;
        }
      }
    }

    async function inspectActiveGraph() {
      const ws = document.getElementById('workspaceSelect').value;
      const g = await fetch('/api/studio/graph?workspace=' + encodeURIComponent(ws)).then(r => r.json());
      appendEvent('[graph:' + ws + '] passed=' + g.missingLinkAudit.passed + ' broken=' + g.missingLinkAudit.brokenGraphEdges.length + ' orphans=' + g.missingLinkAudit.orphanNodes.length, g.missingLinkAudit.passed ? 'ok' : 'warn');
      document.getElementById('previewBox').textContent = JSON.stringify(g.missingLinkAudit, null, 2) + '\\n\\n' + g.mermaid;
    }

    async function boot() {
      const h = await fetch('/api/studio/health').then(r => r.json());
      document.getElementById('healthBadge').textContent =
        h.engine + ' | ' + h.defaultQualityMode + ' | Langfuse=' + (h.langfuseEnabled ? 'ON' : 'OFF');
      await loadWorkspaces();
      await reloadRecipesAndGraph();
    }

    function appendEvent(msg, cls = '') {
      const el = document.createElement('div');
      el.className = 'ev ' + cls;
      el.textContent = msg;
      const box = document.getElementById('eventLog');
      box.prepend(el);
    }

    async function readSse(res) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const raw = line.slice(6).trim();
          if (!raw || raw === '[DONE]') continue;
          const evt = JSON.parse(raw);
          if (evt.type === 'data-stage') appendEvent('[stage] ' + evt.data.message);
          if (evt.type === 'data-recipe') appendEvent('[recipe] ' + evt.data.recipeId + ' (' + evt.data.matchedBy + ')', 'ok');
          if (evt.type === 'data-attempt') appendEvent('[model] attempt=' + evt.data.attempt + ' ' + evt.data.model + ' (' + (evt.data.reasoningEffort || 'default') + ')');
          if (evt.type === 'data-gate') appendEvent('[gate] pass=' + evt.data.passed + ' ms=' + evt.data.durationMs + ' codes=' + (evt.data.failureCodes || []).join(','), evt.data.passed ? 'ok' : 'warn');
          if (evt.type === 'data-compile') appendEvent('[compile] aligned=' + evt.data.aligned + ' issues=' + (evt.data.issues || []).length, evt.data.aligned ? 'ok' : 'warn');
          if (evt.type === 'data-suspend') {
            activeRunId = evt.data.runId;
            appendEvent('[suspend] runId=' + activeRunId + ' 승인 대기 중', 'warn');
            document.getElementById('hitlMeta').textContent = 'Run ' + activeRunId + ' (' + evt.data.runKind + ') — 승인 대기 중';
            document.getElementById('hitlActions').style.display = 'block';
            document.getElementById('previewBox').textContent = JSON.stringify(evt.data.suspendPayload, null, 2);
          }
          if (evt.type === 'error') appendEvent('[error] ' + evt.errorText, 'err');
        }
      }
    }

    async function startAuthorStream() {
      document.getElementById('eventLog').innerHTML = '';
      const caseId = document.getElementById('authorCaseId').value.trim();
      const body = {
        workspace: document.getElementById('workspaceSelect').value,
        qualityMode: document.getElementById('authorQuality').value,
        recipeId: document.getElementById('authorRecipe').value || undefined,
        targetPaths: document.getElementById('authorTargets').value.split(',').map(s => s.trim()).filter(Boolean),
        ...(caseId ? { caseId } : { prompt: document.getElementById('authorPrompt').value })
      };
      const res = await fetch('/api/studio/author/stream', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      await readSse(res);
    }

    async function startRecipeStream() {
      document.getElementById('eventLog').innerHTML = '';
      const body = {
        recipeId: document.getElementById('newRecipeId').value.trim(),
        domainDescription: document.getElementById('newRecipeDesc').value.trim(),
        qualityMode: document.getElementById('authorQuality').value,
      };
      const res = await fetch('/api/studio/recipes/stream', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      await readSse(res);
    }

    async function resumeActiveRun(approved) {
      if (!activeRunId) return;
      const res = await fetch('/api/studio/runs/' + activeRunId + '/resume', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          approved,
          reviewerNote: document.getElementById('reviewerNote').value,
          commitToTarget: false,
        }),
      }).then(r => r.json());
      appendEvent('[resumed] status=' + res.status, approved ? 'ok' : 'warn');
      document.getElementById('hitlMeta').textContent = 'Run ' + activeRunId + ' -> ' + res.status;
      document.getElementById('hitlActions').style.display = 'none';
      document.getElementById('previewBox').textContent = JSON.stringify(res, null, 2);
    }

    boot();
  </script>
</body>
</html>`
}
