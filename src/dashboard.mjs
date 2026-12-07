export function renderDashboard() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>临迁门口呼叫服务 · 服务席控制台</title>
<style>
  :root { --bg:#0f172a; --panel:#1e293b; --line:#334155; --txt:#e2e8f0; --muted:#94a3b8; --ok:#22c55e; --warn:#f59e0b; --bad:#ef4444; --info:#38bdf8; }
  * { box-sizing:border-box; }
  body { margin:0; font:14px/1.5 system-ui,"PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--txt); }
  header { padding:12px 18px; background:#111c33; border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:12px; align-items:center; }
  header h1 { font-size:17px; margin:0; margin-right:auto; }
  .pill { background:var(--panel); border:1px solid var(--line); border-radius:999px; padding:3px 12px; font-size:12px; color:var(--muted); }
  .pill b { color:var(--txt); }
  main { padding:16px; display:grid; grid-template-columns: 380px 1fr; gap:16px; align-items:start; }
  @media (max-width: 1000px){ main { grid-template-columns:1fr; } }
  .panel { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:14px; margin-bottom:16px; }
  .panel h2 { font-size:14px; margin:0 0 10px; color:var(--info); }
  .seat { font-size:15px; font-weight:600; }
  .seat.free { color:var(--ok); } .seat.busy { color:var(--warn); }
  .call { border:1px solid var(--line); border-radius:10px; padding:12px; margin-bottom:12px; background:#172033; }
  .call.connected { border-color:var(--ok); }
  .call.ended { opacity:.62; }
  .call-head { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .call-key { font-family:ui-monospace,monospace; font-size:12px; color:var(--muted); word-break:break-all; }
  .badge { font-size:11px; padding:2px 8px; border-radius:6px; border:1px solid var(--line); }
  .b-incoming,.b-awaiting-answer{ color:var(--info); border-color:var(--info); }
  .b-answered{ color:var(--warn); border-color:var(--warn); }
  .b-connected{ color:var(--ok); border-color:var(--ok); }
  .b-held{ color:#c084fc; border-color:#c084fc; }
  .b-deadline-missed{ color:var(--bad); border-color:var(--bad); }
  .b-ended{ color:var(--muted); }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:5px; }
  .dot.ok{ background:var(--ok);} .dot.no{ background:var(--bad);} .dot.wait{ background:var(--warn);}
  .meta { color:var(--muted); font-size:12px; margin:6px 0; }
  .actions { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; align-items:center; }
  button { background:#2563eb; color:#fff; border:0; border-radius:7px; padding:6px 10px; font-size:12px; cursor:pointer; }
  button:hover { filter:brightness(1.12); }
  button.ghost { background:#334155; }
  button.danger { background:#b91c1c; }
  button.ok { background:#15803d; }
  button:disabled { background:#334155; color:#94a3b8; cursor:not-allowed; }
  .note { font-size:12px; color:var(--muted); margin-top:6px; }
  .note.warn { color:var(--warn); } .note.bad { color:var(--bad); } .note.ok { color:var(--ok); }
  select,input { background:#0f172a; color:var(--txt); border:1px solid var(--line); border-radius:6px; padding:5px 8px; font-size:12px; }
  .row { display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin:6px 0; }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  td,th { text-align:left; padding:4px 6px; border-bottom:1px solid var(--line); }
  pre.audit { background:#0b1220; border:1px solid var(--line); border-radius:8px; padding:10px; max-height:420px; overflow:auto; font-size:11px; white-space:pre-wrap; }
  .link-up{color:var(--ok)} .link-down{color:var(--bad)}
  #toast { position:fixed; right:16px; bottom:16px; background:#0b1220; border:1px solid var(--info); border-radius:8px; padding:10px 14px; max-width:420px; font-size:12px; display:none; z-index:9; }
</style>
</head>
<body>
<header>
  <h1>临迁过渡期 · 门口呼叫服务台</h1>
  <span class="pill">班次 <b id="shift">-</b></span>
  <span class="pill">接听口径 <b id="policy">-</b></span>
  <span class="pill" id="links-pill">链路 -</span>
  <span class="pill" id="seat-pill">席位 -</span>
  <button class="ghost" id="btn-refresh">刷新</button>
</header>
<main>
  <div>
    <section class="panel">
      <h2>唯一服务席（一路实时谈话）</h2>
      <div id="seat" class="seat">加载中…</div>
      <div id="seat-conv" class="note"></div>
    </section>
    <section class="panel">
      <h2>地点链路（可单独断开/恢复）</h2>
      <div id="links"></div>
    </section>
    <section class="panel">
      <h2>接听口径（复核后下一班生效）</h2>
      <div class="row">
        <label>候接确认ms <input id="p-holdconfirm" type="number" value="3000" style="width:90px"></label>
        <label>候接解决ms <input id="p-holdresolve" type="number" value="12000" style="width:90px"></label>
        <label>字幕时限ms <input id="p-caption" type="number" value="15000" style="width:90px"></label>
      </div>
      <div class="row">
        <button id="btn-policy-now">立即生效</button>
        <button class="ghost" id="btn-policy-next">下一班生效</button>
        <button class="ok" id="btn-shift">推进班次</button>
      </div>
      <div id="policy-msg" class="note"></div>
    </section>
    <section class="panel">
      <h2>联系方式资格变更</h2>
      <div class="row">
        <input id="c-person" placeholder="住户ID 如 resident-7" value="resident-7" style="width:130px">
        <input id="c-endpoint" placeholder="终端ID" value="portable-01" style="width:130px">
        <select id="c-purpose"><option>caption</option><option>audio</option><option>in-person-notice</option></select>
      </div>
      <div class="row">
        <button class="danger" id="btn-revoke">撤销该联系点资格</button>
        <button class="ok" id="btn-restore">恢复资格</button>
      </div>
      <div class="row">
        <input id="c-newendpoint" placeholder="新联系点终端 如 duty-s" style="width:150px">
        <select id="c-newpurpose"><option>caption</option><option>audio</option></select>
        <button id="btn-contact-change">联系点变更并改投</button>
      </div>
    </section>
    <section class="panel">
      <h2>事后核对</h2>
      <div class="row">
        <input id="audit-key" placeholder="呼叫 key（终端:boot:ring）" style="width:260px">
        <button id="btn-audit">核对实际走向</button>
      </div>
      <pre id="audit-out" class="audit" style="display:none"></pre>
    </section>
  </div>
  <div>
    <section class="panel">
      <h2>呼叫队列与协调（<span id="call-count">0</span>）</h2>
      <div id="calls">加载中…</div>
    </section>
  </div>
</main>
<div id="toast"></div>
<script>
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function toast(msg, bad) {
    var t = $('toast');
    t.textContent = msg;
    t.style.display = 'block';
    t.style.borderColor = bad ? 'var(--bad)' : 'var(--info)';
    clearTimeout(t._timer);
    t._timer = setTimeout(function () { t.style.display = 'none'; }, 6000);
  }
  function api(path, body) {
    return fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }
  function fmtLeft(ms) { if (ms == null) return ''; return Math.max(0, Math.round(ms / 100) / 10) + 's'; }

  function actionHtml(a, key) {
    var timer = '';
    if (a.holdConfirmLeft != null) timer += ' (' + fmtLeft(a.holdConfirmLeft) + ')';
    if (a.holdResolveLeft != null) timer += ' (' + fmtLeft(a.holdResolveLeft) + ')';
    if (a.disabled) {
      return '<span class="note ' + (a.reason ? 'warn' : '') + '">• ' + esc(a.label) + timer + '</span>';
    }
    if (a.key === 'transfer' || a.key === 'reroute') {
      var opts = (a.targets || []).map(function (t) {
        return '<option value="' + esc(t.endpoint) + '">' + esc(t.endpoint + ' @' + t.location + (t.linkUp === false ? ' [链路断]' : '')) + '</option>';
      }).join('');
      return '<span class="actions">'
        + '<select data-target-select="' + esc(key) + '||' + esc(a.key) + '">' + opts + '</select>'
        + '<button data-target-act="' + esc(a.key) + '" data-call-key="' + esc(key) + '">' + esc(a.label) + '</button></span>';
    }
    var cls = a.key === 'hangup' ? 'danger' : (a.key === 'answer' || a.key === 'answer-late' ? 'ok' : (a.key === 'hold' ? 'ghost' : ''));
    return '<button class="' + cls + '" data-call-act="' + esc(a.key) + '" data-path="' + esc(a.path) + '">' + esc(a.label) + '</button>';
  }

  function renderAudit(r) {
    if (!r.found) return '未找到呼叫';
    var id = r.identity;
    var s = '呼叫 ' + r.callKey + '\\n来源 ' + id.terminal + ' / ' + id.boot + ' / ' + id.ring + ' @' + id.site
      + '\\n收件人 ' + id.recipient + (id.recipientKnown ? '' : '（名册外）') + ' 补报 ' + r.redeliveries.length + '\\n';
    var o = r.outcome;
    s += '结局 ' + o.status + ' 应答=' + Boolean(o.answeredAt) + ' 接通=' + o.connected
      + ' 提示=' + o.visitorPromptState + ' 策略v' + o.policyVersion + '\\n\\n路由:\\n';
    r.offers.forEach(function (of) {
      var d = (of.delivery && of.delivery.counts) || {};
      s += ' - ' + of.purpose + ' -> ' + of.endpoint + ' [' + of.status + '] 资格=' + (of.eligibility.eligible !== false ? '成立' : '失效')
        + ' 回报=' + of.reports.map(function (x) { return x.kind; }).join('>')
        + ' 台账 等' + (d.waiting || 0) + ' 发' + (d.sent || 0) + ' 认' + (d.confirmed || 0)
        + ' 缺' + (d.missing || 0) + ' 阻' + (d.blocked || 0) + '\\n';
    });
    r.notices.forEach(function (n) { s += ' * ' + (n.code || 'notice') + ': ' + (n.message || n.text) + '\\n'; });
    r.seatTimeline.forEach(function (e) { s += '  ' + e.seq + ' ' + e.type + ' ' + JSON.stringify(e.data) + '\\n'; });
    return s;
  }

  function renderState(s) {
    $('shift').textContent = s.shift;
    $('policy').textContent = 'v' + s.policy.version + ' · ' + s.policy.label + (s.pendingPolicy ? '（下一班 v' + s.pendingPolicy.version + ' 待生效）' : '');
    var seat = s.seat;
    var seatEl = $('seat');
    if (seat && seat.status === 'occupied') {
      seatEl.className = 'seat busy';
      seatEl.textContent = '● 占席中：' + (seat.conversation ? seat.conversation.callKey : seat.conversationId);
    } else {
      seatEl.className = 'seat free';
      seatEl.textContent = '○ 席位空闲（可接一路）';
    }
    $('seat-conv').textContent = seat && seat.conversation
      ? ('阶段 ' + seat.conversation.phase + ' · 模式 ' + seat.conversation.mode + (seat.conversation.hold && seat.conversation.hold.state !== 'none' ? ' · 候接 ' + seat.conversation.hold.state : ''))
      : '一位服务员同一时刻只保持一路实时谈话';
    $('seat-pill').innerHTML = '席位 <b class="' + (seat && seat.status === 'occupied' ? 'link-down' : 'link-up') + '">' + (seat && seat.status === 'occupied' ? '占用' : '空闲') + '</b>';
    $('links-pill').innerHTML = '链路 ' + s.links.map(function (l) {
      return '<b class="' + (l.up ? 'link-up' : 'link-down') + '">' + esc(l.name) + (l.up ? ' 通' : ' 断') + '</b>';
    }).join(' / ');
    $('links').innerHTML = '<table><tr><th>链路名</th><th>状态</th><th>操作</th></tr>'
      + s.links.map(function (l) {
        return '<tr><td>' + esc(l.name) + '</td><td class="' + (l.up ? 'link-up' : 'link-down') + '">' + (l.up ? '在线' : '已断开') + '</td>'
          + '<td>' + (l.up
            ? '<button class="danger" data-link-name="' + esc(l.name) + '" data-link-op="pause">断开</button>'
            : '<button class="ok" data-link-name="' + esc(l.name) + '" data-link-op="resume">恢复</button>') + '</td></tr>';
      }).join('') + '</table>';

    $('call-count').textContent = s.calls.length;
    var box = $('calls');
    if (!s.calls.length) { box.innerHTML = '<div class="note">暂无来件。启动 lab/feed.mjs 或 lab/portable.mjs 发起联调。</div>'; return; }
    box.innerHTML = s.calls.map(function (c) {
      var adv = c.advisor;
      var owner = adv.responseOwner ? esc(adv.responseOwner.label) : '—';
      var offers = c.offers.map(function (o) {
        return '<tr><td>' + esc(o.purpose) + '</td><td>' + esc(o.endpoint) + '</td><td>' + esc(o.status) + '</td><td>' + esc((o.reports || []).map(function (r) { return r.kind; }).join(',') || '—') + '</td></tr>';
      }).join('');
      var ms = c.mediaSummary || {};
      var notices = (c.notices || []).slice(-3).map(function (n) {
        var warn = (n.code === 'route-revoked' || n.code === 'handoff-gap' || n.code === 'reconnect-gap' || n.code === 'answer-deadline') ? ' warn' : '';
        return '<div class="note' + warn + '">• ' + esc(n.message || n.text) + '</div>';
      }).join('');
      var actions = adv.actions.map(function (a) { return actionHtml(a, c.key); }).join('');
      var conn = adv.connected
        ? '<span class="dot ok"></span>真正接通'
        : (c.farDialogConfirmed ? '<span class="dot ok"></span>' : '<span class="dot wait"></span>未确认对话');
      return '<div class="call ' + (c.status === 'connected' ? 'connected' : '') + ' ' + (c.status === 'ended' ? 'ended' : '') + '">'
        + '<div class="call-head">'
        + '<span class="badge b-' + esc(c.status) + '">' + esc(c.status) + '</span>' + conn
        + '<b>' + esc(c.recipientId || '未知住户') + '</b><span class="pill">' + esc(c.siteId || '?') + '</span>'
        + '<span class="pill">' + esc(c.originMedia) + '</span>'
        + (adv.deadlineLeft != null ? '<span class="pill" style="color:var(--bad)">答复剩余 ' + fmtLeft(adv.deadlineLeft) + '</span>' : '')
        + '<span style="margin-left:auto"><button class="ghost" data-audit-key="' + esc(c.key) + '">核对走向</button></span>'
        + '</div>'
        + '<div class="call-key">' + esc(c.key) + '</div>'
        + '<div class="meta">当前回应：<b>' + owner + '</b> · 提示状态：' + esc(c.visitorPromptState)
        + ' · 补报 ' + c.redeliveries.length + ' 次 · 片段台账 等' + (ms.waiting || 0) + '/发' + (ms.sent || 0)
        + '/认' + (ms.confirmed || 0) + '/缺' + (ms.missing || 0) + '/阻' + (ms.blocked || 0) + '</div>'
        + '<details><summary class="note">路由腿与回报（' + c.offers.length + '）</summary>'
        + '<table><tr><th>用途</th><th>端点</th><th>状态</th><th>设备回报</th></tr>' + offers + '</table></details>'
        + notices
        + '<div class="actions">' + actions + '</div>'
        + '</div>';
    }).join('');
  }

  function refresh() {
    return api('/api/state').then(renderState).catch(function (e) {
      $('calls').innerHTML = '<div class="note bad">状态获取失败：' + esc(e.message) + '</div>';
    });
  }
  function showAudit() {
    var key = $('audit-key').value.trim();
    if (!key) return;
    return api('/api/calls/' + encodeURIComponent(key) + '/audit').then(function (r) {
      var out = $('audit-out');
      out.style.display = 'block';
      out.textContent = renderAudit(r);
    }).catch(function (e) { toast('核对失败：' + e.message, true); });
  }

  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest('button');
    if (!btn) return;
    if (btn.dataset.callAct) {
      var path = btn.dataset.path;
      var body = btn.dataset.callAct === 'inject-audio'
        ? { chunk: 1, duration_ms: 1, pcm_base64: 'AAAAAAAAAAAAAAAAAAAAAA==' }
        : {};
      btn.disabled = true;
      api(path, body).then(function () { return refresh(); }).then(function () { toast('操作已执行：' + btn.textContent); })
        .catch(function (e) { toast('操作失败：' + e.message, true); return refresh(); });
    } else if (btn.dataset.targetAct) {
      var key = btn.dataset.callKey;
      var action = btn.dataset.targetAct;
      var sel = document.querySelector('select[data-target-select="' + key + '||' + action + '"]');
      var target = sel ? sel.value : null;
      var url = '/api/calls/' + encodeURIComponent(key) + '/' + (action === 'transfer' ? 'transfer' : 'reroute');
      btn.disabled = true;
      api(url, { targetEndpoint: target }).then(function () { return refresh(); })
        .then(function () { toast('已发起 ' + action + ' -> ' + target + '，等待目的端确认'); })
        .catch(function (e) { toast('操作失败：' + e.message, true); return refresh(); });
    } else if (btn.dataset.linkName) {
      var name = btn.dataset.linkName;
      var op = btn.dataset.linkOp;
      api('/api/links/' + encodeURIComponent(name) + '/' + op, {}).then(refresh)
        .then(function () { toast('链路 ' + name + ' 已' + (op === 'pause' ? '断开' : '恢复')); })
        .catch(function (e) { toast(e.message, true); });
    } else if (btn.dataset.auditKey) {
      $('audit-key').value = btn.dataset.auditKey;
      showAudit();
    }
  });

  $('btn-refresh').addEventListener('click', refresh);
  $('btn-audit').addEventListener('click', showAudit);
  $('btn-policy-now').addEventListener('click', function () { applyPolicy('now'); });
  $('btn-policy-next').addEventListener('click', function () { applyPolicy('next-shift'); });
  $('btn-shift').addEventListener('click', function () {
    api('/api/shifts/advance', {}).then(function (r) {
      toast('已推进到班次 ' + r.shift + '，当前口径 v' + r.policy.version);
      return refresh();
    }).catch(function (e) { toast(e.message, true); });
  });
  $('btn-revoke').addEventListener('click', function () { setEligibility(false); });
  $('btn-restore').addEventListener('click', function () { setEligibility(true); });
  $('btn-contact-change').addEventListener('click', contactChange);

  function policyPatch() {
    return {
      holdConfirmMs: Number($('p-holdconfirm').value),
      holdResolveMs: Number($('p-holdresolve').value),
      captionAnswerMs: Number($('p-caption').value)
    };
  }
  function applyPolicy(effective) {
    api('/api/policy', { patch: policyPatch(), effective: effective }).then(function (r) {
      $('policy-msg').textContent = effective === 'next-shift'
        ? '已预约下一班生效（当前 v' + r.policy.version + ' 待班）'
        : '口径已立即更新为 v' + r.policy.version;
      return refresh();
    }).catch(function (e) { toast(e.message, true); });
  }
  function setEligibility(eligible) {
    api('/api/contacts/preference', {
      personId: $('c-person').value.trim(), endpoint: $('c-endpoint').value.trim(),
      purpose: $('c-purpose').value, eligible: eligible,
      reason: eligible ? '人工恢复' : '服务台变更联系点资格'
    }).then(function () {
      toast('资格已更新：' + (eligible ? '恢复' : '撤销'));
      return refresh();
    }).catch(function (e) { toast(e.message, true); });
  }
  function contactChange() {
    api('/api/contacts/contact-change', {
      personId: $('c-person').value.trim(),
      fromEndpoint: $('c-endpoint').value.trim(),
      fromPurpose: $('c-purpose').value,
      toRoute: { endpoint: $('c-newendpoint').value.trim(), purpose: $('c-newpurpose').value },
      reason: '控制台联系点变更'
    }).then(function () { toast('联系点已变更并尝试改投'); return refresh(); })
      .catch(function (e) { toast(e.message, true); });
  }

  refresh();
  setInterval(refresh, 1000);
})();
</script>
</body>
</html>`;
}
