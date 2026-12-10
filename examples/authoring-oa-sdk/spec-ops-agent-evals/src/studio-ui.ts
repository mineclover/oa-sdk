/**
 * Zero-Build Studio HTML Console UI renderer separated from HTTP routing (`studio-server.ts`).
 *
 * Surfaces:
 *   1. Document Authoring & 5-Gate Auto-Repair (`.dountil` + HITL)
 *   2. New `md-meta` Recipe Generation & `sync-marker` Compilation
 *   3. Real-Time Vercel AI SDK v7 `UIMessageStream` Event Log
 *   4. Restart-Safe Mastra HITL Approval Gate (`author` / `recipe` / `procedure-stage` / `procedure-dag`)
 *   5. Persistent SQLite Run History & Restart Recovery (`GET /api/studio/runs`)
 *   6. Agent Catalog Discovery (MCP 2026-07-28 · ACP v2) & Procedure DAG Runner (`GET /api/studio/agents`)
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
    header { padding: 16px 24px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    h1 { margin: 0; font-size: 18px; }
    .badges { display: flex; gap: 8px; flex-wrap: wrap; }
    .badge { padding: 3px 10px; border-radius: 999px; font-size: 12px; background: #0284c733; color: var(--accent); border: 1px solid #0284c788; }
    .badge.ok { background: #05966933; color: var(--ok); border-color: #05966988; }
    .badge.warn { background: #d9770633; color: var(--warn); border-color: #d9770688; }
    .badge.err { background: #dc262633; color: var(--err); border-color: #dc262688; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; padding: 20px 24px; max-width: 1440px; margin: 0 auto; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
    .card h2 { margin: 0 0 12px; font-size: 15px; color: var(--accent); display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    label { display: block; font-size: 12px; color: var(--muted); margin-top: 10px; margin-bottom: 4px; }
    input, select, textarea { width: 100%; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border); background: #0f172a; color: var(--text); font-size: 13px; }
    input[type="checkbox"] { width: auto; margin-right: 6px; }
    textarea { min-height: 86px; font-family: ui-monospace, SFMono-Regular, monospace; }
    button { margin-top: 12px; padding: 8px 14px; border-radius: 6px; border: none; background: var(--accent); color: #0f172a; font-weight: 600; cursor: pointer; font-size: 12px; }
    button.sm { margin-top: 0; padding: 4px 10px; font-size: 11px; }
    button.ok { background: var(--ok); }
    button.warn { background: var(--warn); color: #0f172a; }
    button.err { background: var(--err); color: #0f172a; margin-left: 8px; }
    pre { background: #020617; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow: auto; max-height: 320px; font-size: 12px; line-height: 1.45; }
    .event-log, .list-box { display: flex; flex-direction: column; gap: 6px; max-height: 280px; overflow: auto; }
    .ev, .list-row { padding: 8px 10px; border-radius: 6px; font-size: 12px; background: #0f172a; border-left: 3px solid var(--accent); }
    .ev.ok, .list-row.ok { border-left-color: var(--ok); }
    .ev.warn, .list-row.warn { border-left-color: var(--warn); }
    .ev.err, .list-row.err { border-left-color: var(--err); }
    .row-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .row-meta { color: var(--muted); font-size: 11px; margin-top: 4px; word-break: break-all; }
    .inline-check { display: flex; align-items: center; margin-top: 10px; font-size: 12px; color: var(--muted); }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Spec-Ops Studio <span style="font-weight:400;color:var(--muted)">Mastra + AI SDK v7 + MCP 2026-07-28 + ACP v2</span></h1>
    </div>
    <div class="badges">
      <span class="badge" id="healthBadge">Checking health...</span>
      <span class="badge" id="storageBadge">Storage: ...</span>
      <span class="badge" id="vaultBadge">Vault: ...</span>
    </div>
  </header>

  <div class="grid">
    <div class="card">
      <h2>1. 문서 작성 &amp; 5-게이트 자동 복구 (.dountil + HITL)</h2>
      <label>대상 워크스페이스</label>
      <select id="workspaceSelect" onchange="reloadWorkspaceContext()">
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
        <label class="inline-check">
          <input type="checkbox" id="commitToTargetCheck" />
          대상 워크스페이스/SpecVault에 커밋 반영 (commitToTarget)
        </label>
        <button class="ok" onclick="resumeActiveRun(true)">승인 (Approve)</button>
        <button class="err" onclick="resumeActiveRun(false)">반려 (Reject)</button>
      </div>
      <pre id="previewBox">{}</pre>
    </div>

    <div class="card">
      <h2>
        <span>5. 영속 실행 이력 &amp; 재기동 복구 (SQLite Run Recovery)</span>
        <button class="sm" onclick="reloadPersistedRuns()">새로고침</button>
      </h2>
      <div class="list-box" id="runsList">
        <div class="row-meta">실행 이력을 불러오는 중...</div>
      </div>
    </div>

    <div class="card">
      <h2>
        <span>6. Agent Catalog (MCP 2026-07-28 · ACP v2) &amp; DAG 위임</span>
        <button class="sm" onclick="reloadAgentCatalog()">새로고침</button>
      </h2>
      <div class="list-box" id="agentCatalogList" style="max-height:170px">
        <div class="row-meta">Agent Catalog를 불러오는 중...</div>
      </div>
      <label>절차 DAG 청사진 (현재 워크스페이스)</label>
      <select id="procedureBlueprintSelect"><option value="">청사진 없음</option></select>
      <button onclick="startProcedureDagStream()">절차 DAG 스트림 실행</button>
    </div>
  </div>

  <script>
    let activeRunId = null;
    let activeRunKind = 'author';
    const workspaceCatalogById = {};

    function resolveResumeEndpoint(runId, runKind) {
      const encoded = encodeURIComponent(runId);
      if (runKind === 'procedure-dag') return '/api/studio/procedures/runs/' + encoded + '/resume';
      if (runKind === 'procedure-stage') return '/api/studio/stages/runs/' + encoded + '/resume';
      return '/api/studio/runs/' + encoded + '/resume';
    }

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

    async function reloadWorkspaceContext() {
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
      await reloadProcedures(ws);
    }

    async function reloadProcedures(ws) {
      const procSel = document.getElementById('procedureBlueprintSelect');
      procSel.innerHTML = '';
      try {
        const res = await fetch('/api/studio/procedures?workspace=' + encodeURIComponent(ws)).then(r => r.json());
        const blueprints = Array.isArray(res.blueprints) ? res.blueprints : [];
        if (blueprints.length === 0) {
          procSel.innerHTML = '<option value="">등록된 DAG 청사진 없음</option>';
          return;
        }
        for (const bp of blueprints) {
          const opt = document.createElement('option');
          opt.value = bp.blueprintId || bp.id || '';
          opt.textContent = (bp.blueprintId || bp.id) + ' — ' + (bp.title || bp.description || 'procedure');
          procSel.appendChild(opt);
        }
      } catch (_) {
        procSel.innerHTML = '<option value="">청사진 조회 실패</option>';
      }
    }

    async function reloadPersistedRuns() {
      const box = document.getElementById('runsList');
      try {
        const res = await fetch('/api/studio/runs').then(r => r.json());
        const runs = Array.isArray(res.runs) ? res.runs : [];
        if (runs.length === 0) {
          box.innerHTML = '<div class="row-meta">저장된 실행 이력이 없습니다.</div>';
          return;
        }
        box.innerHTML = '';
        for (const run of runs) {
          const cls = run.status === 'suspended' ? 'warn' : run.status === 'completed' ? 'ok' : run.status === 'failed' ? 'err' : '';
          const row = document.createElement('div');
          row.className = 'list-row ' + cls;

          const head = document.createElement('div');
          head.className = 'row-head';
          const title = document.createElement('strong');
          title.textContent = run.runId + ' [' + (run.runKind || 'studio') + ']';
          const btn = document.createElement('button');
          btn.className = 'sm ' + (run.status === 'suspended' ? 'warn' : '');
          btn.textContent = run.status === 'suspended' ? 'HITL 복구' : '상세 보기';
          btn.onclick = () => inspectOrRecoverRun(run.runId, run.runKind || 'author');
          head.appendChild(title);
          head.appendChild(btn);

          const meta = document.createElement('div');
          meta.className = 'row-meta';
          meta.textContent =
            'status=' + run.status +
            ' | ws=' + (run.workspace || '-') +
            (run.blueprintId ? ' | bp=' + run.blueprintId : '') +
            (run.vaultDraftBranch ? ' | vault=' + run.vaultDraftBranch : '');

          row.appendChild(head);
          row.appendChild(meta);
          box.appendChild(row);
        }
      } catch (err) {
        box.innerHTML = '<div class="row-meta">실행 이력 조회 오류: ' + String(err) + '</div>';
      }
    }

    async function inspectOrRecoverRun(runId, runKind) {
      const detail = await fetch('/api/studio/runs/' + encodeURIComponent(runId)).then(r => r.json());
      activeRunId = detail.runId || runId;
      activeRunKind = detail.runKind || runKind || 'author';
      document.getElementById('previewBox').textContent = JSON.stringify(detail, null, 2);
      if (detail.status === 'suspended') {
        document.getElementById('hitlMeta').textContent =
          'Run ' + activeRunId + ' (' + activeRunKind + ') — 복구됨 · 승인 대기 중';
        document.getElementById('hitlActions').style.display = 'block';
        appendEvent('[recover] suspended runId=' + activeRunId + ' (' + activeRunKind + ') 로드 완료', 'warn');
      } else {
        document.getElementById('hitlMeta').textContent =
          'Run ' + activeRunId + ' (' + activeRunKind + ') — status=' + detail.status;
        document.getElementById('hitlActions').style.display = 'none';
      }
    }

    async function reloadAgentCatalog() {
      const box = document.getElementById('agentCatalogList');
      try {
        const res = await fetch('/api/studio/agents').then(r => r.json());
        const agents = Array.isArray(res.agents) ? res.agents : [];
        if (agents.length === 0) {
          box.innerHTML = '<div class="row-meta">노출된 Agent Catalog 엔트리가 없습니다.</div>';
          return;
        }
        box.innerHTML = '';
        for (const ag of agents) {
          const row = document.createElement('div');
          row.className = 'list-row ok';
          const head = document.createElement('div');
          head.className = 'row-head';
          const title = document.createElement('strong');
          title.textContent = ag.agentId + ' (' + ag.role + ')';
          const pill = document.createElement('span');
          pill.className = 'badge';
          pill.textContent = ag.workspacePolicy + ' | ' + ag.permissionBridgeMode;
          head.appendChild(title);
          head.appendChild(pill);

          const meta = document.createElement('div');
          meta.className = 'row-meta';
          meta.textContent =
            'MCP=' + (ag.mcp && ag.mcp.enabled ? (ag.mcp.exposedTools || []).join(',') : 'OFF') +
            ' | ACP=' + (ag.acp && ag.acp.enabled ? ag.acp.protocolVersion : 'OFF') +
            ' | gates=' + (ag.validationGates || []).join(',');

          row.appendChild(head);
          row.appendChild(meta);
          box.appendChild(row);
        }
      } catch (err) {
        box.innerHTML = '<div class="row-meta">Agent Catalog 조회 오류: ' + String(err) + '</div>';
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
      const storageBadge = document.getElementById('storageBadge');
      storageBadge.textContent = 'Storage: ' + (h.persistentStorage ? 'SQLite (Persistent)' : 'In-Memory');
      storageBadge.className = 'badge ' + (h.persistentStorage ? 'ok' : 'warn');
      const vaultBadge = document.getElementById('vaultBadge');
      vaultBadge.textContent = 'SpecVault: ' + (h.vaultEnabled ? 'CONNECTED' : 'OFF');
      vaultBadge.className = 'badge ' + (h.vaultEnabled ? 'ok' : '');

      await loadWorkspaces();
      await reloadWorkspaceContext();
      await Promise.all([reloadPersistedRuns(), reloadAgentCatalog()]);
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
            activeRunKind = evt.data.runKind || 'author';
            appendEvent('[suspend] runId=' + activeRunId + ' (' + activeRunKind + ') 승인 대기 중', 'warn');
            document.getElementById('hitlMeta').textContent = 'Run ' + activeRunId + ' (' + activeRunKind + ') — 승인 대기 중';
            document.getElementById('hitlActions').style.display = 'block';
            document.getElementById('previewBox').textContent = JSON.stringify(evt.data.suspendPayload, null, 2);
          }
          if (evt.type === 'error') appendEvent('[error] ' + evt.errorText, 'err');
        }
      }
      await reloadPersistedRuns();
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

    async function startProcedureDagStream() {
      const blueprintId = document.getElementById('procedureBlueprintSelect').value;
      if (!blueprintId) {
        appendEvent('[dag] 실행할 청사진이 선택되지 않았습니다.', 'warn');
        return;
      }
      document.getElementById('eventLog').innerHTML = '';
      const body = {
        workspace: document.getElementById('workspaceSelect').value,
        blueprintId,
        qualityMode: document.getElementById('authorQuality').value,
        commitToTarget: document.getElementById('commitToTargetCheck').checked,
      };
      const res = await fetch('/api/studio/procedures/run/stream', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      await readSse(res);
    }

    async function resumeActiveRun(approved) {
      if (!activeRunId) return;
      const endpoint = resolveResumeEndpoint(activeRunId, activeRunKind);
      const rawRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          approved,
          reviewerNote: document.getElementById('reviewerNote').value,
          commitToTarget: document.getElementById('commitToTargetCheck').checked,
        }),
      });
      const res = await rawRes.json();
      if (!rawRes.ok) {
        appendEvent('[resume-error ' + rawRes.status + '] ' + (res.error || 'Resume failed'), 'err');
        document.getElementById('previewBox').textContent = JSON.stringify(res, null, 2);
        return;
      }
      appendEvent('[resumed] runId=' + activeRunId + ' status=' + res.status, approved ? 'ok' : 'warn');
      document.getElementById('hitlMeta').textContent = 'Run ' + activeRunId + ' -> ' + res.status;
      document.getElementById('hitlActions').style.display = 'none';
      document.getElementById('previewBox').textContent = JSON.stringify(res, null, 2);
      await reloadPersistedRuns();
    }

    boot();
  </script>
</body>
</html>`
}
