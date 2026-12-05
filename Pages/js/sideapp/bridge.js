/**
 * SideApp Bridge for Master App (iMac)
 * Captures UI state changes, diffs state to generate patches, and broadcasts rendering commands
 * to connected passive Side App clients via backend WebSocket hub.
 *
 * Includes multi-tab controller ownership coordination, background-tab push suppression,
 * cross-tab session deduplication, and automatic 409/404 full-sync recovery.
 */

(function (window) {
  const STORAGE_KEY_ENABLED = 'thainotes_sideapp_enabled';
  const STORAGE_KEY_SESSION = 'thainotes_sideapp_active_session';
  const STORAGE_KEY_CONTROLLER = 'thainotes_sideapp_active_controller';
  const STORAGE_KEY_CREATE_LOCK = 'thainotes_sideapp_session_creating_lock';
  const COORD_CHANNEL_NAME = 'thainotes_sideapp_coord_channel';

  // Diff utility for computing JSON patch-like operations
  function computePatch(prev, next, prefix = '') {
    const ops = [];

    if (prev === next) return ops;

    if (
      prev === null || prev === undefined ||
      next === null || next === undefined ||
      typeof prev !== 'object' || typeof next !== 'object'
    ) {
      ops.push({ path: prefix, value: next });
      return ops;
    }

    if (Array.isArray(prev) || Array.isArray(next)) {
      if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) {
        ops.push({ path: prefix, value: next });
        return ops;
      }
      let changed = false;
      for (let i = 0; i < prev.length; i++) {
        if (computePatch(prev[i], next[i], `${prefix}[${i}]`).length > 0) {
          changed = true;
          break;
        }
      }
      if (changed) {
        ops.push({ path: prefix, value: next });
      }
      return ops;
    }

    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    const allKeys = new Set([...prevKeys, ...nextKeys]);

    for (const key of allKeys) {
      const keyPath = prefix ? `${prefix}.${key}` : key;
      if (!(key in next)) {
        ops.push({ path: keyPath, value: undefined });
      } else if (!(key in prev)) {
        ops.push({ path: keyPath, value: next[key] });
      } else {
        const nestedOps = computePatch(prev[key], next[key], keyPath);
        ops.push(...nestedOps);
      }
    }

    return ops;
  }

  class SideAppBridge {
    constructor() {
      this.controllerId = `ctrl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      this.appName = (window.location.pathname.split('/').pop() || 'app').replace(/\.html$/i, '');
      this.enabled = localStorage.getItem(STORAGE_KEY_ENABLED) === 'true';
      this.sessionId = null;
      this.pairingCode = null;
      this.wsUrl = null;
      this.sideAppUrl = null;
      this.localIp = null;
      this.port = null;
      this.lastSnapshot = null;
      this._lastFullMeta = null;
      this.clientCount = 0;
      this.connectedClients = [];
      this.seq = 0;
      this.appTitle = null;
      this.statusPollTimer = null;
      this.statusListeners = new Set();

      // Multi-tab / multi-app controller coordination
      this.activeControllerId = this._readStoredControllerId();
      this.serverView = null;
      this.needsFullSync = true;
      this._inStatusNotify = false;
      this._startingPromise = null;
      this.coordChannel = null;

      this._initCrossTabSync();
    }

    _readStoredControllerId() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY_CONTROLLER);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return parsed && parsed.controllerId ? parsed.controllerId : null;
      } catch (e) {
        return null;
      }
    }

    _postCoordMessage(msg) {
      if (this.coordChannel) {
        try {
          this.coordChannel.postMessage({
            ...msg,
            senderId: this.controllerId,
            appName: this.appName,
            ts: Date.now()
          });
        } catch (e) {}
      }
    }

    _initCrossTabSync() {
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          this.coordChannel = new BroadcastChannel(COORD_CHANNEL_NAME);
          this.coordChannel.onmessage = (event) => {
            this._handleCoordMessage(event?.data);
          };
        }
      } catch (e) {
        this.coordChannel = null;
      }

      window.addEventListener('storage', (event) => {
        if (!event || !event.key) return;
        if (event.key === STORAGE_KEY_CONTROLLER) {
          const ctrlId = this._readStoredControllerId();
          this.activeControllerId = ctrlId;
          if (ctrlId && ctrlId !== this.controllerId) {
            this.needsFullSync = true;
          }
        } else if (event.key === STORAGE_KEY_ENABLED) {
          const nextEnabled = event.newValue === 'true';
          if (nextEnabled !== this.enabled) {
            this._applyRemoteEnabledState(nextEnabled);
          }
        } else if (event.key === STORAGE_KEY_SESSION) {
          if (!event.newValue) {
            // Session was cleared/closed by another tab
            if (!this._isStorageEnabled()) {
              this._applyRemoteEnabledState(false);
            } else {
              this.sessionId = null;
              this.pairingCode = null;
              this.clientCount = 0;
              this.connectedClients = [];
              this.needsFullSync = true;
              this.notifyListeners();
            }
          } else if (this.enabled) {
            try {
              const saved = JSON.parse(event.newValue);
              if (saved && saved.sessionId && saved.sessionId !== this.sessionId) {
                this._adoptSessionData(saved);
              }
            } catch (e) {}
          }
        }
      });
    }

    _isStorageEnabled() {
      try {
        return localStorage.getItem(STORAGE_KEY_ENABLED) === 'true';
      } catch (e) {
        return this.enabled;
      }
    }

    _handleCoordMessage(msg) {
      if (!msg || msg.senderId === this.controllerId) return;

      if (msg.type === 'CONTROLLER_CLAIMED') {
        this.activeControllerId = msg.controllerId || msg.senderId;
        this.needsFullSync = true;
      } else if (msg.type === 'CONTROLLER_RELEASED') {
        if (this.activeControllerId === (msg.controllerId || msg.senderId)) {
          this.activeControllerId = null;
        }
      } else if (msg.type === 'SESSION_UPDATED' && msg.session) {
        if (this.enabled && msg.session.sessionId && msg.session.sessionId !== this.sessionId) {
          this._adoptSessionData(msg.session);
        }
      } else if (msg.type === 'SESSION_CLOSED' || (msg.type === 'ENABLED_CHANGED' && msg.enabled === false)) {
        this._applyRemoteEnabledState(false);
      } else if (msg.type === 'ENABLED_CHANGED' && msg.enabled === true) {
        this._applyRemoteEnabledState(true);
      }
    }

    _adoptSessionData(saved) {
      this.sessionId = saved.sessionId;
      this.pairingCode = saved.pairingCode;
      this.wsUrl = saved.wsUrl;
      this.sideAppUrl = saved.sideAppUrl;
      this.localIp = saved.localIp;
      this.port = saved.port;
      this.needsFullSync = true;
      this.startStatusPolling();
      this._notifyListenersSilently();
    }

    _applyRemoteEnabledState(nextEnabled) {
      this.enabled = Boolean(nextEnabled);
      if (!this.enabled) {
        this.stopStatusPolling();
        this.sessionId = null;
        this.pairingCode = null;
        this.clientCount = 0;
        this.connectedClients = [];
        this.needsFullSync = true;
        this._notifyListenersSilently();
      } else if (!this.sessionId) {
        this.start();
      }
    }

    _notifyListenersSilently() {
      const prev = this._inStatusNotify;
      this._inStatusNotify = true;
      try {
        this.notifyListeners();
      } finally {
        this._inStatusNotify = prev;
      }
    }

    isForegroundTab() {
      return typeof document === 'undefined' ? true : !document.hidden;
    }

    /**
     * Returns whether this tab is allowed to perform passive/automatic syncs
     * (e.g., on status polling clientCount increases or session reuse).
     */
    canAutoPush() {
      if (!this.isForegroundTab()) return false;
      if (this.activeControllerId && this.activeControllerId !== this.controllerId) {
        return false;
      }
      return true;
    }

    claimControl() {
      this.activeControllerId = this.controllerId;
      try {
        localStorage.setItem(STORAGE_KEY_CONTROLLER, JSON.stringify({
          controllerId: this.controllerId,
          appName: this.appName,
          claimedAt: Date.now()
        }));
      } catch (e) {}
      this._postCoordMessage({
        type: 'CONTROLLER_CLAIMED',
        controllerId: this.controllerId
      });
    }

    releaseControl() {
      if (this.activeControllerId !== this.controllerId) return;

      try {
        const storedId = this._readStoredControllerId();
        if (storedId === this.controllerId) {
          localStorage.removeItem(STORAGE_KEY_CONTROLLER);
        }
      } catch (e) {}

      this._postCoordMessage({
        type: 'CONTROLLER_RELEASED',
        controllerId: this.controllerId
      });

      if (this.sessionId) {
        const url = `/sideapp/session/${this.sessionId}/release`;
        const bodyStr = JSON.stringify({ controllerId: this.controllerId });
        try {
          if (navigator.sendBeacon) {
            const blob = new Blob([bodyStr], { type: 'application/json' });
            navigator.sendBeacon(url, blob);
          }
        } catch (e) {}
      }

      this.activeControllerId = null;
    }

    /**
     * Sets custom application title for companion screen.
     * @param {string} title 
     */
    setAppTitle(title) {
      this.appTitle = title;
    }

    /**
     * Toggles SideApp feature on/off.
     * @param {boolean} isEnabled 
     */
    async setEnabled(isEnabled) {
      this.enabled = Boolean(isEnabled);
      localStorage.setItem(STORAGE_KEY_ENABLED, this.enabled ? 'true' : 'false');
      this._postCoordMessage({ type: 'ENABLED_CHANGED', enabled: this.enabled });

      if (this.enabled) {
        if (!this.sessionId) {
          await this.start({ claimOnStart: true });
        } else if (this.isForegroundTab()) {
          this.claimControl();
          this.needsFullSync = true;
        }
      } else {
        await this.stop();
      }
      this._notifyListenersSilently();
    }

    async _tryReuseSavedSession() {
      const savedSessionStr = localStorage.getItem(STORAGE_KEY_SESSION);
      if (!savedSessionStr) return null;

      try {
        const saved = JSON.parse(savedSessionStr);
        if (!saved || !saved.sessionId) return null;
        if (saved.expiresAt && Date.now() >= saved.expiresAt) {
          // Verify with server anyway in case sliding expiration extended it
        }

        const checkRes = await fetch(`/sideapp/session/${saved.sessionId}/status`);
        if (!checkRes.ok) return null;

        const checkData = await checkRes.json();
        if (!checkData.active) return null;

        this.sessionId = saved.sessionId;
        this.pairingCode = saved.pairingCode;
        this.wsUrl = saved.wsUrl;
        this.sideAppUrl = saved.sideAppUrl;
        this.localIp = saved.localIp;
        this.port = saved.port;
        this.clientCount = checkData.clientCount || 0;
        this.connectedClients = checkData.clients || [];
        this.activeControllerId = checkData.activeControllerId || this._readStoredControllerId();
        this.serverView = checkData.currentView || null;
        this.needsFullSync = true;

        if (checkData.expiresAt) {
          try {
            localStorage.setItem(STORAGE_KEY_SESSION, JSON.stringify({
              ...saved,
              expiresAt: checkData.expiresAt
            }));
          } catch (e) {}
        }

        return saved;
      } catch (e) {
        return null;
      }
    }

    _hasActiveCreationLock() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY_CREATE_LOCK);
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        return parsed && parsed.controllerId !== this.controllerId && (Date.now() - (parsed.ts || 0) < 2500);
      } catch (e) {
        return false;
      }
    }

    _acquireCreationLock() {
      try {
        localStorage.setItem(STORAGE_KEY_CREATE_LOCK, JSON.stringify({
          controllerId: this.controllerId,
          ts: Date.now()
        }));
      } catch (e) {}
    }

    _releaseCreationLock() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY_CREATE_LOCK);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.controllerId === this.controllerId) {
            localStorage.removeItem(STORAGE_KEY_CREATE_LOCK);
          }
        }
      } catch (e) {}
    }

    /**
     * Initializes or reuses a master session on the backend.
     * Deduplicated within the tab and coordinated across tabs via localStorage lock.
     * @param {{ claimOnStart?: boolean }} [options]
     */
    async start(options = {}) {
      if (this._startingPromise) {
        return this._startingPromise;
      }

      const claimOnStart = Boolean(options.claimOnStart);

      this._startingPromise = (async () => {
        try {
          // 1. Try reusing active session from localStorage if still valid on server
          let reused = await this._tryReuseSavedSession();
          if (!reused && this._hasActiveCreationLock()) {
            // Another tab is currently creating a session; wait briefly and reuse it
            await new Promise((resolve) => setTimeout(resolve, 450));
            reused = await this._tryReuseSavedSession();
          }

          if (reused) {
            this.startStatusPolling();
            this._notifyListenersSilently();

            // Only push immediately if foreground tab and either explicitly claiming or no other tab owns control
            const shouldPushNow = this.isForegroundTab() && (
              claimOnStart ||
              !this.activeControllerId ||
              this.activeControllerId === this.controllerId ||
              (typeof document !== 'undefined' && document.hasFocus())
            );

            if (shouldPushNow) {
              this.claimControl();
              if (typeof window.syncSideAppState === 'function') {
                window.syncSideAppState(null, true);
              } else if (this.lastSnapshot) {
                this.pushState(this.lastSnapshot.view, this.lastSnapshot.state, true, this._lastFullMeta);
              }
            }
            return reused;
          }

          // 2. Create a new session with cross-tab lock to avoid split sessions
          this._acquireCreationLock();
          let data = null;
          try {
            const res = await fetch('/sideapp/session', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ deviceName: 'iMac (Master)' })
            });

            if (!res.ok) {
              throw new Error(`HTTP ${res.status}`);
            }

            data = await res.json();
          } finally {
            this._releaseCreationLock();
          }

          this.sessionId = data.sessionId;
          this.pairingCode = data.pairingCode;
          this.wsUrl = data.wsUrl;
          this.sideAppUrl = data.sideAppUrl;
          this.localIp = data.localIp;
          this.port = data.port;
          this.clientCount = 0;
          this.connectedClients = [];
          this.serverView = null;
          this.needsFullSync = true;

          const sessionRecord = {
            sessionId: this.sessionId,
            pairingCode: this.pairingCode,
            wsUrl: this.wsUrl,
            sideAppUrl: this.sideAppUrl,
            localIp: this.localIp,
            port: this.port,
            expiresAt: data.expiresAt || (Date.now() + 2 * 60 * 60 * 1000)
          };

          // Save active session for cross-tab continuity
          try {
            localStorage.setItem(STORAGE_KEY_SESSION, JSON.stringify(sessionRecord));
          } catch (e) {}

          this._postCoordMessage({
            type: 'SESSION_UPDATED',
            session: sessionRecord
          });

          // Start polling client status every 3s
          this.startStatusPolling();
          this._notifyListenersSilently();

          // Push current initial snapshot if foreground tab
          if (this.isForegroundTab()) {
            this.claimControl();
            if (typeof window.syncSideAppState === 'function') {
              window.syncSideAppState(null, true);
            } else if (this.lastSnapshot) {
              this.pushState(this.lastSnapshot.view, this.lastSnapshot.state, true, this._lastFullMeta);
            }
          }

          return data;
        } catch (err) {
          console.warn('[SideApp Bridge] Failed to initialize session (silent fallback):', err.message);
          return null;
        }
      })().finally(() => {
        this._startingPromise = null;
      });

      return this._startingPromise;
    }

    /**
     * Pushes current UI state to Side App. If view changed, controller drifted, or first push,
     * sends render.full. Otherwise computes diff and sends render.patch with automatic fallback.
     * @param {string} view 
     * @param {object} state 
     * @param {boolean} [forceFull=false] 
     * @param {object} [meta=null]
     */
    pushState(view, state, forceFull = false, meta = null) {
      if (!view && this.lastSnapshot?.view) {
        view = this.lastSnapshot.view;
      }
      if (!view) {
        console.warn('[SideApp Bridge] Attempted to push state without a valid view, skipping push');
        return;
      }

      const cleanState = JSON.parse(JSON.stringify(state || {}));
      const effectiveMeta = Object.assign({
        title: this.appTitle || 'ThaiNotes 听写助手',
        appName: this.appName,
        pushedAt: Date.now()
      }, meta || {});

      // Background hidden tabs never hijack or pollute the companion screen
      if (!this.isForegroundTab()) {
        this.lastSnapshot = { view, state: cleanState };
        this._lastFullMeta = effectiveMeta;
        this.needsFullSync = true;
        return;
      }

      // Passive status-polling callbacks must not override another tab's active screen
      if (this._inStatusNotify && !this.canAutoPush()) {
        this.lastSnapshot = { view, state: cleanState };
        this._lastFullMeta = effectiveMeta;
        this.needsFullSync = true;
        return;
      }

      if (!this.enabled) {
        this.lastSnapshot = { view, state: cleanState };
        this._lastFullMeta = effectiveMeta;
        this.needsFullSync = true;
        return;
      }

      // If enabled but session wasn't initialized (e.g. transient startup failure), recover automatically
      if (!this.sessionId) {
        this.lastSnapshot = { view, state: cleanState };
        this._lastFullMeta = effectiveMeta;
        this.needsFullSync = true;
        this.start({ claimOnStart: true });
        return;
      }

      const controllerDrifted = this.activeControllerId !== this.controllerId;
      const viewDrifted = Boolean(this.serverView && this.serverView !== view);
      const mustSendFull = Boolean(
        forceFull ||
        this.needsFullSync ||
        controllerDrifted ||
        viewDrifted ||
        !this.lastSnapshot ||
        this.lastSnapshot.view !== view
      );

      // Foreground direct push claims active control of the companion screen
      this.claimControl();
      this._lastFullMeta = effectiveMeta;

      const fullPayload = {
        view: view,
        state: cleanState,
        meta: effectiveMeta
      };

      if (mustSendFull) {
        const msg = {
          type: 'render.full',
          payload: fullPayload
        };
        this.lastSnapshot = { view, state: cleanState };
        this.serverView = view;
        this.needsFullSync = false;
        this.broadcast(msg, {
          expectedView: view,
          fallbackFullPayload: fullPayload
        });
      } else {
        const ops = computePatch(this.lastSnapshot.state, cleanState);
        if (ops.length > 0) {
          const msg = {
            type: 'render.patch',
            payload: { view, ops }
          };
          this.lastSnapshot = { view, state: cleanState };
          this.broadcast(msg, {
            expectedView: view,
            fallbackFullPayload: fullPayload
          });
        }
      }
    }

    /**
     * Navigates Side App to a specific view.
     * @param {string} view 
     * @param {object} state 
     */
    navigate(view, state = {}) {
      if (!this.enabled || !this.sessionId || !this.isForegroundTab()) return;
      const cleanState = JSON.parse(JSON.stringify(state || {}));
      this.claimControl();
      this.lastSnapshot = { view, state: cleanState };
      this.serverView = view;
      this.needsFullSync = false;
      this.broadcast({
        type: 'render.navigate',
        payload: { view, state: cleanState }
      }, {
        expectedView: view,
        fallbackFullPayload: {
          view,
          state: cleanState,
          meta: this._lastFullMeta || { title: this.appTitle || 'ThaiNotes 伴侣屏', appName: this.appName, pushedAt: Date.now() }
        }
      });
    }

    /**
     * Triggers a visual effect on the Side App (e.g. audio playing pulse).
     * @param {string} name 
     * @param {string} [target=''] 
     * @param {number} [duration=800] 
     */
    playEffect(name, target = '', duration = 800) {
      if (!this.enabled || !this.sessionId || !this.isForegroundTab()) return;

      // If another app currently owns the companion screen, only reclaim on focused user action
      if (this.activeControllerId && this.activeControllerId !== this.controllerId) {
        if (typeof document !== 'undefined' && document.hasFocus()) {
          if (typeof window.syncSideAppState === 'function') {
            window.syncSideAppState(null, true);
          } else if (this.lastSnapshot) {
            this.pushState(this.lastSnapshot.view, this.lastSnapshot.state, true, this._lastFullMeta);
          }
        } else {
          return;
        }
      }

      this.broadcast({
        type: 'render.effect',
        payload: { name, target, duration }
      });
    }

    /**
     * Broadcasts an instruction message via the backend HTTP endpoint.
     * Handles 409 (controller/view drift) by upgrading to render.full and 404 by recovering the session.
     * @param {object} message 
     * @param {object} [options]
     */
    async broadcast(message, options = {}) {
      if (!this.sessionId) return;

      this.seq++;
      const envelope = {
        seq: this.seq,
        protocolVersion: '1.0',
        timestamp: Date.now(),
        type: message.type,
        payload: message.payload || {}
      };

      try {
        const res = await fetch('/sideapp/broadcast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: this.sessionId,
            controllerId: this.controllerId,
            appName: this.appName,
            expectedView: options.expectedView || message.payload?.view || this.lastSnapshot?.view || null,
            message: envelope
          })
        });

        if (res.status === 409) {
          // Backend rejected patch/effect due to controller or view drift; resend full snapshot
          const errData = await res.json().catch(() => ({}));
          this.activeControllerId = errData.activeControllerId || this.activeControllerId;
          this.serverView = errData.currentView || null;
          this.needsFullSync = true;

          if (!options._isRetry && options.fallbackFullPayload && this.isForegroundTab()) {
            this.claimControl();
            this.needsFullSync = false;
            this.serverView = options.fallbackFullPayload.view;
            await this.broadcast({
              type: 'render.full',
              payload: options.fallbackFullPayload
            }, {
              expectedView: options.fallbackFullPayload.view,
              _isRetry: true
            });
          }
          return;
        }

        if (res.status === 404) {
          // Session expired or backend restarted; recover session and resend full state
          this.needsFullSync = true;
          if (!options._isRetry && this.enabled && this._isStorageEnabled() && this.isForegroundTab()) {
            this.sessionId = null;
            const started = await this.start({ claimOnStart: true });
            if (started && this.sessionId && options.fallbackFullPayload) {
              await this.broadcast({
                type: 'render.full',
                payload: options.fallbackFullPayload
              }, {
                expectedView: options.fallbackFullPayload.view,
                _isRetry: true
              });
            }
          }
          return;
        }

        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data) {
            if (data.activeControllerId) {
              this.activeControllerId = data.activeControllerId;
            }
            if (data.currentView) {
              this.serverView = data.currentView;
            }
          }
        }
      } catch (err) {
        this.needsFullSync = true;
        console.warn('[SideApp Bridge] Broadcast network error:', err.message);
      }
    }

    /**
     * Terminates the current session on the backend.
     */
    async stop() {
      this.stopStatusPolling();
      this.releaseControl();

      if (this.sessionId) {
        try {
          await fetch(`/sideapp/session/${this.sessionId}/close`, { method: 'POST' });
        } catch (e) {}
      }

      try {
        localStorage.removeItem(STORAGE_KEY_SESSION);
        localStorage.removeItem(STORAGE_KEY_CONTROLLER);
      } catch (e) {}

      this._postCoordMessage({ type: 'SESSION_CLOSED' });

      this.sessionId = null;
      this.pairingCode = null;
      this.clientCount = 0;
      this.connectedClients = [];
      this.serverView = null;
      this.activeControllerId = null;
      this.needsFullSync = true;
      this._notifyListenersSilently();
    }

    startStatusPolling() {
      this.stopStatusPolling();
      const checkStatus = async () => {
        if (!this.sessionId) return;
        try {
          const res = await fetch(`/sideapp/session/${this.sessionId}/status`);
          if (res.ok) {
            const data = await res.json();
            const newCount = data.clientCount || 0;
            const newClients = data.clients || [];
            const changed = this.clientCount !== newCount ||
              this.connectedClients.length !== newClients.length ||
              JSON.stringify(this.connectedClients) !== JSON.stringify(newClients);

            const prevCount = this.clientCount;
            this.clientCount = newCount;
            this.connectedClients = newClients;

            if (data.activeControllerId) {
              if (data.activeControllerId !== this.controllerId) {
                this.needsFullSync = true;
              }
              this.activeControllerId = data.activeControllerId;
            }
            if (data.currentView) {
              if (this.lastSnapshot?.view && data.currentView !== this.lastSnapshot.view) {
                this.needsFullSync = true;
              }
              this.serverView = data.currentView;
            }

            // Keep saved session expiry aligned with backend sliding TTL
            if (data.expiresAt) {
              try {
                const raw = localStorage.getItem(STORAGE_KEY_SESSION);
                if (raw) {
                  const saved = JSON.parse(raw);
                  if (saved && saved.sessionId === this.sessionId) {
                    saved.expiresAt = data.expiresAt;
                    localStorage.setItem(STORAGE_KEY_SESSION, JSON.stringify(saved));
                  }
                }
              } catch (e) {}
            }

            if (changed) {
              this._notifyListenersSilently();
            }

            // Proactively push full state to newly connected companion devices ONLY if this tab owns control
            if (newCount > prevCount && newCount > 0 && this.canAutoPush()) {
              this.claimControl();
              if (typeof window.syncSideAppState === 'function') {
                window.syncSideAppState(null, true);
              } else if (this.lastSnapshot) {
                this.pushState(this.lastSnapshot.view, this.lastSnapshot.state, true, this._lastFullMeta);
              }
            }
          } else if (res.status === 404) {
            // Only recreate if SideApp is still enabled globally (not disabled in another tab)
            if (this.enabled && this._isStorageEnabled()) {
              this.sessionId = null;
              this.needsFullSync = true;
              await this.start();
            } else {
              this._applyRemoteEnabledState(false);
            }
          }
        } catch (e) {}
      };

      this.statusPollTimer = setInterval(checkStatus, 3000);
      checkStatus();
    }

    stopStatusPolling() {
      if (this.statusPollTimer) {
        clearInterval(this.statusPollTimer);
        this.statusPollTimer = null;
      }
    }

    /**
     * Subscribes a listener to session/client status updates.
     * @param {Function} callback 
     * @returns {Function} Unsubscribe function
     */
    onStatusChange(callback) {
      this.statusListeners.add(callback);
      const prev = this._inStatusNotify;
      this._inStatusNotify = true;
      try {
        callback(this.getStatus());
      } finally {
        this._inStatusNotify = prev;
      }
      return () => this.statusListeners.delete(callback);
    }

    notifyListeners() {
      const status = this.getStatus();
      for (const listener of this.statusListeners) {
        try {
          listener(status);
        } catch (e) {
          console.error(e);
        }
      }
    }

    getStatus() {
      return {
        enabled: this.enabled,
        sessionId: this.sessionId,
        pairingCode: this.pairingCode,
        sideAppUrl: this.sideAppUrl,
        localIp: this.localIp,
        clientCount: this.clientCount,
        connectedClients: this.connectedClients,
        controllerId: this.controllerId,
        activeControllerId: this.activeControllerId,
        isActiveController: this.activeControllerId === this.controllerId
      };
    }
  }

  // Expose global instance
  window.sideAppBridge = new SideAppBridge();

  // Clean up timer & release controller ownership on tab close without terminating shared session
  window.addEventListener('beforeunload', () => {
    if (window.sideAppBridge) {
      window.sideAppBridge.releaseControl();
      window.sideAppBridge.stopStatusPolling();
    }
  });

})(window);
