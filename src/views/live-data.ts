/** 同源页面内读取；摘要、Zone枚举和计数共用请求池，不持久化业务状态。 */
import { WORKSPACE_PAGE_SIZE } from '../config'
import { LIVE_FAILURE_MESSAGES } from './components'
import { createShanghaiTimeFormatter } from './time'

export function liveDataScript(concurrency: number): string {
  return `((limit) => {
    const blocks = [...document.querySelectorAll('[data-live-account]')];
    if (blocks.length === 0) return;
    const formatShanghaiTime = (${createShanghaiTimeFormatter.toString()})();
    let generation = 0, active = 0;
    const queue = [], controllers = new Set(), values = new Map(), counts = new Map();
    const totals = document.querySelector('[data-live-totals]');
    const failureMessages = ${JSON.stringify(LIVE_FAILURE_MESSAGES)};
    const integer = value => Number.isSafeInteger(value) && value >= 0;
    const validResult = result => result && result.source === 'live' && typeof result.queriedAt === 'string'
      && Number.isFinite(Date.parse(result.queriedAt)) && ['ok', 'error'].includes(result.status);
    function text(block, resource, value) {
      const target = block.querySelector('[data-live-value="' + resource + '"]');
      if (target) {
        target.textContent = value;
        target.setAttribute('aria-label', (block.dataset.liveLabel || block.dataset.liveAccount) + ' · ' + (resource === 'dns' ? 'DNS记录 · ' : '') + value);
      }
    }
    function aggregate() {
      if (!totals) return;
      const denominator = Number(totals.dataset.liveAccountTotal);
      if (!integer(denominator)) return;
      for (const resource of ['zones', 'workers', 'dns']) {
        if (resource === 'dns' && counts.size === 0) continue;
        let known = 0, verified = 0;
        const rows = resource === 'dns' ? counts : values;
        rows.forEach(row => {
          const value = resource === 'dns' ? row.knownSubtotal : row[resource];
          if (integer(value) && integer(known + value)) {
            known += value;
            if (resource !== 'dns' || row.complete) verified++;
          }
        });
        const target = totals.querySelector('[data-live-total="' + resource + '"]');
        if (target) {
          target.querySelector('[data-live-total-number]').textContent = String(known);
          target.querySelector('[data-live-total-meta]').textContent = '已知小计 · 未完成账号：' + Math.max(0, denominator - verified);
        }
      }
    }
    function cancel() {
      generation++;
      for (const pending of queue.splice(0)) pending.reject(new Error('cancelled'));
      controllers.forEach(controller => controller.abort());
    }
    window.addEventListener('pagehide', cancel);
    document.querySelectorAll('[data-account-switch]').forEach(select => select.addEventListener('change', cancel));
    function pump() {
      while (active < limit && queue.length) {
        const job = queue.shift();
        if (job.generation !== generation) { job.reject(new Error('cancelled')); continue; }
        active++;
        const controller = new AbortController(); controllers.add(controller);
        (async () => {
          const response = await fetch(job.url, { headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin', signal: controller.signal });
          if (!response.ok) throw new Error('read failed');
          const body = await response.json();
          if (job.generation !== generation) throw new Error('cancelled');
          return body;
        })().then(job.resolve, job.reject).finally(() => { active--; controllers.delete(controller); pump(); });
      }
    }
    function read(path, expectedGeneration) {
      if (expectedGeneration !== generation) return Promise.reject(new Error('cancelled'));
      const url = new URL(path, location.origin);
      if (url.origin !== location.origin) return Promise.reject(new Error('invalid origin'));
      return new Promise((resolve, reject) => { queue.push({ url: url.pathname + url.search, generation: expectedGeneration, resolve, reject }); pump(); });
    }
    function countText(block, state) {
      state.complete = state.enumerationComplete && state.verifiedZones === state.enumeratedZones && state.unknownZones === 0;
      text(block, 'dns', (state.complete ? '完整总数：' : '已知小计：') + state.knownSubtotal
        + '\\n已统计Zone：' + state.verifiedZones + '/' + state.enumeratedZones
        + ' · 未知Zone：' + state.unknownZones + ' · 失败Zone：' + state.failedZones
        + (state.enumerationComplete ? '' : ' · 枚举未完成')
        + '\\n时间范围：' + formatShanghaiTime(state.startedAt) + ' — ' + (state.finishedAt ? formatShanghaiTime(state.finishedAt) : '查询中'));
      aggregate();
    }
    async function count(block) {
      const accountId = block.dataset.liveAccount, previous = counts.get(accountId);
      if (previous && previous.running && previous.generation === generation) return;
      const state = { accountId, generation, enumerationComplete: false, enumeratedZones: 0, verifiedZones: 0,
        unknownZones: 0, failedZones: 0, knownSubtotal: 0, startedAt: new Date().toISOString(), finishedAt: null, complete: false, running: true };
      counts.set(accountId, state); countText(block, state);
      const ids = new Set(); let page = 1, declared;
      try {
        while (true) {
          const body = await read('/zones?' + new URLSearchParams({ account: accountId, page: String(page) }), state.generation);
          const result = body.result, data = result && result.data;
          if (body.accountId !== accountId || !validResult(result) || result.status !== 'ok' || !data || !Array.isArray(data.items)
            || data.page !== page || data.pageSize !== ${WORKSPACE_PAGE_SIZE} || data.outOfRange !== false || data.items.length > data.pageSize
            || (data.total !== null && !integer(data.total))) throw new Error('invalid enumeration');
          if (declared === undefined) declared = data.total;
          if (declared !== data.total || (data.nextPage !== null && (!integer(data.nextPage) || data.nextPage <= page))) throw new Error('changed enumeration');
          const current = new Set();
          for (const zone of data.items) {
            if (!zone || typeof zone.id !== 'string' || zone.id.trim() === '' || ids.has(zone.id) || current.has(zone.id)) throw new Error('duplicate enumeration');
            current.add(zone.id);
          }
          if ((data.nextPage !== null && current.size === 0) || (declared !== null && ids.size + current.size > declared)) throw new Error('invalid progress');
          current.forEach(id => ids.add(id)); state.enumeratedZones = ids.size;
          if (data.nextPage === null) {
            if (declared !== null && ids.size !== declared) throw new Error('incomplete enumeration');
            state.enumerationComplete = true; break;
          }
          page = data.nextPage;
        }
      } catch {
        if (state.generation !== generation) return;
      }
      if (state.generation !== generation) return;
      await Promise.all([...ids].map(async zoneId => {
        try {
          const body = await read('/dns-records/count?' + new URLSearchParams({ account: accountId, zone: zoneId }), state.generation);
          const result = body.result, value = result && result.data;
          if (body.accountId !== accountId || !validResult(result) || result.status !== 'ok' || !value || value.zoneId !== zoneId
            || !integer(value.count) || !integer(state.knownSubtotal + value.count)) {
            state.unknownZones++; if (result && result.status === 'error') state.failedZones++;
          } else { state.knownSubtotal += value.count; state.verifiedZones++; }
        } catch {
          if (state.generation !== generation) return;
          state.unknownZones++; state.failedZones++;
        }
        if (state.generation === generation) countText(block, state);
      }));
      if (state.generation !== generation) return;
      state.finishedAt = new Date().toISOString(); state.running = false; countText(block, state);
    }
    blocks.forEach(block => {
      const accountId = block.dataset.liveAccount, expectedGeneration = generation;
      for (const [resource, label] of [['zones', 'Zone'], ['workers', 'Workers']]) text(block, resource, label + '：查询中');
      read('/accounts/' + encodeURIComponent(accountId) + '/summary', expectedGeneration).then(summary => {
        if (expectedGeneration !== generation) return;
        if (summary.accountId !== accountId) throw new Error('invalid account');
        const row = {};
        for (const [resource, label] of [['zones', 'Zone'], ['workers', 'Workers']]) {
          const result = summary[resource];
          row[resource] = validResult(result) && result.status === 'ok' && integer(result.data) ? result.data : null;
          const failure = validResult(result) && result.status === 'error' ? failureMessages[result.error && result.error.kind] : null;
          text(block, resource, label + '：' + (row[resource] === null ? '数量未知，请主动重查' : row[resource])
            + (typeof failure === 'string' ? ' · 读取失败：' + failure : '')
            + (validResult(result) ? '\\n查询时间：' + formatShanghaiTime(result.queriedAt) : ''));
        }
        values.set(accountId, row); aggregate();
      }).catch(() => {
        if (expectedGeneration !== generation) return;
        for (const [resource, label] of [['zones', 'Zone'], ['workers', 'Workers']]) text(block, resource, label + '：数量未知，请主动重查');
        values.set(accountId, { zones: null, workers: null }); aggregate();
      });
      const button = block.querySelector('[data-live-count]');
      if (button) button.addEventListener('click', () => { count(block).catch(() => {}); });
    });
  })(${JSON.stringify(concurrency)});`
}
