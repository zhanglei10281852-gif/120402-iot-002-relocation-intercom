/** 物业接听口径（策略版本）。变更在下个班次生效；已接通会话保留创建时的快照。 */
export const DEFAULT_POLICY = Object.freeze({
  version: 1,
  shift: 1,
  label: '标准人工值守',
  seatConcurrency: 1,
  /** 已发出接听承诺后，允许短时占席保住对话的宽限 */
  answerCommitGraceMs: 9000,
  /** 候接请求需要终端确认的时限；只看到 displayed 不算确认 */
  holdConfirmMs: 3000,
  /** 候接交回席位后，必须在此期限内明确接通或改走允许路径 */
  holdResolveMs: 12000,
  /** 字幕呼叫的答复时限（呼叫自带 answer_deadline_ms 时优先） */
  captionAnswerMs: 15000,
  /** 音频呼叫等待人工应答的时限 */
  audioAnswerMs: 30000,
  /** 时限错过后仍允许人工补接 */
  allowLateAnswer: true,
  /** 候接到期且席位被占时，自动改走该住户当前合格的替代路径 */
  autoReroute: true,
});

export function policyWith(overrides = {}, base = DEFAULT_POLICY) {
  return { ...base, ...overrides };
}
