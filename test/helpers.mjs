import { Directory } from '../src/directory.mjs';
import { Journal } from '../src/journal.mjs';
import { Engine } from '../src/engine.mjs';

export const LAB_DIRECTORY = {
  sites: {
    'unit-b': { link: 'resident-original' },
    'swing-block': { link: 'resident-relocation' },
    'consulting-desk': { link: 'desk-fabric' },
  },
  terminals: [
    { id: 'old-door-b', location: 'unit-b', modes: ['audio', 'display'], can_confirm_dialog: false, buffer_chunks: 3 },
    { id: 'duty-b', location: 'unit-b', modes: ['audio'], can_confirm_dialog: true, buffer_chunks: 4 },
    { id: 'portable-01', location: 'swing-block', modes: ['caption', 'display', 'media-ack'], can_confirm_dialog: true, buffer_chunks: 2 },
    { id: 'duty-s', location: 'swing-block', modes: ['audio', 'caption'], can_confirm_dialog: true, buffer_chunks: 4 },
    { id: 'partner-seat', location: 'consulting-desk', modes: ['audio', 'caption'], can_confirm_dialog: true },
  ],
  people: [
    {
      id: 'resident-2',
      routes: [
        { endpoint: 'old-door-b', purpose: 'audio' },
        { endpoint: 'duty-b', purpose: 'audio' },
        { endpoint: 'partner-seat', purpose: 'in-person-notice', only_notify: true },
      ],
    },
    { id: 'resident-7', routes: [{ endpoint: 'portable-01', purpose: 'caption' }] },
    { id: 'resident-text', routes: [{ endpoint: 'portable-01', purpose: 'caption' }] },
    { id: 'resident-notify', routes: [{ endpoint: 'partner-seat', purpose: 'in-person-notice', only_notify: true }] },
  ],
};

export function makeDirectory(data = LAB_DIRECTORY) {
  return new Directory(structuredClone(data));
}

/**
 * 确定性引擎夹具：手动时钟 + 内存日志 + 假传输。
 * autoSend=true 时 device-command 提交即被模拟传输成功交接（command-sent）。
 */
export function createHarness({ now = 1_000_000, policy = {}, directoryData = LAB_DIRECTORY, autoSend = true, journal = null } = {}) {
  let clock = now;
  const directory = makeDirectory(directoryData);
  const log = journal ?? new Journal(null);
  const engine = new Engine({ directory, journal: log, now: () => clock, policy });
  const commands = [];
  const sent = [];
  engine.on('event', (ev) => {
    if (ev.type === 'device-command') {
      commands.push(ev.data);
      if (autoSend) engine.commandSent(ev.data.cmdId, 'fake-conn');
    }
  });
  return {
    engine, directory, commands, sent,
    get t() { return clock; },
    setClock(value) { clock = value; },
    advance(ms) { clock += ms; return clock; },
    sendNow(cmdId) { engine.commandSent(cmdId, 'fake-conn'); sent.push(cmdId); },
    byOffer(offerId) { return commands.filter((c) => c.offerId === offerId); },
    commandsTo(terminalId) { return commands.filter((c) => c.terminalId === terminalId); },
    loginLegacy(terminalId = 'old-door-b', boot = 'day-a', extra = {}) {
      return engine.handleDeviceLogin({
        connId: `tcp-${terminalId}`, terminal: terminalId, boot, tick_ms: 1000,
        features: ['audio', 'display'], buffer_chunks: 3, transport: 'tcp', ...extra,
      });
    },
    legacyRing({ terminal = 'old-door-b', boot = 'day-a', ring = 'ring-19', recipient = 'resident-2', tick_ms = 1080, ...rest } = {}) {
      return engine.handleLegacyRing(
        { terminal, ring, recipient, tick_ms, ...rest },
        { connId: `tcp-${terminal}` },
      );
    },
    portable(event) {
      return engine.handlePortableEvent({ device: 'portable-01', boot: 'day-a', ...event });
    },
    report(offerId, kind, extra = {}) {
      return engine.handleOfferReport({ offer: offerId, kind, ...extra });
    },
    ack(offerId, chunk, extra = {}) {
      return engine.handleChunkAck({ offer: offerId, chunk, ...extra });
    },
  };
}

export function basePolicy(overrides = {}) {
  return {
    answerCommitGraceMs: 500,
    holdConfirmMs: 200,
    holdResolveMs: 400,
    captionAnswerMs: 300,
    audioAnswerMs: 5000,
    ...overrides,
  };
}
