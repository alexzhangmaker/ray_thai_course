/**
 * Automated Test Suite for SideApp Backend and Protocol
 * Covers unit tests for protocol, patch, setByPath, sessionStore, and end-to-end integration tests.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import { WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  MESSAGE_TYPES,
  ERROR_CODES,
  createEnvelope,
  validateEnvelope,
  computePatch,
  setByPath
} from '../protocol.js';
import { SessionStore } from '../sessionStore.js';
import { WsHub } from '../wsHub.js';
import { createSideAppRouter, getLocalIpAddress } from '../index.js';

// ============================================================================
// 1. Protocol & Diff Unit Tests
// ============================================================================
test('Protocol: createEnvelope and validateEnvelope', () => {
  const env = createEnvelope(MESSAGE_TYPES.RENDER_FULL, { view: 'test' }, 42);
  assert.equal(env.seq, 42);
  assert.equal(env.type, 'render.full');
  assert.equal(env.protocolVersion, PROTOCOL_VERSION);
  assert.equal(env.payload.view, 'test');
  assert.ok(env.timestamp > 0);

  const valRes = validateEnvelope(env);
  assert.equal(valRes.valid, true);

  // Incompatible version
  const badVerEnv = { ...env, protocolVersion: '2.0' };
  assert.equal(validateEnvelope(badVerEnv).valid, false);

  // Missing type
  assert.equal(validateEnvelope({ seq: 1 }).valid, false);
});

test('Protocol: computePatch generates accurate diff ops', () => {
  // 1. No change -> empty ops
  const s1 = { count: 10, user: { name: 'Alex' } };
  const s2 = { count: 10, user: { name: 'Alex' } };
  assert.deepEqual(computePatch(s1, s2), []);

  // 2. Primitive change
  const s3 = { count: 11, user: { name: 'Alex' } };
  const ops1 = computePatch(s1, s3);
  assert.equal(ops1.length, 1);
  assert.equal(ops1[0].path, 'count');
  assert.equal(ops1[0].value, 11);

  // 3. Nested object change
  const s4 = { count: 10, user: { name: 'John', role: 'admin' } };
  const ops2 = computePatch(s1, s4);
  const pathMap = Object.fromEntries(ops2.map(o => [o.path, o.value]));
  assert.equal(pathMap['user.name'], 'John');
  assert.equal(pathMap['user.role'], 'admin');

  // 4. Array change
  const a1 = { items: [1, 2, 3] };
  const a2 = { items: [1, 5, 3] };
  const aOps = computePatch(a1, a2);
  assert.equal(aOps.length, 1);
  assert.equal(aOps[0].path, 'items');
  assert.deepEqual(aOps[0].value, [1, 5, 3]);
});

test('Protocol: setByPath mutates target object correctly', () => {
  const obj = { user: { name: 'Alex' }, scores: [10, 20] };

  // Update nested property
  setByPath(obj, 'user.name', 'Bob');
  assert.equal(obj.user.name, 'Bob');

  // Add new deep property
  setByPath(obj, 'settings.audio.volume', 0.8);
  assert.equal(obj.settings.audio.volume, 0.8);

  // Update array element
  setByPath(obj, 'scores[1]', 99);
  assert.equal(obj.scores[1], 99);

  // Deletion with undefined
  setByPath(obj, 'user.name', undefined);
  assert.equal('name' in obj.user, false);
});

// ============================================================================
// 2. SessionStore Unit Tests
// ============================================================================
test('SessionStore: session lifecycle and pairing code verification', () => {
  const store = new SessionStore();

  const session = store.createSession({ deviceName: 'iMac Test' });
  assert.ok(session.sessionId.startsWith('sess_'));
  assert.ok(session.pairingCode.length === 4);
  assert.ok(session.token.startsWith('tok_'));

  // Pair with correct code
  const pairRes = store.pairCode(session.pairingCode);
  assert.ok(pairRes);
  assert.equal(pairRes.sessionId, session.sessionId);
  assert.ok(pairRes.token);

  // Validate paired client token
  assert.equal(store.validateToken(session.sessionId, pairRes.token), true);
  // Validate master token
  assert.equal(store.validateToken(session.sessionId, session.token), true);
  // Validate fake token
  assert.equal(store.validateToken(session.sessionId, 'tok_fake'), false);

  // Pair with invalid code
  assert.equal(store.pairCode('XXXX'), null);

  // Client tracking
  store.addClient(session.sessionId, 'client_1', { ip: '192.168.1.50' });
  const clients = store.getClientList(session.sessionId);
  assert.equal(clients.length, 1);
  assert.equal(clients[0].ip, '192.168.1.50');

  store.removeClient(session.sessionId, 'client_1');
  assert.equal(store.getClientList(session.sessionId).length, 0);

  // Snapshot cache
  store.updateSnapshot(session.sessionId, { view: 'test', count: 1 });
  assert.deepEqual(store.getSnapshot(session.sessionId), { view: 'test', count: 1 });

  // Close session
  store.closeSession(session.sessionId);
  assert.equal(store.getSession(session.sessionId), null);
  assert.equal(store.pairCode(session.pairingCode), null);

  store.destroy();
});

// ============================================================================
// 3. End-to-End HTTP + WebSocket Integration Tests
// ============================================================================
test('SideApp Integration: HTTP APIs, WS Connect, Broadcast, Reconnect and Master Close', async () => {
  const TEST_PORT = 3992;
  const app = express();
  app.use(express.json());

  const testStore = new SessionStore();
  const testHub = new WsHub();
  // Override store in hub for testing
  testHub.sessionStore = testStore;

  const router = express.Router();
  router.post('/sideapp/session', (req, res) => {
    const session = testStore.createSession({ deviceName: req.body.deviceName || 'iMac' });
    res.json({
      sessionId: session.sessionId,
      pairingCode: session.pairingCode,
      token: session.token,
      wsUrl: `ws://127.0.0.1:${TEST_PORT}/sideapp/ws`
    });
  });

  router.get('/sideapp/pair/:code', (req, res) => {
    const pair = testStore.pairCode(req.params.code);
    if (!pair) return res.status(404).json({ error: 'Invalid' });
    res.json(pair);
  });

  router.post('/sideapp/broadcast', (req, res) => {
    const clientCount = testHub.broadcast(req.body.sessionId, req.body.message);
    res.json({ success: true, clientCount });
  });

  router.post('/sideapp/session/:sessionId/close', (req, res) => {
    testHub.closeSession(req.params.sessionId);
    testStore.closeSession(req.params.sessionId);
    res.json({ success: true });
  });

  app.use(router);

  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    const parsed = new URL(req.url, `http://127.0.0.1:${TEST_PORT}`);
    const sessionId = parsed.searchParams.get('session');
    const token = parsed.searchParams.get('token');

    if (!sessionId || !token || !testStore.validateToken(sessionId, token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    testHub.wss.handleUpgrade(req, socket, head, (ws) => {
      testHub.wss.emit('connection', ws, req, { sessionId, token });
    });
  });

  await new Promise((resolve) => server.listen(TEST_PORT, resolve));

  try {
    // 1. Create Session
    const sessRes = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'iMac Test' })
    }).then(r => r.json());

    assert.ok(sessRes.sessionId);
    assert.ok(sessRes.pairingCode);

    // 2. Pair with Code
    const pairRes = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/pair/${sessRes.pairingCode}`).then(r => r.json());
    assert.equal(pairRes.sessionId, sessRes.sessionId);
    assert.ok(pairRes.token);

    // 3. Connect WebSocket with valid token
    const wsUrl = `ws://127.0.0.1:${TEST_PORT}/sideapp/ws?session=${pairRes.sessionId}&token=${pairRes.token}`;
    const ws = new WebSocket(wsUrl);

    const receivedMessages = [];
    ws.on('message', (data) => {
      receivedMessages.push(JSON.parse(data.toString()));
    });

    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });

    // Wait for welcome message and initial render.full snapshot
    await new Promise(r => setTimeout(r, 80));
    assert.ok(receivedMessages.length >= 2);
    assert.equal(receivedMessages[0].type, 'session.welcome');
    assert.equal(receivedMessages[0].payload.sessionId, sessRes.sessionId);
    assert.equal(receivedMessages[1].type, 'render.full');
    assert.equal(receivedMessages[1].payload.view, 'viewSelection');

    // 4. Broadcast render.full
    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.full',
          payload: { view: 'viewSession', state: { word: 'สวัสดี' } }
        }
      })
    });

    await new Promise(r => setTimeout(r, 80));
    const fullMsgs = receivedMessages.filter(m => m.type === 'render.full');
    assert.ok(fullMsgs.length >= 2);
    const latestFullMsg = fullMsgs[fullMsgs.length - 1];
    assert.equal(latestFullMsg.payload.view, 'viewSession');
    assert.equal(latestFullMsg.payload.state.word, 'สวัสดี');

    // 5. Broadcast render.patch
    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.patch',
          payload: { ops: [{ path: 'phase', value: 'revealed' }] }
        }
      })
    });

    await new Promise(r => setTimeout(r, 80));
    const patchMsg = receivedMessages.find(m => m.type === 'render.patch');
    assert.ok(patchMsg);
    assert.equal(patchMsg.payload.ops[0].path, 'phase');

    // 5.5 Test Core Words session broadcast & detailRevealed incremental patch
    const initialCoreState = {
      appType: 'core_words',
      currentIndex: 1,
      totalWords: 10,
      detailRevealed: false,
      word: { id: 'cw_001', word: 'ภูมิฐาน', ipa: '/pʰuːm˧.tʰaːn˩˩˦/' }
    };

    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.full',
          payload: {
            view: 'viewCoreWordsSession',
            state: initialCoreState,
            meta: { title: 'ThaiNotes 伴侣屏 · 核心词汇复习' }
          }
        }
      })
    });

    await new Promise(r => setTimeout(r, 80));
    const coreFullMsg = receivedMessages.filter(m => m.type === 'render.full').pop();
    assert.ok(coreFullMsg);
    assert.equal(coreFullMsg.payload.view, 'viewCoreWordsSession');
    assert.equal(coreFullMsg.payload.state.detailRevealed, false);
    assert.equal(coreFullMsg.payload.state.word.word, 'ภูมิฐาน');

    // Reveal command from master UI
    const revealedCoreState = { ...initialCoreState, detailRevealed: true };
    const corePatchOps = computePatch(initialCoreState, revealedCoreState);
    assert.equal(corePatchOps.length, 1);
    assert.equal(corePatchOps[0].path, 'detailRevealed');
    assert.equal(corePatchOps[0].value, true);

    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.patch',
          payload: { ops: corePatchOps }
        }
      })
    });

    await new Promise(r => setTimeout(r, 80));
    const corePatchMsg = receivedMessages.filter(m => m.type === 'render.patch').pop();
    assert.ok(corePatchMsg);
    assert.equal(corePatchMsg.payload.ops[0].path, 'detailRevealed');
    assert.equal(corePatchMsg.payload.ops[0].value, true);

    // 5.6 Test Core Words zh2th direction: Chinese front (Thai hidden), then reveal Thai
    const zh2thHiddenState = {
      appType: 'core_words',
      reviewDirection: 'zh2th',
      currentIndex: 2,
      totalWords: 10,
      detailRevealed: false,
      word: {
        id: 'cw_002',
        word: '',
        ipa: '',
        meaning: '大约、大概',
        meanings: [{ part_of_speech: 'adv.', meaning: '大约、大概', examples: [] }]
      }
    };
    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.full',
          payload: {
            view: 'viewCoreWordsSession',
            state: zh2thHiddenState,
            meta: { title: 'ThaiNotes 伴侣屏 · 核心词汇复习' }
          }
        }
      })
    });
    await new Promise(r => setTimeout(r, 80));
    const zh2thFullMsg = receivedMessages.filter(m => m.type === 'render.full').pop();
    assert.equal(zh2thFullMsg.payload.state.reviewDirection, 'zh2th');
    assert.equal(zh2thFullMsg.payload.state.detailRevealed, false);
    assert.equal(zh2thFullMsg.payload.state.word.word, '');
    assert.equal(zh2thFullMsg.payload.state.word.meaning, '大约、大概');

    const zh2thRevealedState = {
      ...zh2thHiddenState,
      detailRevealed: true,
      word: {
        ...zh2thHiddenState.word,
        word: 'ประมาณ',
        ipa: '/pra˧.maːn˧/',
        meanings: [{
          part_of_speech: 'adv.',
          meaning: '大约、大概',
          examples: [{ sentence: 'เราเรียนภาษาไทยประมาณ ๘ ชั่วโมง', meaning: '我们大约学8小时泰语' }]
        }]
      }
    };
    const zh2thPatchOps = computePatch(zh2thHiddenState, zh2thRevealedState);
    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.patch',
          payload: { ops: zh2thPatchOps }
        }
      })
    });
    await new Promise(r => setTimeout(r, 80));
    const zh2thPatchMsg = receivedMessages.filter(m => m.type === 'render.patch').pop();
    assert.ok(zh2thPatchMsg);
    const zh2thStateCopy = JSON.parse(JSON.stringify(zh2thHiddenState));
    for (const op of zh2thPatchMsg.payload.ops) {
      setByPath(zh2thStateCopy, op.path, op.value);
    }
    assert.equal(zh2thStateCopy.detailRevealed, true);
    assert.equal(zh2thStateCopy.word.word, 'ประมาณ');
    assert.equal(zh2thStateCopy.word.ipa, '/pra˧.maːn˧/');
    assert.equal(zh2thStateCopy.word.meanings[0].examples.length, 1);

    // 5b. Test Course Review PDF loading notification and page flip sync
    const initialCourseReviewState = {
      appType: 'course_review',
      coursewareUuid: 'cw_test_123',
      coursewareTitle: '泰北画卷:地理、自然与人文的交织',
      pdfUrl: '/Pages/coursewares/Ch7-Northern_Thailand_Visual_Atlas.pdf',
      pageNum: 1,
      totalPages: 18,
      currentStep: 1,
      stepName: 'Step 1: 观看课件 Page'
    };

    // Master app loads courseware: sends render.full
    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.full',
          payload: {
            view: 'viewCourseReviewPdf',
            state: initialCourseReviewState
          }
        }
      })
    });

    await new Promise(r => setTimeout(r, 80));
    const crFullMsg = receivedMessages.filter(m => m.type === 'render.full').pop();
    assert.ok(crFullMsg);
    assert.equal(crFullMsg.payload.view, 'viewCourseReviewPdf');
    assert.equal(crFullMsg.payload.state.pdfUrl, '/Pages/coursewares/Ch7-Northern_Thailand_Visual_Atlas.pdf');
    assert.equal(crFullMsg.payload.state.pageNum, 1);
    assert.equal(crFullMsg.payload.state.totalPages, 18);

    // Master app flips/jumps page to page 5
    const updatedCourseReviewState = {
      ...initialCourseReviewState,
      pageNum: 5,
      currentStep: 2,
      stepName: 'Step 2: 复习 bullet 笔记'
    };
    const pageFlipPatchOps = computePatch(initialCourseReviewState, updatedCourseReviewState);
    assert.ok(pageFlipPatchOps.length >= 1);
    const pageNumOp = pageFlipPatchOps.find(o => o.path === 'pageNum');
    assert.ok(pageNumOp);
    assert.equal(pageNumOp.value, 5);

    // Master broadcasts page change patch
    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        message: {
          type: 'render.patch',
          payload: { ops: pageFlipPatchOps }
        }
      })
    });

    await new Promise(r => setTimeout(r, 80));
    const pageFlipMsg = receivedMessages.filter(m => m.type === 'render.patch').pop();
    assert.ok(pageFlipMsg);
    const receivedPageNumOp = pageFlipMsg.payload.ops.find(o => o.path === 'pageNum');
    assert.ok(receivedPageNumOp);
    assert.equal(receivedPageNumOp.value, 5);

    // Verify client state mutation
    let clientStateCopy = JSON.parse(JSON.stringify(initialCourseReviewState));
    for (const op of pageFlipMsg.payload.ops) {
      setByPath(clientStateCopy, op.path, op.value);
    }
    assert.equal(clientStateCopy.pageNum, 5);
    assert.equal(clientStateCopy.currentStep, 2);

    // 6. Test unauthorized connection rejection
    const badWs = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/sideapp/ws?session=${sessRes.sessionId}&token=fake_token`);
    let badWsRejected = false;
    badWs.on('error', () => { badWsRejected = true; });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(badWsRejected, true);

    // 7. Master closes session
    await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/session/${sessRes.sessionId}/close`, {
      method: 'POST'
    });

    await new Promise(r => setTimeout(r, 80));
    const errorMsg = receivedMessages.find(m => m.type === 'session.error');
    assert.ok(errorMsg);
    assert.equal(errorMsg.payload.code, 'MASTER_CLOSED');

    ws.close();
  } finally {
    testHub.destroy();
    testStore.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

// ============================================================================
// 4. Session Management: Sliding TTL, Expiry WS Eviction, Controller/View Drift
// ============================================================================
test('SessionStore: sliding TTL touchSession and expire listener notification', async () => {
  const store = new SessionStore();
  const expiredIds = [];
  store.onSessionExpired((id) => expiredIds.push(id));

  const created = store.createSession({ deviceName: 'TTL Test', ttlMs: 120 });
  const initialExpiry = created.expiresAt;

  await new Promise(r => setTimeout(r, 50));
  assert.equal(store.touchSession(created.sessionId), true);
  const refreshed = store.getSession(created.sessionId);
  assert.ok(refreshed);
  assert.ok(refreshed.expiresAt > initialExpiry, 'touchSession should extend expiresAt');

  // Wait past refreshed TTL
  await new Promise(r => setTimeout(r, 150));
  store.cleanExpiredSessions();

  assert.equal(store.getSession(created.sessionId), null);
  assert.ok(expiredIds.includes(created.sessionId), 'expire listener should be invoked');
  store.destroy();
});

test('SideApp Router & WsHub: multi-app controller/view drift returns 409 and protects snapshot; expired session closes WS & returns 404', async () => {
  const TEST_PORT = 3993;
  const app = express();
  app.use(express.json());

  const testStore = new SessionStore();
  const testHub = new WsHub(testStore);
  const router = createSideAppRouter(TEST_PORT, { store: testStore, hub: testHub });
  app.use(router);

  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => {
    testHub.handleUpgrade(req, socket, head);
  });

  await new Promise((resolve) => server.listen(TEST_PORT, resolve));

  try {
    // 1. Create session & connect companion WebSocket
    const sessRes = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: 'iMac MultiApp' })
    }).then(r => r.json());

    const pairRes = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/pair/${sessRes.pairingCode}`).then(r => r.json());
    const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/sideapp/ws?session=${pairRes.sessionId}&token=${pairRes.token}`);

    const received = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    await new Promise(r => setTimeout(r, 60));

    // 2. App A (appDictation) pushes render.full and becomes active controller
    const resDictFull = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        controllerId: 'ctrl_dictation',
        appName: 'appDictation',
        expectedView: 'viewSession',
        message: {
          type: 'render.full',
          payload: {
            view: 'viewSession',
            state: { appType: 'dictation', phase: 'writing', progressText: '1 / 10' }
          }
        }
      })
    });
    assert.equal(resDictFull.status, 200);
    const dictFullBody = await resDictFull.json();
    assert.equal(dictFullBody.activeControllerId, 'ctrl_dictation');
    assert.equal(dictFullBody.currentView, 'viewSession');

    // 3. App B (appCoreWords) takes over via render.full
    const resCoreFull = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        controllerId: 'ctrl_corewords',
        appName: 'appCoreWords',
        expectedView: 'viewCoreWordsSession',
        message: {
          type: 'render.full',
          payload: {
            view: 'viewCoreWordsSession',
            state: { appType: 'core_words', detailRevealed: false, word: { word: 'สวัสดี' } }
          }
        }
      })
    });
    assert.equal(resCoreFull.status, 200);

    const statusData = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/session/${sessRes.sessionId}/status`).then(r => r.json());
    assert.equal(statusData.activeControllerId, 'ctrl_corewords');
    assert.equal(statusData.currentView, 'viewCoreWordsSession');

    const msgCountBeforeStalePatch = received.length;

    // 4. App A sends a stale render.patch -> MUST be rejected with 409 CONTROLLER_MISMATCH
    const resStalePatch = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        controllerId: 'ctrl_dictation',
        appName: 'appDictation',
        expectedView: 'viewSession',
        message: {
          type: 'render.patch',
          payload: {
            view: 'viewSession',
            ops: [{ path: 'phase', value: 'revealed' }, { path: 'thaiWord', value: 'ขอบคุณ' }]
          }
        }
      })
    });
    assert.equal(resStalePatch.status, 409);
    const staleBody = await resStalePatch.json();
    assert.equal(staleBody.code, ERROR_CODES.CONTROLLER_MISMATCH);
    assert.equal(staleBody.needFullSync, true);

    // Verify backend snapshot was NOT polluted by dictation fields and WS received nothing
    const snapAfterStale = testStore.getSnapshot(sessRes.sessionId);
    assert.equal(snapAfterStale.view, 'viewCoreWordsSession');
    assert.equal(snapAfterStale.state.appType, 'core_words');
    assert.equal(snapAfterStale.state.thaiWord, undefined);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(received.length, msgCountBeforeStalePatch);

    // 5. App A sends render.effect while App B owns control -> rejected with 409
    const resStaleEffect = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        controllerId: 'ctrl_dictation',
        message: {
          type: 'render.effect',
          payload: { name: 'audio-playing' }
        }
      })
    });
    assert.equal(resStaleEffect.status, 409);

    // 6. Same controller (App B) sends render.patch with mismatched expectedView -> rejected with 409 VIEW_MISMATCH
    const resViewMismatch = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        controllerId: 'ctrl_corewords',
        expectedView: 'viewCoreWordsSelection',
        message: {
          type: 'render.patch',
          payload: { view: 'viewCoreWordsSelection', ops: [{ path: 'dueCount', value: 5 }] }
        }
      })
    });
    assert.equal(resViewMismatch.status, 409);
    const viewMismatchBody = await resViewMismatch.json();
    assert.equal(viewMismatchBody.code, ERROR_CODES.VIEW_MISMATCH);

    // 7. App A upgrades to render.full -> succeeds and cleanly switches companion screen back to dictation
    const resDictRecover = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        controllerId: 'ctrl_dictation',
        appName: 'appDictation',
        expectedView: 'viewSession',
        message: {
          type: 'render.full',
          payload: {
            view: 'viewSession',
            state: { appType: 'dictation', phase: 'revealed', thaiWord: 'ขอบคุณ' }
          }
        }
      })
    });
    assert.equal(resDictRecover.status, 200);
    await new Promise(r => setTimeout(r, 60));
    const latestMsg = received[received.length - 1];
    assert.equal(latestMsg.type, 'render.full');
    assert.equal(latestMsg.payload.view, 'viewSession');
    assert.equal(latestMsg.payload.state.thaiWord, 'ขอบคุณ');

    // 8. Controller release endpoint
    const relRes = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/session/${sessRes.sessionId}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ controllerId: 'ctrl_dictation' })
    }).then(r => r.json());
    assert.equal(relRes.released, true);
    const statusAfterRelease = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/session/${sessRes.sessionId}/status`).then(r => r.json());
    assert.equal(statusAfterRelease.activeControllerId, null);

    // 9. Force session expiry -> WS receives SESSION_EXPIRED & closes; subsequent broadcast returns 404
    const liveSession = testStore.getSession(sessRes.sessionId);
    liveSession.expiresAt = Date.now() - 1000;
    const wsClosedPromise = new Promise(resolve => ws.once('close', resolve));
    testStore.cleanExpiredSessions();
    await wsClosedPromise;

    const expiredErr = received.find(m => m.type === 'session.error' && m.payload?.code === ERROR_CODES.SESSION_EXPIRED);
    assert.ok(expiredErr, 'WebSocket should receive SESSION_EXPIRED before closing');

    const resAfterExpiry = await fetch(`http://127.0.0.1:${TEST_PORT}/sideapp/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: sessRes.sessionId,
        controllerId: 'ctrl_dictation',
        message: { type: 'render.full', payload: { view: 'viewSession', state: {} } }
      })
    });
    assert.equal(resAfterExpiry.status, 404);
    const expiredBroadcastBody = await resAfterExpiry.json();
    assert.equal(expiredBroadcastBody.code, ERROR_CODES.SESSION_EXPIRED);
  } finally {
    testHub.destroy();
    testStore.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});
