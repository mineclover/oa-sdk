/**
 * Zero-Build Studio HTML Console UI renderer separated from HTTP routing (`studio-server.ts`).
 *
 * Surfaces:
 *   1. Document Authoring & 5-Gate Auto-Repair (`.dountil` + HITL)
 *   2. New `md-meta` Recipe Generation & `sync-marker` Compilation
 *   3. Real-Time Vercel AI SDK v7 `UIMessageStream` Event Log (with Cancel & Clear)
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
    .replace(/'/g, '&#39;')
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
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; padding: 20px 24px; max-width: 1440px; margin: 0 auto; }
    .card { min-width: 0; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
    .card h2 { margin: 0 0 12px; font-size: 15px; color: var(--accent); display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .header-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    label { display: block; font-size: 12px; color: var(--muted); margin-top: 10px; margin-bottom: 4px; }
    input, select, textarea { width: 100%; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border); background: #0f172a; color: var(--text); font-size: 13px; }
    input[type="checkbox"] { width: auto; margin-right: 6px; }
    textarea { min-height: 86px; font-family: ui-monospace, SFMono-Regular, monospace; }
    button { margin-top: 12px; padding: 8px 14px; border-radius: 6px; border: none; background: var(--accent); color: #0f172a; font-weight: 600; cursor: pointer; font-size: 12px; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.sm { margin-top: 0; padding: 4px 10px; font-size: 11px; }
    button.ghost { background: transparent; color: var(--muted); border: 1px solid var(--border); }
    button.ok { background: var(--ok); }
    button.warn { background: var(--warn); color: #0f172a; }
    button.err { background: var(--err); color: #0f172a; }
    .actions-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
    .actions-bar button { margin-top: 0; }
    pre { background: #020617; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow: auto; max-height: 320px; font-size: 12px; line-height: 1.45; }
    .event-log, .list-box { display: flex; flex-direction: column; gap: 6px; max-height: 280px; overflow: auto; }
    .ev, .list-row { padding: 8px 10px; border-radius: 6px; font-size: 12px; background: #0f172a; border-left: 3px solid var(--accent); word-break: break-word; }
    .ev.ok, .list-row.ok { border-left-color: var(--ok); }
    .ev.warn, .list-row.warn { border-left-color: var(--warn); }
    .ev.err, .list-row.err { border-left-color: var(--err); }
    .row-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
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
      <span class="badge" id="authBadge">Auth: OFF</span>
      <input id="studioAuthToken" type="password" placeholder="Bearer / oa1.* 토큰 (선택)" style="width:190px;padding:4px 8px;font-size:11px" />
      <button class="sm ghost" onclick="applyAuthToken()">토큰 적용</button>
    </div>
  </header>

  <div class="grid">
    <div class="card">
      <h2>1. 문서 작성 &amp; 5-게이트 자동 복구 (.dountil + HITL)</h2>
      <label for="workspaceSelect">대상 워크스페이스</label>
      <select id="workspaceSelect" onchange="reloadWorkspaceContext()">
${workspaceOptions}
      </select>
      <label for="authorRecipe">대상 레시피 (자동 또는 지정)</label>
      <select id="authorRecipe"><option value="">자동 매칭 (registry filePatterns)</option></select>
      <label for="authorQuality">품질/라우팅 정책</label>
      <select id="authorQuality">
        <option value="cost-first">cost-first (gpt-6-luna 주력, 실패 시 승격)</option>
        <option value="balanced">balanced (luna / terra / sol)</option>
        <option value="high-quality">high-quality (gpt-6.2-sol)</option>
      </select>
      <label for="authorCaseId">사전 케이스 ID (선택) 또는 자유 프롬프트</label>
      <input id="authorCaseId" placeholder="예: case-01-api-spec-add (비우면 아래 프롬프트 사용)" />
      <label for="authorTargets">대상 경로 (쉼표 구분)</label>
      <input id="authorTargets" value="docs/specs/authoring-interface-spec.md" />
      <label for="authorPrompt">작성 지시 프롬프트</label>
      <textarea id="authorPrompt">IF-009 Webhook Dispatch 인터페이스를 추가하고 검증 시나리오와 README 허브 링크를 유지하세요.</textarea>
      <div class="actions-bar">
        <button id="btnAuthorStream" onclick="startAuthorStream()">문서 작성 스트림 실행</button>
        <button id="btnInspectGraph" class="ok" onclick="inspectActiveGraph()">그래프 · 미싱링크 검사</button>
      </div>
    </div>

    <div class="card">
      <h2>2. md-meta 신규 레시피 생성 &amp; sync-marker 컴파일</h2>
      <label for="newRecipeId">신규 레시피 ID (kebab-case)</label>
      <input id="newRecipeId" value="webhook-event-spec" />
      <label for="newRecipeDesc">도메인 요구사항 설명</label>
      <textarea id="newRecipeDesc">웹훅 이벤트 규약 문서용 shared-marker-profile/v1을 정의하세요. id(WH-001 형식), status(enum), deliveryPolicy(at-least-once/exactly-once), retryCeilingMs(정수 metric)를 포함하세요.</textarea>
      <div class="actions-bar">
        <button id="btnRecipeStream" onclick="startRecipeStream()">레시피 생성 · 컴파일 스트림 실행</button>
      </div>
    </div>

    <div class="card">
      <h2>
        <span>3. 실시간 AI SDK v7 Stream 로그</span>
        <span class="header-actions">
          <button id="btnCancelStream" class="sm err" onclick="cancelActiveStream()" disabled>스트림 중지</button>
          <button class="sm ghost" onclick="clearEventLog()">로그 비우기</button>
        </span>
      </h2>
      <div class="event-log" id="eventLog" aria-live="polite">
        <div class="row-meta">실행 로그가 여기에 실시간으로 표시됩니다.</div>
      </div>
    </div>

    <div class="card">
      <h2>
        <span>4. Mastra HITL 승인 게이트 (suspend / resume)</span>
        <button id="btnCopyPreview" class="sm ghost" onclick="copyPreviewJson()">JSON 복사</button>
      </h2>
      <div id="hitlMeta" aria-live="polite" style="font-size:12px;color:var(--muted)">대기 중인 suspended 실행 없음</div>
      <div id="hitlActions" style="display:none">
        <label for="reviewerNote">검토자 코멘트</label>
        <input id="reviewerNote" value="4-gate verified in Studio" />
        <label class="inline-check" for="commitToTargetCheck">
          <input type="checkbox" id="commitToTargetCheck" />
          대상 워크스페이스/SpecVault에 커밋 반영 (commitToTarget)
        </label>
        <div class="actions-bar">
          <button id="btnApproveRun" class="ok" onclick="resumeActiveRun(true)">승인 (Approve)</button>
          <button id="btnRejectRun" class="err" onclick="resumeActiveRun(false)">반려 (Reject)</button>
        </div>
      </div>
      <pre id="previewBox">{}</pre>
    </div>

    <div class="card">
      <h2>
        <span>5. 영속 실행 이력 &amp; 재기동 복구 (SQLite Run Recovery)</span>
        <button id="btnReloadRuns" class="sm" onclick="reloadPersistedRuns()">새로고침</button>
      </h2>
      <div class="list-box" id="runsList">
        <div class="row-meta">실행 이력을 불러오는 중...</div>
      </div>
    </div>

    <div class="card">
      <h2>
        <span>6. Agent Catalog (MCP 2026-07-28 · ACP v2) &amp; DAG 위임</span>
        <button id="btnReloadAgents" class="sm" onclick="reloadAgentCatalog()">새로고침</button>
      </h2>
      <div class="list-box" id="agentCatalogList" style="max-height:170px">
        <div class="row-meta">Agent Catalog를 불러오는 중...</div>
      </div>
      <label for="procedureBlueprintSelect">절차 DAG 청사진 (현재 워크스페이스)</label>
      <select id="procedureBlueprintSelect"><option value="">청사진 없음</option></select>
      <div class="actions-bar">
        <button id="btnDagStream" onclick="startProcedureDagStream()">절차 DAG 스트림 실행</button>
      </div>
    </div>
  </div>

  <script>
    let activeRunId = null;
    let activeRunKind = 'author';
    let activeStreamController = null;
    const workspaceCatalogById = {};

    function setBoxMessage(box, text, cls) {
      const el = document.createElement('div');
      el.className = cls || 'row-meta';
      el.textContent = text;
      box.replaceChildren(el);
    }

    function setSelectPlaceholder(sel, text) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = text;
      sel.replaceChildren(opt);
    }

    function getStudioAuthHeaders(extra) {
      const headers = Object.assign({}, extra || {});
      const tok = (sessionStorage.getItem('oa_studio_auth_token') || '').trim();
      if (tok) {
        headers['authorization'] = 'Bearer ' + tok;
      }
      return headers;
    }

    async function applyAuthToken() {
      const inp = document.getElementById('studioAuthToken');
      const val = inp ? inp.value.trim() : '';
      if (val) sessionStorage.setItem('oa_studio_auth_token', val);
      else sessionStorage.removeItem('oa_studio_auth_token');
      await boot();
    }

    async function fetchJson(url, init) {
      const mergedInit = Object.assign({}, init || {}, {
        headers: getStudioAuthHeaders(init && init.headers ? init.headers : {}),
      });
      const res = await fetch(url, mergedInit);
      const raw = await res.text();
      let data = {};
      if (raw) {
        try {
          data = JSON.parse(raw);
        } catch (_) {
          data = { error: raw.slice(0, 300) };
        }
      }
      if (!res.ok) {
        const msg = (data && typeof data.error === 'string' && data.error) ? data.error : ('HTTP ' + res.status);
        const err = new Error(msg);
        err.status = res.status;
        err.payload = data;
        throw err;
      }
      return data;
    }

    async function withBusyButtons(buttonIds, busyText, fn) {
      const buttons = buttonIds
        .map((id) => document.getElementById(id))
        .filter(Boolean);
      const saved = buttons.map((b) => ({ el: b, disabled: b.disabled, text: b.textContent }));
      buttons.forEach((b, idx) => {
        b.disabled = true;
        if (idx === 0 && busyText) b.textContent = busyText;
      });
      try {
        return await fn();
      } finally {
        for (const item of saved) {
          item.el.disabled = item.disabled;
          item.el.textContent = item.text;
        }
      }
    }

    function setStreamActive(active) {
      const cancelBtn = document.getElementById('btnCancelStream');
      if (cancelBtn) cancelBtn.disabled = !active;
    }

    function cancelActiveStream() {
      if (activeStreamController) {
        activeStreamController.abort();
        activeStreamController = null;
        setStreamActive(false);
        appendEvent('[stream] 사용자 요청으로 스트림을 중지했습니다.', 'warn');
      }
    }

    function clearEventLog() {
      const box = document.getElementById('eventLog');
      setBoxMessage(box, '실행 로그가 여기에 실시간으로 표시됩니다.', 'row-meta');
    }

    async function copyPreviewJson() {
      const btn = document.getElementById('btnCopyPreview');
      const text = document.getElementById('previewBox').textContent || '';
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        }
        const prev = btn.textContent;
        btn.textContent = '복사됨';
        setTimeout(() => { btn.textContent = prev; }, 1200);
      } catch (err) {
        appendEvent('[copy-error] ' + (err instanceof Error ? err.message : String(err)), 'warn');
      }
    }

    function resolveResumeEndpoint(runId, runKind) {
      const encoded = encodeURIComponent(runId);
      if (runKind === 'procedure-dag') return '/api/studio/procedures/runs/' + encoded + '/resume';
      if (runKind === 'procedure-stage') return '/api/studio/stages/runs/' + encoded + '/resume';
      return '/api/studio/runs/' + encoded + '/resume';
    }

    async function loadWorkspaces() {
      try {
        const res = await fetchJson('/api/studio/workspaces');
        const sel = document.getElementById('workspaceSelect');
        if (Array.isArray(res.workspaces) && res.workspaces.length > 0) {
          const opts = [];
          for (const ws of res.workspaces) {
            workspaceCatalogById[ws.id] = ws;
            const opt = document.createElement('option');
            opt.value = ws.id;
            opt.textContent = ws.label || ws.id;
            opts.push(opt);
          }
          sel.replaceChildren(...opts);
        }
      } catch (err) {
        appendEvent('[workspaces-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
      }
    }

    async function reloadWorkspaceContext() {
      const ws = document.getElementById('workspaceSelect').value;
      const sel = document.getElementById('authorRecipe');
      setSelectPlaceholder(sel, '자동 매칭 (registry filePatterns)');
      try {
        const cat = await fetchJson('/api/studio/recipes?workspace=' + encodeURIComponent(ws));
        for (const e of cat.entries || []) {
          const opt = document.createElement('option');
          opt.value = e.id;
          opt.textContent = e.id + ' (' + e.version + ')';
          sel.appendChild(opt);
        }
      } catch (err) {
        appendEvent('[recipes-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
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
      try {
        const res = await fetchJson('/api/studio/procedures?workspace=' + encodeURIComponent(ws));
        const rawItems = Array.isArray(res.procedures)
          ? res.procedures
          : (Array.isArray(res.blueprints) ? res.blueprints : []);
        if (rawItems.length === 0) {
          setSelectPlaceholder(procSel, '등록된 DAG 청사진 없음');
          return;
        }
        const opts = [];
        for (const item of rawItems) {
          const bp = (item && item.blueprint) ? item.blueprint : item;
          const id = (bp && (bp.id || bp.blueprintId)) ? String(bp.id || bp.blueprintId) : '';
          if (!id) continue;
          const label = (bp && (bp.title || bp.description)) ? String(bp.title || bp.description) : 'procedure';
          const opt = document.createElement('option');
          opt.value = id;
          opt.textContent = id + ' — ' + label;
          opts.push(opt);
        }
        if (opts.length === 0) {
          setSelectPlaceholder(procSel, '등록된 DAG 청사진 없음');
          return;
        }
        procSel.replaceChildren(...opts);
      } catch (err) {
        setSelectPlaceholder(procSel, '청사진 조회 실패');
        appendEvent('[procedures-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
      }
    }

    async function reloadPersistedRuns() {
      const box = document.getElementById('runsList');
      try {
        const res = await fetchJson('/api/studio/runs');
        const runs = Array.isArray(res.runs) ? res.runs : [];
        if (runs.length === 0) {
          setBoxMessage(box, '저장된 실행 이력이 없습니다.');
          return;
        }
        const rows = [];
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
          rows.push(row);
        }
        box.replaceChildren(...rows);
      } catch (err) {
        setBoxMessage(box, '실행 이력 조회 오류: ' + (err instanceof Error ? err.message : String(err)));
      }
    }

    async function inspectOrRecoverRun(runId, runKind) {
      try {
        const detail = await fetchJson('/api/studio/runs/' + encodeURIComponent(runId));
        activeRunId = detail.runId || runId;
        activeRunKind = detail.runKind || runKind || 'author';
        document.getElementById('previewBox').textContent = JSON.stringify(detail, null, 2);
        if (detail.status === 'suspended') {
          const stageLabel = detail.suspendPayload && detail.suspendPayload.stageId
            ? (' stage=' + detail.suspendPayload.stageId)
            : '';
          document.getElementById('hitlMeta').textContent =
            'Run ' + activeRunId + ' (' + activeRunKind + stageLabel + ') — 복구됨 · 승인 대기 중';
          document.getElementById('hitlActions').style.display = 'block';
          appendEvent('[recover] suspended runId=' + activeRunId + ' (' + activeRunKind + ') 로드 완료', 'warn');
        } else {
          document.getElementById('hitlMeta').textContent =
            'Run ' + activeRunId + ' (' + activeRunKind + ') — status=' + detail.status;
          document.getElementById('hitlActions').style.display = 'none';
        }
      } catch (err) {
        appendEvent('[recover-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
      }
    }

    async function reloadAgentCatalog() {
      const box = document.getElementById('agentCatalogList');
      try {
        const res = await fetchJson('/api/studio/agents');
        const agents = Array.isArray(res.agents) ? res.agents : [];
        if (agents.length === 0) {
          setBoxMessage(box, '노출된 Agent Catalog 엔트리가 없습니다.');
          return;
        }
        const rows = [];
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
          rows.push(row);
        }
        box.replaceChildren(...rows);
      } catch (err) {
        setBoxMessage(box, 'Agent Catalog 조회 오류: ' + (err instanceof Error ? err.message : String(err)));
      }
    }

    async function inspectActiveGraph() {
      await withBusyButtons(['btnInspectGraph'], '검사 중...', async () => {
        try {
          const ws = document.getElementById('workspaceSelect').value;
          const g = await fetchJson('/api/studio/graph?workspace=' + encodeURIComponent(ws));
          const audit = g && g.missingLinkAudit ? g.missingLinkAudit : { passed: false, brokenGraphEdges: [], orphanNodes: [] };
          appendEvent(
            '[graph:' + ws + '] passed=' + audit.passed +
              ' broken=' + (audit.brokenGraphEdges || []).length +
              ' orphans=' + (audit.orphanNodes || []).length,
            audit.passed ? 'ok' : 'warn',
          );
          document.getElementById('previewBox').textContent =
            JSON.stringify(audit, null, 2) + '\\n\\n' + (g.mermaid || '');
        } catch (err) {
          appendEvent('[graph-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
        }
      });
    }

    async function boot() {
      try {
        const h = await fetchJson('/api/studio/health');
        const healthBadge = document.getElementById('healthBadge');
        healthBadge.textContent =
          h.engine + ' | ' + h.defaultQualityMode + ' | Langfuse=' + (h.langfuseEnabled ? 'ON' : 'OFF');
        healthBadge.className = 'badge ok';
        const storageBadge = document.getElementById('storageBadge');
        storageBadge.textContent = 'Storage: ' + (h.persistentStorage ? 'SQLite (Persistent)' : 'In-Memory');
        storageBadge.className = 'badge ' + (h.persistentStorage ? 'ok' : 'warn');
        const vaultBadge = document.getElementById('vaultBadge');
        vaultBadge.textContent = 'SpecVault: ' + (h.vaultEnabled ? 'CONNECTED' : 'OFF');
        vaultBadge.className = 'badge ' + (h.vaultEnabled ? 'ok' : '');
        const authBadge = document.getElementById('authBadge');
        if (authBadge) {
          authBadge.textContent = h.authEnabled
            ? (h.authRequired ? 'Auth: REQUIRED' : ('Auth: ' + (h.principalId || 'OK')))
            : 'Auth: OFF';
          authBadge.className = 'badge ' + (h.authEnabled ? (h.authRequired ? 'warn' : 'ok') : '');
        }
      } catch (err) {
        const healthBadge = document.getElementById('healthBadge');
        healthBadge.textContent = 'Health check failed';
        healthBadge.className = 'badge err';
        appendEvent('[boot-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
      }

      await loadWorkspaces();
      await reloadWorkspaceContext();
      await Promise.all([reloadPersistedRuns(), reloadAgentCatalog()]);
    }

    function appendEvent(msg, cls = '') {
      const box = document.getElementById('eventLog');
      if (box.firstElementChild && box.firstElementChild.classList.contains('row-meta')) {
        box.replaceChildren();
      }
      const el = document.createElement('div');
      el.className = 'ev ' + cls;
      el.textContent = msg;
      box.prepend(el);
    }

    function handleSseLine(line) {
      if (!line.startsWith('data: ')) return;
      const raw = line.slice(6).trim();
      if (!raw || raw === '[DONE]') return;
      let evt;
      try {
        evt = JSON.parse(raw);
      } catch (_) {
        appendEvent('[stream-raw] ' + raw.slice(0, 200), 'warn');
        return;
      }
      if (evt.type === 'data-stage' && evt.data) appendEvent('[stage] ' + evt.data.message);
      if (evt.type === 'data-recipe' && evt.data) appendEvent('[recipe] ' + evt.data.recipeId + ' (' + evt.data.matchedBy + ')', 'ok');
      if (evt.type === 'data-attempt' && evt.data) appendEvent('[model] attempt=' + evt.data.attempt + ' ' + evt.data.model + ' (' + (evt.data.reasoningEffort || 'default') + ')');
      if (evt.type === 'data-gate' && evt.data) appendEvent('[gate] pass=' + evt.data.passed + ' ms=' + evt.data.durationMs + ' codes=' + (evt.data.failureCodes || []).join(','), evt.data.passed ? 'ok' : 'warn');
      if (evt.type === 'data-compile' && evt.data) appendEvent('[compile] aligned=' + evt.data.aligned + ' issues=' + (evt.data.issues || []).length, evt.data.aligned ? 'ok' : 'warn');
      if (evt.type === 'data-procedure' && evt.data) {
        const d = evt.data;
        if (d.type === 'dag-start') appendEvent('[dag-start] ' + d.blueprintId + ' strata=' + JSON.stringify(d.strata));
        else if (d.type === 'stage-skipped') appendEvent('[stage-skipped] ' + d.stageId + ': ' + d.reason, 'warn');
        else if (d.type === 'slot-scan') appendEvent('[slot-scan] ' + d.blueprintId + '/' + d.stageId + ' entities=' + d.entityCount + ' openSlots=' + d.openSlotCount);
        else if (d.type === 'attempt-start') appendEvent('[dag-attempt] #' + d.attempt + '/' + d.maxAttempts + ' ' + d.model + ' (' + d.mode + ')');
        else if (d.type === 'proposals-applied') appendEvent('[dag-applied] #' + d.attempt + ' set=' + d.appliedSetCount + ' prose=' + d.appliedProseCount, 'ok');
        else if (d.type === 'slot-verify') appendEvent('[dag-verify] #' + d.attempt + ' openSlots=' + d.remainingOpenSlots + ' linkGate=' + (d.passedMissingLinkGate ? 'PASS' : 'FAIL'), d.passedMissingLinkGate ? 'ok' : 'warn');
        else if (d.type === 'run-completed') {
          appendEvent('[dag-completed] 실행 완료', 'ok');
          document.getElementById('previewBox').textContent = JSON.stringify(d.result, null, 2);
        }
      }
      if (evt.type === 'data-suspend' && evt.data) {
        activeRunId = evt.data.runId;
        activeRunKind = evt.data.runKind || 'author';
        const stageLabel = evt.data.suspendPayload && evt.data.suspendPayload.stageId
          ? (' stage=' + evt.data.suspendPayload.stageId)
          : '';
        appendEvent('[suspend] runId=' + activeRunId + ' (' + activeRunKind + stageLabel + ') 승인 대기 중', 'warn');
        document.getElementById('hitlMeta').textContent = 'Run ' + activeRunId + ' (' + activeRunKind + stageLabel + ') — 승인 대기 중';
        document.getElementById('hitlActions').style.display = 'block';
        document.getElementById('previewBox').textContent = JSON.stringify(evt.data.suspendPayload, null, 2);
      }
      if (evt.type === 'error') appendEvent('[error] ' + evt.errorText, 'err');
    }

    async function readSse(res) {
      if (!res.ok) {
        const rawErr = await res.text();
        let detail = rawErr;
        try {
          const parsed = JSON.parse(rawErr);
          if (parsed && parsed.error) detail = parsed.error;
          document.getElementById('previewBox').textContent = JSON.stringify(parsed, null, 2);
        } catch (_) {}
        appendEvent('[http ' + res.status + '] ' + (detail || 'Stream request failed'), 'err');
        return;
      }
      if (!res.body) {
        appendEvent('[stream-error] 응답 본문이 비어 있습니다.', 'err');
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            handleSseLine(line);
          }
        }
        buf += decoder.decode();
        if (buf.trim()) {
          for (const line of buf.split('\\n')) {
            handleSseLine(line);
          }
        }
      } finally {
        try { await reader.cancel(); } catch (_) {}
      }
      await reloadPersistedRuns();
    }

    async function runManagedStream(buttonId, busyLabel, url, body) {
      if (activeStreamController) {
        activeStreamController.abort();
      }
      const controller = new AbortController();
      activeStreamController = controller;
      setStreamActive(true);
      document.getElementById('eventLog').replaceChildren();
      try {
        await withBusyButtons([buttonId], busyLabel, async () => {
          const res = await fetch(url, {
            method: 'POST',
            headers: getStudioAuthHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          await readSse(res);
        });
      } catch (err) {
        if (!(err && err.name === 'AbortError')) {
          appendEvent('[stream-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
        }
      } finally {
        if (activeStreamController === controller) {
          activeStreamController = null;
          setStreamActive(false);
        }
      }
    }

    async function startAuthorStream() {
      const caseId = document.getElementById('authorCaseId').value.trim();
      const body = {
        workspace: document.getElementById('workspaceSelect').value,
        qualityMode: document.getElementById('authorQuality').value,
        recipeId: document.getElementById('authorRecipe').value || undefined,
        targetPaths: document.getElementById('authorTargets').value.split(',').map(s => s.trim()).filter(Boolean),
        ...(caseId ? { caseId } : { prompt: document.getElementById('authorPrompt').value })
      };
      await runManagedStream('btnAuthorStream', '작성 실행 중...', '/api/studio/author/stream', body);
    }

    async function startRecipeStream() {
      const body = {
        recipeId: document.getElementById('newRecipeId').value.trim(),
        domainDescription: document.getElementById('newRecipeDesc').value.trim(),
        qualityMode: document.getElementById('authorQuality').value,
      };
      await runManagedStream('btnRecipeStream', '레시피 컴파일 중...', '/api/studio/recipes/stream', body);
    }

    async function startProcedureDagStream() {
      const blueprintId = document.getElementById('procedureBlueprintSelect').value;
      if (!blueprintId) {
        appendEvent('[dag] 실행할 청사진이 선택되지 않았습니다.', 'warn');
        return;
      }
      const body = {
        workspace: document.getElementById('workspaceSelect').value,
        blueprintId,
        qualityMode: document.getElementById('authorQuality').value,
        commitToTarget: document.getElementById('commitToTargetCheck').checked,
      };
      await runManagedStream('btnDagStream', 'DAG 실행 중...', '/api/studio/procedures/run/stream', body);
    }

    async function resumeActiveRun(approved) {
      if (!activeRunId) return;
      await withBusyButtons(['btnApproveRun', 'btnRejectRun'], approved ? '승인 반영 중...' : '반려 처리 중...', async () => {
        try {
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
          const rawText = await rawRes.text();
          let res = {};
          try {
            res = rawText ? JSON.parse(rawText) : {};
          } catch (_) {
            res = { error: rawText };
          }
          if (!rawRes.ok) {
            appendEvent('[resume-error ' + rawRes.status + '] ' + (res.error || 'Resume failed'), 'err');
            document.getElementById('previewBox').textContent = JSON.stringify(res, null, 2);
            return;
          }
          if (res.status === 'suspended') {
            const nextStage = res.suspendPayload && res.suspendPayload.stageId
              ? (' stage=' + res.suspendPayload.stageId)
              : '';
            appendEvent('[suspend-next] runId=' + activeRunId + nextStage + ' 다음 단계 승인 대기 중', 'warn');
            document.getElementById('hitlMeta').textContent =
              'Run ' + activeRunId + ' (' + activeRunKind + nextStage + ') — 다음 단계 승인 대기 중';
            document.getElementById('hitlActions').style.display = 'block';
            document.getElementById('previewBox').textContent = JSON.stringify(res.suspendPayload || res, null, 2);
          } else {
            appendEvent('[resumed] runId=' + activeRunId + ' status=' + res.status, approved ? 'ok' : 'warn');
            document.getElementById('hitlMeta').textContent = 'Run ' + activeRunId + ' -> ' + res.status;
            document.getElementById('hitlActions').style.display = 'none';
            document.getElementById('previewBox').textContent = JSON.stringify(res, null, 2);
          }
          await reloadPersistedRuns();
        } catch (err) {
          appendEvent('[resume-error] ' + (err instanceof Error ? err.message : String(err)), 'err');
        }
      });
    }

    boot();
  </script>
</body>
</html>`
}
