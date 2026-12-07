import { readFile } from 'node:fs/promises';

/** route.purpose -> 终端必须具备的能力 */
export const PURPOSE_CAPABILITY = {
  audio: 'audio',
  caption: 'caption',
  'in-person-notice': 'notice',
  'desk-answer': 'audio',
  transfer: 'audio',
  'visitor-leg': 'audio',
};

export class Directory {
  constructor(data) {
    this.data = data;
    this.sites = data.sites ?? {};
    this.terminals = new Map((data.terminals ?? []).map((t) => [t.id, t]));
    this.people = new Map((data.people ?? []).map((p) => [p.id, p]));
  }

  static async load(path) {
    return new Directory(JSON.parse(await readFile(path, 'utf8')));
  }

  getTerminal(id) {
    return this.terminals.get(id) ?? null;
  }

  getPerson(id) {
    return this.people.get(id) ?? null;
  }

  siteOfTerminal(terminalId) {
    const terminal = this.getTerminal(terminalId);
    return terminal ? terminal.location : null;
  }

  linkNameForSite(siteId) {
    return this.sites[siteId]?.link ?? null;
  }

  /** 名册里出现的全部链路名（每个地点声明的 uplink 名称） */
  linkNames() {
    return [...new Set(Object.values(this.sites).map((s) => s.link).filter(Boolean))];
  }

  hasCapability(terminalId, capability) {
    const terminal = this.getTerminal(terminalId);
    if (!terminal) return false;
    if (capability === 'notice') return true; // 通知通道不依赖媒体能力
    return Array.isArray(terminal.modes) && terminal.modes.includes(capability);
  }

  canConfirmDialog(terminalId) {
    return Boolean(this.getTerminal(terminalId)?.can_confirm_dialog);
  }

  /**
   * 某人在当前偏好覆盖下、具备相应能力的候选路由。
   * overrides: Map<personId, Map<routeKey, {eligible, reason}>>
   * addedRoutes: Map<personId, Route[]>（运行期新增的联系点）
   * 返回带判定原因的候选数组，供审计留痕。
   */
  candidateRoutes(personId, { overrides = {}, addedRoutes = {}, capability = null } = {}) {
    const person = this.getPerson(personId);
    const staticRoutes = person?.routes ?? [];
    const extra = typeof addedRoutes.get === 'function'
      ? (addedRoutes.get(personId) ?? [])
      : (addedRoutes[personId] ?? []);
    const routes = [...staticRoutes, ...extra];
    const pref = typeof overrides.get === 'function'
      ? (overrides.get(personId) ?? new Map())
      : (overrides[personId] ?? {});
    const prefGet = (key) => (typeof pref.get === 'function' ? pref.get(key) : pref[key]);
    const result = [];
    for (const route of routes) {
      const key = routeKey(route);
      const required = PURPOSE_CAPABILITY[route.purpose] ?? route.purpose;
      const capOk = this.hasCapability(route.endpoint, required === 'notice' ? 'notice' : required);
      const override = prefGet(key);
      const eligible = override ? override.eligible !== false : true;
      const capFiltered = capability ? required === capability || route.purpose === capability : true;
      result.push({
        route,
        key,
        endpoint: route.endpoint,
        purpose: route.purpose,
        requiredCapability: required,
        capabilityOk: capOk,
        eligible,
        preferenceReason: override?.reason ?? null,
        overrideAt: override?.at ?? null,
        matchesRequested: capFiltered,
        usable: eligible && capOk && capFiltered,
      });
    }
    return result;
  }
}

export function routeKey(route) {
  return `${route.endpoint}#${route.purpose}`;
}
