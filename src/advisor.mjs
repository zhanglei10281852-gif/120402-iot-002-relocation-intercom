/**
 * 操作者视图的纯决策：来电是否真正接通、现在由谁回应、还能尝试哪种方式。
 * 只读取投影后的呼叫/席位/链路状态，不产生副作用，便于测试。
 */

export function advisor(call, state, directory = null, now = Date.now()) {
  const seat = state.seat;
  const seatCall = seat?.conversationId ? state.conversations[seat.conversationId]?.callKey : null;
  const isSeatOccupant = seatCall === call.key;
  const conv = call.conversationId ? state.conversations[call.conversationId] : null;

  const dialogLeg = call.offers
    .map((id) => state.offers[id])
    .find((o) => o && (o.status === 'dialog-open' || o.status === 'confirmed'));
  const farConnected = Boolean(call.farDialogConfirmed || dialogLeg);
  const seatAnswered = Boolean(call.answeredAt);
  const realConnected = call.status === 'connected' || (seatAnswered && farConnected);

  // 当前回应责任人
  let responseOwner = null;
  if (call.status === 'ended') {
    responseOwner = null;
  } else if (conv?.phase === 'held' && conv.hold?.state === 'confirmed') {
    const responderOffer = state.offers[conv.responderOfferId];
    responseOwner = responderOffer
      ? { kind: 'endpoint', endpoint: responderOffer.endpoint, label: `候接中：${responderOffer.endpoint}` }
      : { kind: 'desk', seatId: seat?.id, label: '服务席（须在候接时限内处理）' };
  } else if (isSeatOccupant || (conv && ['connecting', 'live', 'transferring'].includes(conv.phase))) {
    responseOwner = { kind: 'seat', seatId: seat?.id ?? 'desk-1', label: '当前服务员席位' };
  } else {
    const activeResident = call.offers
      .map((id) => state.offers[id])
      .find((o) => o?.purpose?.startsWith('resident') || o?.purpose === 'caption' || o?.purpose === 'audio');
    responseOwner = activeResident
      ? { kind: 'endpoint', endpoint: activeResident.endpoint, label: activeResident.endpoint }
      : { kind: 'desk-queue', label: '服务席待处理提醒（尚未人工应答）' };
  }

  const actions = [];
  const deadlineLeft = call.answerDeadlineAt ? Math.max(0, call.answerDeadlineAt - now) : null;
  const holdConfirmLeft = conv?.hold?.state === 'requested' ? Math.max(0, conv.hold.confirmDeadlineAt - now) : null;
  const holdResolveLeft = conv?.hold?.state === 'confirmed' ? Math.max(0, conv.hold.resolveDeadlineAt - now) : null;

  if (call.status !== 'ended') {
    if (!seatAnswered) {
      if (!seat?.status || seat.status === 'free') {
        actions.push({
          key: 'answer',
          label: '人工应答（占用唯一席位）',
          method: 'POST',
          path: `/api/calls/${encodeURIComponent(call.key)}/answer`,
          body: { mode: call.originMedia === 'caption' ? 'caption' : 'audio' },
        });
      } else if (seatCall && seatCall !== call.key) {
        const occupant = state.calls[seatCall];
        actions.push({
          key: 'seat-busy',
          label: `席位正被 ${seatCall} 占用，不能假设对方已收到提示而释放`,
          disabled: true,
          reason: 'seat-occupied',
          occupantCallKey: seatCall,
        });
        if (occupant) {
          actions.push({
            key: 'hold-occupant',
            label: `让 ${seatCall} 进入终端可确认候接以交回席位`,
            method: 'POST',
            path: `/api/calls/${encodeURIComponent(seatCall)}/hold`,
          });
        }
      }
      // 该呼叫仍有合格的住户替代路径时可改走
      for (const offer of call.offers.map((id) => state.offers[id])) {
        if (offer && ['route', 'resident-audio', 'resident-caption'].includes(offer.kind ?? offer.purpose) && offer.status !== 'revoked' && offer.status !== 'cancelled') {
          actions.push({
            key: 'route-wait',
            label: `住户路径 ${offer.endpoint}（${offer.purpose}）状态：${offer.status}`,
            disabled: true,
          });
        }
      }
    }

    if (isSeatOccupant && !realConnected) {
      actions.push({
        key: 'wait-dialog',
        label: call.visitorPromptState === 'displayed'
          ? '访客已看到接入提示，但远端尚未确认对话（displayed ≠ 接通）'
          : '等待门口机回报 displayed / dialog-open',
        disabled: true,
      });
      actions.push({
        key: 'inject-audio',
        label: '向门口机发送一段席方语音（产生可被 type19 确认的下行片段）',
        method: 'POST',
        path: `/api/calls/${encodeURIComponent(call.key)}/seat-media`,
        body: { chunk: 1, duration_ms: 1, pcm_base64: 'AAAAAAAAAAAAAAAAAAAAAA==' },
      });
      if (conv?.hold?.state !== 'requested') {
        actions.push({
          key: 'hold',
          label: '短时占席等待，或发起需终端确认的候接',
          method: 'POST',
          path: `/api/calls/${encodeURIComponent(call.key)}/hold`,
        });
      }
      actions.push({
        key: 'transfer',
        label: '中途移交另一地点值守终端（需目的端确认）',
        method: 'POST',
        path: `/api/calls/${encodeURIComponent(call.key)}/transfer`,
        body: { targetEndpoint: '__choose__' },
        targets: transferTargets(call, state, directory),
      });
      actions.push({
        key: 'hangup',
        label: '结束本路呼叫',
        method: 'POST',
        path: `/api/calls/${encodeURIComponent(call.key)}/hangup`,
      });
    }

    if (conv?.hold?.state === 'requested') {
      actions.push({
        key: 'wait-hold-confirm',
        label: holdConfirmLeft > 0
          ? `候接等待终端确认，剩余 ${holdConfirmLeft}ms（仅 displayed 不释放席位）`
          : '候接确认已超时：席位仍被本路占用，可重试或恢复通话',
        disabled: true,
      });
      actions.push({
        key: 'resume',
        label: '取消候接、恢复本路通话',
        method: 'POST',
        path: `/api/calls/${encodeURIComponent(call.key)}/resume`,
      });
    }

    if (conv?.hold?.state === 'confirmed' || call.status === 'held') {
      if (seat?.status === 'free') {
        actions.push({
          key: 'resume',
          label: '确认接通：恢复本路并重新占席',
          method: 'POST',
          path: `/api/calls/${encodeURIComponent(call.key)}/resume`,
        });
      } else {
        actions.push({
          key: 'resume-blocked',
          label: `席位已被 ${seatCall} 占用，本路只能改走允许路径`,
          disabled: true,
        });
      }
      actions.push({
        key: 'reroute',
        label: '在时限内改走住户当前合格路径 / 另一地点值守终端',
        method: 'POST',
        path: `/api/calls/${encodeURIComponent(call.key)}/reroute`,
        targets: rerouteTargets(call, state, directory),
      });
      actions.push({
        key: 'hangup',
        label: '结束本路呼叫并发送结案通知',
        method: 'POST',
        path: `/api/calls/${encodeURIComponent(call.key)}/hangup`,
      });
      if (holdResolveLeft != null) {
        actions.push({
          key: 'hold-deadline',
          label: `候接解决时限剩余 ${holdResolveLeft}ms，到期系统将按口径自动接通或改路`,
          disabled: true,
        });
      }
    }

    if (call.deadlineMissedAt && state.policy?.allowLateAnswer && !seatAnswered) {
      actions.push({
        key: 'answer-late',
        label: '答复时限已过，仍可人工补接（会记录逾期）',
        method: 'POST',
        path: `/api/calls/${encodeURIComponent(call.key)}/answer`,
      });
    }

    const pendingTransfer = call.offers.map((id) => state.offers[id]).find(
      (o) => o?.purpose === 'transfer' && ['created', 'awaiting-link', 'dispatched', 'displayed'].includes(o.status),
    );
    if (pendingTransfer) {
      actions.push({
        key: 'wait-transfer-confirm',
        label: pendingTransfer.status === 'awaiting-link'
          ? `跨区链路中断，移交 ${pendingTransfer.endpoint} 待链路恢复后送达`
          : `移交 ${pendingTransfer.endpoint} 等待目的端确认（未确认前不切换、不启第二通）`,
        disabled: true,
      });
    }
  }

  return {
    connected: realConnected,
    farDialogConfirmed: Boolean(call.farDialogConfirmed),
    seatAnswered,
    responseOwner,
    deadlineLeft,
    holdConfirmLeft,
    holdResolveLeft,
    actions,
  };
}

function transferTargets(call, state, directory) {
  if (!directory) return [];
  return [...directory.terminals.values()]
    .filter((t) => t.id !== call.terminalId && t.location !== 'consulting-desk')
    .map((t) => ({
      endpoint: t.id,
      location: t.location,
      modes: t.modes,
      canConfirmDialog: Boolean(t.can_confirm_dialog),
      linkUp: state.links?.[directory.linkNameForSite(t.location)] !== false,
    }));
}

function rerouteTargets(call, state, directory) {
  const base = transferTargets(call, state, directory);
  const person = directory?.getPerson(call.recipientId);
  const routeEndpoints = new Set((person?.routes ?? []).map((r) => r.endpoint));
  return base.filter((t) => routeEndpoints.has(t.endpoint) || true).map((t) => ({
    ...t,
    preferred: routeEndpoints.has(t.endpoint),
  }));
}
