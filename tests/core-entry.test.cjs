// `@devicai/ui/core` is what a React Native app imports: no DOM, no CSS, no
// markdown renderer, no avatar renderer, nothing touched while loading. These
// tests keep it that way — first by walking the source graph, then by loading
// the built entry in plain Node (no jsdom) with the browser globals booby-
// trapped — and cover what React Native needs from the logic itself:
// `{ uri, name, type }` attachments, an injected `fetch`, and a `fetch` that
// cannot stream.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { execSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const ts = require('typescript');
const React = require('react');
const { act, create } = require('react-test-renderer');
const { loadTs } = require('./helpers/loadTs.cjs');

global.IS_REACT_ACT_ENVIRONMENT = true;
const root = path.join(__dirname, '..');
const src = (file) => path.join(root, 'src', file);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What no module reachable from the core entry may import. */
const FORBIDDEN = [/^react-dom(\/|$)/, /^markdown-to-jsx(\/|$)/, /^blobatar(\/|$)/, /\.css$/];
/** Bare imports the core entry is allowed to have at all. */
const ALLOWED_BARE = new Set(['react', 'react/jsx-runtime']);

function resolveSource(from, request) {
  const base = path.resolve(path.dirname(from), request);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`cannot resolve ${request} from ${from}`);
}

/**
 * Every module specifier a file pulls in at runtime: value imports and
 * re-exports, and `import()` (Metro bundles those too). Type-only imports
 * are erased and do not count.
 */
function runtimeImports(file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const typeOnly = clause && (clause.isTypeOnly || (
        !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((element) => element.isTypeOnly)
      ));
      if (!typeOnly) found.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const typeOnly = node.isTypeOnly || (
        node.exportClause && ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((element) => element.isTypeOnly)
      );
      if (!typeOnly) found.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] && ts.isStringLiteral(node.arguments[0])
    ) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function sourceGraph(entry) {
  const seen = new Map();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    const imports = runtimeImports(file);
    seen.set(file, imports);
    for (const request of imports) {
      if (request.startsWith('.')) queue.push(resolveSource(file, request));
    }
  }
  return seen;
}

test('nothing reachable from src/core.ts imports the DOM, CSS, markdown or avatars', () => {
  const graph = sourceGraph(src('core.ts'));
  const offences = [];
  for (const [file, imports] of graph) {
    for (const request of imports) {
      const relative = path.relative(root, file);
      if (FORBIDDEN.some((pattern) => pattern.test(request))) offences.push(`${relative} → ${request}`);
      else if (!request.startsWith('.') && !ALLOWED_BARE.has(request)) offences.push(`${relative} → ${request} (new bare import)`);
      else if (request.startsWith('.') && /\/components\//.test(resolveSource(file, request))) offences.push(`${relative} → ${request} (a component)`);
    }
  }
  assert.deepEqual(offences, []);
  assert.ok(graph.size > 10, `walked ${graph.size} modules`);
});

/** Exported names of a TypeScript entry, types included. */
function exportedNames(entry) {
  const program = ts.createProgram([entry], {
    jsx: ts.JsxEmit.ReactJSX, moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020, skipLibCheck: true, noEmit: true,
  });
  const checker = program.getTypeChecker();
  const symbol = checker.getSymbolAtLocation(program.getSourceFile(entry));
  return new Set(checker.getExportsOfModule(symbol).map((exported) => exported.getName()));
}

test('every name in core is also exported, unchanged, from the main entry', () => {
  const core = exportedNames(src('core.ts'));
  const main = exportedNames(src('index.ts'));
  const missing = [...core].filter((name) => !main.has(name));
  assert.deepEqual(missing, []);
  for (const name of [
    'DevicProvider', 'DevicContext', 'useDevicContext', 'useOptionalDevicContext',
    'useDevicChat', 'useModelInterface', 'usePolling',
    'DevicApiClient', 'createSharedSession', 'useAssistantInfo', 'forgetAssistant',
    'DevicTranslationsProvider', 'useTranslations', 'createTranslator',
    'segmentToolCalls', 'collectSubagentActivities',
    'ChatMessage', 'RealtimeChatHistory', 'PendingToolApproval', 'TenantLimitExceeded', 'ModelInterfaceTool',
    'DevicUploadFile', 'NativeFileDescriptor',
  ]) assert.ok(core.has(name), `core exports ${name}`);
});

test('package.json publishes ./core with ESM, CJS and types, and react-dom is optional', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.exports['./core'], {
    types: './dist/esm/core.d.ts', import: './dist/esm/core.js', require: './dist/cjs/core.js',
  });
  assert.equal(pkg.peerDependenciesMeta['react-dom'].optional, true);
  assert.equal(pkg.peerDependenciesMeta['markdown-to-jsx'].optional, true);
  assert.ok(!('react-dom' in (pkg.dependencies ?? {})), 'react-dom is never installed for you');
});

// --- The built entry, in plain Node -----------------------------------------

describeBuilt();
function describeBuilt() {
  const dist = (file) => path.join(root, 'dist', file);
  before(() => {
    // Always rebuild: a stale `dist` would test yesterday's graph.
    execSync('npx rollup -c --silent', { cwd: root, stdio: 'pipe' });
  });

  /** Fails loudly if anything touches a browser global or a forbidden module. */
  function trapped(run) {
    const globals = ['window', 'document', 'localStorage', 'sessionStorage'];
    const saved = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    const touched = [];
    for (const name of globals) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get() { touched.push(name); throw new Error(`${name} touched while loading`); },
      });
    }
    const originalLoad = Module._load;
    const loaded = [];
    Module._load = function (request, ...rest) {
      if (FORBIDDEN.some((pattern) => pattern.test(request))) loaded.push(request);
      return originalLoad.call(this, request, ...rest);
    };
    const restore = () => {
      Module._load = originalLoad;
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
    };
    return Promise.resolve().then(run).then(
      (value) => { restore(); return { value, touched, loaded }; },
      (error) => { restore(); throw error; },
    );
  }

  test('the built ESM graph from dist/esm/core.js has no forbidden import', () => {
    const seen = new Set();
    const queue = [dist('esm/core.js')];
    const offences = [];
    while (queue.length) {
      const file = queue.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      for (const request of runtimeImports(file)) {
        if (request.startsWith('.')) queue.push(path.resolve(path.dirname(file), request));
        else if (!ALLOWED_BARE.has(request)) offences.push(`${path.relative(root, file)} → ${request}`);
      }
      if (FORBIDDEN.some((pattern) => pattern.test(file))) offences.push(file);
    }
    assert.deepEqual(offences, []);
  });

  test('require("@devicai/ui/core") loads in Node without jsdom and touches no browser global', async () => {
    const { value: core, touched, loaded } = await trapped(() => require(dist('cjs/core.js')));
    assert.deepEqual(touched, []);
    assert.deepEqual(loaded, []);
    for (const name of ['DevicProvider', 'useDevicChat', 'DevicApiClient', 'collectSubagentActivities', 'segmentToolCalls', 'createTranslator']) {
      assert.equal(typeof core[name], 'function', `cjs exports ${name}`);
    }
  });

  test('import("@devicai/ui/core") loads as ESM in Node and touches no browser global', async () => {
    const { value: core, touched } = await trapped(() => import(pathToFileURL(dist('esm/core.js')).href));
    assert.deepEqual(touched, []);
    for (const name of ['DevicProvider', 'useDevicChat', 'DevicApiClient', 'usePolling', 'useModelInterface']) {
      assert.equal(typeof core[name], 'function', `esm exports ${name}`);
    }
  });

  test('the package resolves ./core through its own exports map', () => {
    const resolved = require.resolve('@devicai/ui/core', { paths: [root] });
    assert.equal(resolved, dist('cjs/core.js'));
  });
}

// --- React Native behaviour, exercised through the source --------------------

const { DevicApiClient } = loadTs(src('api/client.ts'));
const { consumeChatStream } = loadTs(src('utils/consumeChatStream.ts'));
const { useDevicChat } = loadTs(src('hooks/useDevicChat.ts'));
const { DevicProvider } = loadTs(src('provider/DevicProvider.tsx'));

/** React Native's FormData: records parts as given, `{ uri, name, type }` included. */
class RecordingFormData {
  constructor() { this.parts = []; }
  append(field, value, name) { this.parts.push({ field, value, name }); }
}

function withFormData(run) {
  const original = global.FormData;
  global.FormData = RecordingFormData;
  return Promise.resolve().then(run).finally(() => { global.FormData = original; });
}

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const photo = { uri: 'file:///var/mobile/photo.jpg', name: 'photo.jpg', type: 'image/jpeg' };

test('uploadFile sends a { uri, name, type } descriptor as it is, through the injected fetch', async () => {
  await withFormData(async () => {
    const calls = [];
    global.fetch = () => { throw new Error('the global fetch must not be used'); };
    const client = new DevicApiClient({
      apiKey: 'key', baseUrl: 'http://api.test',
      fetch: async (url, init) => { calls.push({ url, init }); return json({ name: 'photo.jpg', downloadUrl: 'https://cdn/photo.jpg', fileType: 'image' }); },
    });
    const result = await client.uploadFile(photo);
    assert.equal(result.downloadUrl, 'https://cdn/photo.jpg');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://api.test/api/v1/files/upload');
    assert.deepEqual(calls[0].init.body.parts, [{ field: 'file', value: photo, name: undefined }]);
  });
});

test('uploadFile still sends a browser File with its own name', async () => {
  await withFormData(async () => {
    let body;
    const client = new DevicApiClient({ apiKey: 'key', baseUrl: 'http://api.test', fetch: async (_url, init) => { body = init.body; return json({ name: 'a.txt', downloadUrl: 'u', fileType: 'document' }); } });
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    await client.uploadFile(file);
    assert.equal(body.parts[0].value, file);
    assert.equal(body.parts[0].name, 'a.txt');
    const blob = new Blob(['x'], { type: 'text/plain' });
    await client.uploadFile(blob);
    assert.equal(body.parts[0].value, blob, 'a bare Blob is accepted too');
  });
});

test('transcribeAudio takes a { uri, name, type } recording', async () => {
  await withFormData(async () => {
    let body;
    const client = new DevicApiClient({ apiKey: 'key', baseUrl: 'http://api.test', fetch: async (_url, init) => { body = init.body; return json({ text: 'hola', transcriptId: 't1' }); } });
    const recording = { uri: 'file:///tmp/rec.m4a', name: 'rec.m4a', type: 'audio/m4a' };
    const result = await client.transcribeAudio(recording, { language: 'es' });
    assert.equal(result.text, 'hola');
    assert.deepEqual(body.parts[0], { field: 'audio', value: recording, name: undefined });
    await client.transcribeAudio(recording, { fileName: 'voice.m4a' });
    assert.equal(body.parts[0].value.name, 'voice.m4a', 'fileName still renames it');
    assert.equal(body.parts[0].value.uri, recording.uri);
  });
});

test('a response with no readable body is "streaming unavailable", not a crash', async () => {
  const headers = { 'Content-Type': 'text/event-stream' };
  await assert.rejects(consumeChatStream(new Response(null, { headers }), () => {}), /unavailable/);
  // React Native's whatwg-fetch: a body-ish object with no reader.
  const fake = { ok: true, headers: new Headers(headers), body: {} };
  await assert.rejects(consumeChatStream(fake, () => {}), /unavailable/);
});

/**
 * React Native in miniature: a `fetch` whose responses have no body to read
 * (the stream route included), uploads as `{ uri, name, type }`, and a global
 * `fetch` that must never be reached because the provider was given one.
 */
async function nativeConversation({ streaming }) {
  const requests = [];
  let polls = 0;
  const userTurn = { uid: 'u1', role: 'user', chatUid: 'chat-1', timestamp: 1, content: { message: 'look', files: [{ name: 'photo.jpg', url: 'https://cdn/photo.jpg', type: 'image' }] } };
  const reply = { uid: 'a1', role: 'assistant', chatUid: 'chat-1', timestamp: 2, content: { message: 'Nice photo' } };
  const nativeFetch = async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    requests.push({ line: `${init.method || 'GET'} ${pathname}${search}`, body: init.body });
    if (pathname.endsWith('/files/upload')) return json({ name: 'photo.jpg', downloadUrl: 'https://cdn/photo.jpg', fileType: 'image' });
    if (init.method === 'POST' && pathname.endsWith('/messages')) return json({ chatUid: 'chat-1' });
    if (pathname.endsWith('/stream')) {
      // What React Native's own fetch resolves with: headers, but no body.
      return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'text/event-stream' }), body: undefined };
    }
    if (pathname.endsWith('/realtime')) {
      polls += 1;
      return json({ chatUID: 'chat-1', clientUID: 'c', status: polls < 2 ? 'processing' : 'completed', chatHistory: polls < 2 ? [userTurn] : [userTurn, reply] });
    }
    return json({ identifier: 'asst', name: 'Assistant' });
  };
  global.fetch = () => { throw new Error('the global fetch must not be used'); };
  let chat;
  const errors = [];
  let optimisticFiles;
  function Probe() {
    chat = useDevicChat({ assistantId: 'asst', pollingInterval: 250, onError: (error) => errors.push(error) });
    return null;
  }
  let renderer;
  await withFormData(async () => {
    await act(async () => {
      renderer = create(React.createElement(DevicProvider, { apiKey: 'key', baseUrl: 'http://api.test', fetch: nativeFetch, streaming }, React.createElement(Probe)));
    });
    await act(async () => {
      const sending = chat.sendMessage('look', { files: [photo] });
      await sleep(0);
      optimisticFiles = chat.messages.at(-1)?.content.files;
      await sending;
    });
    const deadline = Date.now() + 5000;
    while (chat.isLoading && Date.now() < deadline) await act(async () => { await sleep(30); });
    await act(async () => { renderer.unmount(); });
  });
  return { chat, errors, requests, optimisticFiles };
}

test('React Native: a message with a { uri, name, type } attachment, followed by polling', async () => {
  const { chat, errors, requests, optimisticFiles } = await nativeConversation({ streaming: false });
  assert.deepEqual(errors, []);
  assert.deepEqual(optimisticFiles?.map((file) => [file.name, file.type]), [['photo.jpg', 'image']], 'shown before the upload');
  const upload = requests.find((request) => request.line === 'POST /api/v1/files/upload');
  assert.deepEqual(upload.body.parts[0].value, photo);
  const sent = requests.find((request) => request.line.startsWith('POST /api/v1/assistants/asst/messages'));
  assert.deepEqual(JSON.parse(sent.body).files, [{ name: 'photo.jpg', downloadUrl: 'https://cdn/photo.jpg', fileType: 'image' }]);
  assert.equal(chat.isLoading, false);
  assert.equal(chat.messages.at(-1)?.content.message, 'Nice photo');
  assert.ok(!requests.some((request) => request.line.includes('/stream')));
});

test('React Native: streaming on with a fetch that cannot stream quietly polls instead', async () => {
  const { chat, errors, requests } = await nativeConversation({ streaming: true });
  assert.deepEqual(errors, [], 'no error surfaces to the host');
  assert.equal(chat.error, null);
  assert.equal(requests.filter((request) => request.line.includes('/stream')).length, 1, 'tried the stream once');
  assert.ok(requests.filter((request) => request.line.endsWith('/realtime')).length >= 2, 'then polled');
  assert.equal(chat.messages.at(-1)?.content.message, 'Nice photo');
});
