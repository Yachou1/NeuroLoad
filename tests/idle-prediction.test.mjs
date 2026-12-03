import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const content = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8');
const origin = 'https://example.test';
const settle = () => new Promise(resolve => setImmediate(resolve));

async function setup({ count = 300, select = false } = {}) {
  let reads = 0, idle, finishPrediction;
  const timers = new Map(), messages = [], hints = [], listeners = new Map();
  class Anchor {
    constructor(url) { this.url = url; }
    isConnected = true;
    rel = '';
    get href() { reads++; return this.url; }
    closest() { return this; }
    hasAttribute(name) { return name === 'href'; }
    matches() { return false; }
  }
  const link = new Anchor(origin + '/article');
  const links = Array.from({ length: count }, () => new Anchor(link.url));
  links[0] = link;
  const document = {
    readyState: 'complete', visibilityState: 'visible', links,
    addEventListener(type, listener) { listeners.set(type, listener); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return { dataset: {} }; },
    head: { append(node) { hints.push(node); } },
  };
  const window = {
    addEventListener() {},
    requestIdleCallback(callback) { idle = callback; return 1; },
  };
  window.top = window;
  const chrome = { runtime: {
    onMessage: { addListener() {} },
    async sendMessage(message) {
      messages.push(message);
      if (message.type === 'BOOT') return { ok: true, config: { mode: 'measured' } };
      if (message.type === 'PREDICT' && select) return new Promise(resolve => { finishPrediction = resolve; });
      if (message.type === 'PLAN') return { ok: true, plan: { mode: 'measured', to: link.url,
        resources: [{ kind: 'document', url: link.url }] } };
      return { ok: true };
    },
  } };
  runInNewContext(content, {
    document, window, chrome, AbortController, URL, Element: Anchor, HTMLImageElement: class {},
    HTMLScriptElement: { supports: () => true }, location: { origin, href: origin + '/source' },
    innerWidth: 1200, innerHeight: 800, devicePixelRatio: 1, scrollY: 0, navigator: { onLine: true },
    performance: {
      now: () => 400, getEntriesByName: () => [],
      getEntriesByType: () => [{ redirectCount: 0, responseStatus: 200, encodedBodySize: 1024 }],
    },
    setTimeout(callback, ms) { timers.set(ms, callback); return ms; },
    clearTimeout(id) { timers.delete(id); },
  });
  await settle();
  timers.get(350)();
  return { document, link, messages, hints, reads: () => reads, runIdle: () => idle(),
    focus: (path) => listeners.get('focusin')({ isTrusted: true, target: new Anchor(origin + path) }),
    resolvePrediction: (url) => finishPrediction({ ok: true, to: url }) };
}

test('link scanning does zero work in the page sampling callback', async () => {
  const page = await setup({ count: 310 });
  assert.equal(page.reads(), 0);
  assert.ok(page.messages.some(message => message.type === 'LEARN'));
  await page.runIdle();
  assert.equal(page.reads(), 300);
  assert.equal(page.messages.filter(message => message.type === 'PREDICT').length, 1);
});

test('a page that becomes hidden before idle does not inspect links', async () => {
  const page = await setup();
  page.document.visibilityState = 'hidden';
  await page.runIdle();
  assert.equal(page.reads(), 0);
  assert.ok(!page.messages.some(message => message.type === 'PREDICT'));
});

for (const staysConnected of [true, false]) {
  test(staysConnected ? 'a current idle candidate can preload the document' : 'a removed idle candidate is not prefetched', async () => {
    const page = await setup({ count: 1, select: true });
    const running = page.runIdle();
    page.link.isConnected = staysConnected;
    page.resolvePrediction(page.link.url);
    await running;
    await settle();
    assert.equal(page.messages.filter(message => message.type === 'PLAN').length, Number(staysConnected));
    assert.equal(page.hints.length, Number(staysConnected));
  });
}

test('a different keyboard target prevents a pending idle prediction from emitting hints', async () => {
  const page = await setup({ count: 1, select: true });
  const running = page.runIdle();
  page.focus('/unknown');
  page.resolvePrediction(page.link.url);
  await running;
  await settle();
  assert.ok(!page.messages.some(message => message.type === 'PLAN'));
  assert.equal(page.hints.length, 0);
});
