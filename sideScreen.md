# SideScreen 伴侣屏（第二屏幕）云原生设计规格文档

> **文档版本**：v2.0（面向 Google AI Studio Build & `.ai.studio` 多应用托管平台）  
> **文档定位**：本规格文档用于直接指导 **Google AI Studio**（及全栈开发工程师）为开发于 AI Studio 且托管在 `*.ai.studio` 平台上的**多个独立 WebApp** 设计、实现并接入统一的**伴侣屏（SideScreen / Second Screen）**能力。  
> **参考蓝本**：本规格完整沉淀并云原生重构自 `Pages/appCoreWords.html`、`Pages/appDictation.html`、`Pages/appCourseReview.html`、`Pages/appTranslate.html`、`Pages/appRecallCoreWords.html`、`Pages/appRecallSentenceTranslate.html`、`Pages/js/sideapp/*`、`Pages/sideapp/*` 及 `BEServices/sideapp/*` 的实战架构与多应用防串屏经验。

---

## 目录 (Table of Contents)

1. [背景、目标与平台差异分析](#1-背景目标与平台差异分析)
2. [核心设计原则](#2-核心设计原则)
3. [系统架构与部署拓扑选型](#3-系统架构与部署拓扑选型)
4. [跨 `.ai.studio` 子域的多 App 会话复用与控制权协调](#4-跨-aistudio-子域的多-app-会话复用与控制权协调)
5. [通信协议与接口规格 (SideScreen Protocol v2.0)](#5-通信协议与接口规格-sidescreen-protocol-v20)
6. [可扩展副屏视图协议与渲染引擎规格](#6-可扩展副屏视图协议与渲染引擎规格)
7. [主屏 SDK 与 UX 交互规格 (React + TypeScript)](#7-主屏-sdk-与-ux-交互规格-react--typescript)
8. [副屏 Viewer 壳层与移动端沉浸体验规格](#8-副屏-viewer-壳层与移动端沉浸体验规格)
9. [安全、防作弊与 Cloud Run 运维规范](#9-安全防作弊与-cloud-run-运维规范)
10. [工程目录结构与分阶段实施指南](#10-工程目录结构与分阶段实施指南)
11. [自动化测试与验收清单](#11-自动化测试与验收清单)
12. [可直接投喂给 Google AI Studio 的提示词模板](#12-可直接投喂给-google-ai-studio-的提示词模板)

---

## 1. 背景、目标与平台差异分析

### 1.1 业务目标
在教学演示、语言复习、听写自测、课件讲解、题库刷题等场景中，用户通常在电脑主屏操作业务 App（如控制台/导师视角/完整题解），同时将手机、iPad 或外接显示器作为**第二屏幕（SideScreen）**呈现精简、大字、分步揭晓的沉浸视图。

本规格要解决的核心命题是：
- **一次扫码，多 App 共享**：手机/平板扫码连接伴侣屏后，用户在电脑浏览器上于多个 `.ai.studio` 应用之间切换时，副屏自动平滑切换主题与内容，**无需反复扫码**。
- **主副解耦，渐进揭晓**：主屏可始终查看完整信息与评分控制台，副屏按主屏指令分步遮蔽与揭晓答案，且**绝不在未揭晓前泄露答案数据**。
- **多标签不串屏**：同一浏览器打开多个 `.ai.studio` 应用或多个标签页时，后台标签页严禁污染副屏，切回前台操作时毫秒级无缝接管。
- **公网跨网即连**：彻底摆脱局域网同一 Wi-Fi 限制，在任意网络（Wi-Fi / 4G / 5G）下通过公网 HTTPS/WSS 稳定同步。

### 1.2 从本地单机实现迁移到 `.ai.studio` 平台的关键差异

Google AI Studio Build 生成的应用通常采用 **React + TypeScript + Vite + Tailwind CSS + Node.js/Express（托管于 Google Cloud Run）** 或 **Firebase / Cloud Firestore**，并发布在 `https://<app-name>.ai.studio` 子域名下。与本地单机版实现相比，必须针对以下 6 项平台特性做架构升级：

| 架构维度 | 本地参考实现（单机 LAN 版） | `.ai.studio` 多 App 云端平台（本规格目标） |
| :--- | :--- | :--- |
| **域名与同源隔离** | 所有 HTML 同源托管于 `http://<LAN_IP>:3002`，共享 `localStorage` 与 `BroadcastChannel` | 每个 App 位于独立子域（如 `corewords.ai.studio`、`dictation.ai.studio`），**跨 Origin 严格隔离，无法直接共享 `localStorage` / `BroadcastChannel`** |
| **网络与协议** | 后端通过 `os.networkInterfaces()` 嗅探局域网 IP，使用明文 `http://` + `ws://` | **公网 HTTPS + WSS**（Cloud Run 自动 TLS 终止）。**严禁使用局域网 IP 嗅探**，必须基于公网 Origin 构建配对 URL |
| **后端无状态与扩缩容** | 单机常驻 Node 进程，内存 `Map` 保存 Session 与 WS 连接 | Cloud Run 按需扩缩容（存在冷启动、多实例、连接超时上限）。需明确**单实例 Hub 配置**或采用 **Firestore 无服务器实时通道** |
| **多 App 扩展方式** | 6 个 App 的副屏模板硬编码在单一 `renderer.js` 中 | 采用 **通用声明式模板库 + 自由积木块 (`template:blocks`) + 按需插件注册**，新增 `.ai.studio` App 无需频繁改动中心副屏 |
| **前端技术栈** | 原生 HTML + 全局 IIFE 脚本 (`window.sideAppBridge`) | 面向 AI Studio 默认栈：**React 18/19 + TypeScript + Hooks (`useSideScreen`) + 独立组件** |
| **公网安全边界** | 内网信任模型，`/broadcast` 未强制分离写权限 Token | 必须区分 **`masterToken`（写权限）** 与 **`viewerToken`（只读订阅）**，配置 `*.ai.studio` CORS 白名单与配对码防爆破限流 |

---

## 2. 核心设计原则

1. **单向无状态哑终端（Unidirectional Passive Viewer）**  
   副屏只接收主屏推送的视图快照与增量补丁，不直接读写业务数据库，不承载任何业务计算或状态修改权限。
2. **零泄露渐进揭晓（Zero-Leak Progressive Reveal）**  
   借鉴 `appCoreWords.html` 的实战设计：当题目/卡片处于「未揭晓」态（`detailRevealed === false`）时，**必须在主屏构造 State 阶段就将答案字段裁剪置空**（例如「中译泰」模式下未揭晓前 `word: ''`, `ipa: ''`, `examples: []`；例句按教学需要仅推原文不推译文），绝不能下发全量答案仅靠副屏 CSS 隐藏。主屏的「发送到伴侣屏揭晓」按钮独立于主屏自身展示，且支持**已揭晓状态下再次点击强制重发全量补同步**。
3. **多主控防串屏与状态自愈（Multi-Controller Guard & Self-Healing）**  
   所有推流均绑定 `controllerId`（Tab 级唯一）、`appId`（应用级唯一）与 `expectedView`。后台隐藏 Tab 禁止推流；增量补丁若与服务端当前控制器或视图不一致，后端必须拒绝并返回 **`409 Conflict` (`CONTROLLER_MISMATCH` / `VIEW_MISMATCH`)** 且不修改内存快照，由前台主屏自动升级为 `render.full` 完成干净接管。
4. **JSON Patch 增量推流（Incremental Diffing）**  
   视图切换、控制权漂移、首次推送或强制重发时发送 `render.full`；同一视图局部字段更新时由 SDK 自动 Deep Diff，仅下发 `render.patch`（`ops: [{ path, value }]`），无变化则零网络请求。
5. **移动端优先与全屏沉浸（Mobile-First & Fullscreen Ready）**  
   副屏默认采用深色玻璃拟态主题、`100dvh` 视口与安全区适配、横屏紧凑模式，支持原生 Fullscreen API 与 iOS Safari 伪全屏降级、快捷键 `F` 及双击顶栏切换。
6. **优雅退场与断线自愈（Graceful Release & Auto-Reconnect）**  
   关闭主控 Tab 时仅释放 `controllerId` 控制权而不销毁共享会话；副屏内置心跳保活、指数退避重连（`1s -> 15s`）与重连后 `request.sync` 补偿同步。

---

## 3. 系统架构与部署拓扑选型

### 3.1 两种部署模式

#### 模式 A（强烈推荐 · 多 `.ai.studio` App 共享生态）：联邦中继中心架构（Unified SideScreen Hub）

部署一个轻量级专属中心服务（例如 `https://sidescreen-hub.ai.studio`），同时承担**会话中继 Hub** 与 **通用伴侣屏 Viewer** 职责；各个业务 App（`corewords.ai.studio`、`dictation.ai.studio`、`translate.ai.studio`、`course-review.ai.studio` 等）无需自建后端中继，仅集成轻量客户端 **Master SDK**。

```mermaid
flowchart LR
    subgraph Masters["多个独立 .ai.studio 主屏业务 App（不同 Origin）"]
        A["App 1: corewords.ai.studio<br/>(Master SDK + Pairing UI)"]
        B["App 2: dictation.ai.studio<br/>(Master SDK + Pairing UI)"]
        C["App N: reading.ai.studio<br/>(Master SDK + Pairing UI)"]
    end

    subgraph Hub["统一伴侣屏中心: sidescreen-hub.ai.studio"]
        API["REST / Auth & Broadcast Gateway<br/>(CORS 白名单: *.ai.studio)"]
        Store["Session Store & Controller Lock<br/>(Memory / Firestore / Redis)"]
        Bridge["Cross-Origin Bridge Frame<br/>(/bridge-frame.html)"]
        Realtime["Realtime Push Engine<br/>(WSS Hub 或 Firestore onSnapshot)"]
        Viewer["通用副屏 Viewer<br/>(/view?code=XXXX)"]
    end

    subgraph Devices["伴侣屏终端（任意公网 Wi-Fi / 5G）"]
        Phone["iPhone / Android 手机"]
        Pad["iPad / 扩展副屏"]
    end

    A -- "HTTPS POST /broadcast (masterToken)" --> API
    B -- "HTTPS POST /broadcast (masterToken)" --> API
    C -- "HTTPS POST /broadcast (masterToken)" --> API
    A -. "postMessage 会话同步" .-> Bridge
    B -. "postMessage 会话同步" .-> Bridge
    API --> Store
    API --> Realtime
    Realtime -- "WSS / onSnapshot 单向推流" --> Viewer
    Viewer --> Phone
    Viewer --> Pad
```

**优势**：
- 手机只需扫码一次，电脑上在 N 个 `.ai.studio` App 间任意切换，副屏自动切换卡片与主题徽章；
- 各业务 App 零后端改造成本，纯前端引入 SDK 即可获得完整伴侣屏能力；
- 统一维护安全限流、配对体验、移动端适配与通用模板库。

#### 模式 B（轻量备选 · 单个独立 App）：自包含内置模式（Self-Contained Mode）

若当前只有一个独立 `.ai.studio` App 且不计划与其他 App 共享副屏，可直接在同一个 AI Studio 全栈项目中同时实现：
- 后端：Express 挂载 `/api/sidescreen/*` + WebSocket Upgrade `/api/sidescreen/ws`（或直连本项目 Firestore）；
- 前端：主应用路由 `/` + 伴侣屏只读路由 `/side`（同一 Origin，无需跨子域桥接，直接使用同源 `localStorage` + `BroadcastChannel`）。

> **规范要求**：模式 A 与模式 B 必须遵循**完全一致的通信协议（Protocol v2.0）与副屏视图 Schema**，以便单 App 未来随时平滑迁移至联邦 Hub。

---

### 3.2 实时传输层双引擎选型

Google AI Studio 支持 Node.js (Cloud Run) 与 Firebase/Firestore 两种主流后端能力，本规格定义两种等效传输引擎，AI Studio 可按项目基础设施二选一：

| 对比维度 | 引擎 1：Node.js + WebSocket Hub（Cloud Run） | 引擎 2：Firebase Firestore Realtime Sync |
| :--- | :--- | :--- |
| **延迟表现** | 极低（10~40ms，内存直推） | 低（50~150ms，Google 边缘实时推送） |
| **Cloud Run 扩缩容适配** | 内存模式需设 `--max-instances=1`（单实例可承载数千连接），多实例需配 Redis Pub/Sub | **天然无服务器、无限水平扩展、缩容至 0 不丢状态** |
| **长连接超时问题** | Cloud Run 默认请求超时 5 分钟，须配置 `--timeout=3600` + 心跳重连 | **无连接超时限制**，SDK 原生自动断线重连与离线缓存 |
| **成本与配置** | 零外部数据库，纯 Cloud Run 即可运行 | 需在 AI Studio 中启用 Firebase / Firestore，免费额度极充裕 |
| **跨 App 账号免扫码** | 需额外对接 OAuth 或用 Iframe 桥 | **天然配合 Firebase Auth**，按 `uid` 绑定个人常驻伴侣频道 |
| **推荐场景** | 未启用 Firebase 的轻量 Cloud Run Node.js 项目 | **强烈推荐给已在 AI Studio 启用 Firebase 的多 App 家族** |

#### 引擎 2（Firestore）集合结构规范
若选用 Firestore 引擎，数据模型必须严格遵循以下结构以复用同一协议语义：

```text
sidescreen_sessions/{sessionId}
  ├── pairingCode: string          // 4~6 位免混淆大写码
  ├── ownerUid: string | null      // 可选：Firebase Auth UID（用于同账号跨 App 自动绑定）
  ├── masterTokenHash: string      // masterToken 的 SHA-256 哈希
  ├── activeControllerId: string | null
  ├── activeAppId: string | null
  ├── status: 'active' | 'closed'
  ├── seq: number                  // 单调递增版本号
  ├── currentView: string
  ├── snapshot: {                  // 最新全量快照（等价 render.full payload）
  │     view: string,
  │     state: Record<string, any>,
  │     meta: { appId, appTitle, badgeText, badgeTheme, pushedAt }
  │   }
  ├── lastEffect: {                // 最新视觉动效（附带唯一 effectId 防止重复播放）
  │     effectId: string,
  │     name: string,
  │     target?: string,
  │     duration?: number,
  │     triggeredAt: number
  │   } | null
  ├── createdAt: Timestamp
  ├── updatedAt: Timestamp
  └── expiresAt: Timestamp         // 滑动 TTL（每次写入 +2h，开启 Firestore TTL 自动清理）

sidescreen_codes/{pairingCode}
  ├── sessionId: string
  ├── expiresAt: Timestamp
  └── allowMasterAttach: boolean   // 是否允许其他 .ai.studio App 凭配对码接管

sidescreen_sessions/{sessionId}/viewers/{clientId}
  ├── deviceLabel: string          // 如 "iPhone · Safari"
  ├── connectedAt: Timestamp
  └── lastHeartbeatAt: Timestamp   // 副屏每 20s 更新，超过 60s 未更新视为离线
```

> **Firestore 并发防串屏规则**：主屏提交增量更新时，在 Firestore Transaction（或后端 Cloud Run API 代理）中校验 `doc.activeControllerId === controllerId && doc.currentView === expectedView`，不满足则拒绝更新并要求主屏写入完整 `snapshot`（等价 HTTP `409 CONTROLLER_MISMATCH / VIEW_MISMATCH`）。

---

### 3.3 端到端核心时序图（多 App 联邦模式）

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户（电脑主屏）
    participant AppA as App A (corewords.ai.studio)
    participant AppB as App B (dictation.ai.studio)
    participant Hub as SideScreen Hub (sidescreen-hub.ai.studio)
    participant Side as 伴侣屏 (手机/iPad)

    Note over AppA, Side: 阶段 1：首次开启与扫码配对
    User->>AppA: 点击顶部「伴侣屏」胶囊并开启开关
    AppA->>Hub: POST /api/sidescreen/sessions { appId, deviceName }
    Hub-->>AppA: 返回 sessionId, pairingCode(A3F9), masterToken, sideScreenUrl
    AppA->>User: 弹出配对弹窗（二维码 + A3F9 + 复制链接）
    User->>Side: 手机扫码打开 https://sidescreen-hub.ai.studio/view?code=A3F9
    Side->>Hub: GET /api/sidescreen/pair/A3F9
    Hub-->>Side: 返回 sessionId + 只读 viewerToken
    Side->>Hub: WSS /api/sidescreen/ws?session=...&token=viewerToken
    Hub-->>Side: session.welcome + render.full (当前最新快照)

    Note over AppA, Side: 阶段 2：渐进揭晓与增量推流
    User->>AppA: 切到新词汇（主屏可见全量，副屏默认遮蔽答案）
    AppA->>Hub: POST /broadcast (render.full, detailRevealed=false, 答案字段置空)
    Hub-->>Side: 推送 render.full（仅显示题目与遮蔽提示）
    User->>AppA: 按快捷键 S / 点击「展示解释与例句（伴侣屏）」
    AppA->>Hub: POST /broadcast (render.patch, ops:[detailRevealed=true, ...答案])
    Hub-->>Side: 推送 render.patch + render.effect (detail-revealed)

    Note over AppA, AppB: 阶段 3：切换到另一个 .ai.studio App（免重新扫码）
    User->>AppB: 切换到 dictation.ai.studio 标签页（自动复用/接入会话 A3F9）
    AppB->>Hub: POST /broadcast (render.full, controllerId=ctrl_B, view=template:dictation)
    Hub-->>AppB: 200 OK (activeControllerId 更新为 ctrl_B)
    Hub-->>Side: 推送 render.full（副屏切换为 Dictation 徽章与听写视图）

    Note over AppA, Hub: 阶段 4：防串屏保护（App A 过期补丁被拦截）
    AppA->>Hub: 延迟/过期 render.patch (controllerId=ctrl_A)
    Hub-->>AppA: 409 Conflict { code: CONTROLLER_MISMATCH, needFullSync: true }
    Note right of Hub: Hub 快照与副屏 DOM 零污染

    Note over AppA, Side: 阶段 5：用户切回 App A 并操作
    User->>AppA: 切回 App A 并点击「下一张」
    AppA->>Hub: 自动升级为 render.full (controllerId=ctrl_A)
    Hub-->>Side: 推送 render.full（副屏干净切回 CoreWords 视图）
```

---

## 4. 跨 `.ai.studio` 子域的多 App 会话复用与控制权协调

本地版 ThaiNotes 依赖同源 `localStorage` 与 `BroadcastChannel` 实现多页面无缝共享伴侣屏；但在 `.ai.studio` 平台上，**`app1.ai.studio` 与 `app2.ai.studio` 属于不同 Origin**，浏览器原生隔离两者的存储和广播通道。因此必须按以下**三级渐进复用策略 + 严格主控状态机**设计。

### 4.1 跨子域会话复用三级策略（SDK 应按优先级自动降级支持）

| 优先级 | 策略名称 | 适用场景 | 工作机制 |
| :--- | :--- | :--- | :--- |
| **Tier 1（账号态首选）** | **UID 个人常驻伴侣频道** | 多个 `.ai.studio` App 共用同一 Google Sign-In / Firebase Auth | `POST /api/sidescreen/sessions/resolve` 携带用户 ID Token；Hub 直接返回该用户当前活跃的 `sessionId`、`pairingCode` 与新签发的 `masterToken`。用户打开任意新 App **零操作自动连上已有手机伴侣屏**。 |
| **Tier 2（无登录推荐）** | **Hub 隐藏 Iframe 会话桥 (`bridge-frame.html`)** | 多个 `.ai.studio` App 无需用户登录，但共用同一个 `sidescreen-hub.ai.studio` | Hub 提供极简静态页 `/bridge-frame.html`；各 App 的 Master SDK 挂载 0x0 隐藏 `<iframe>` 指向该页。Iframe 内读写 Hub 单一 Origin 的 `localStorage` 与 `BroadcastChannel`，并通过**严格校验 `event.origin` 白名单**的 `window.postMessage` 向各 App 同步：`SESSION_UPDATED`、`SESSION_CLOSED`、`ENABLED_CHANGED`、`CONTROLLER_CLAIMED`、`CONTROLLER_RELEASED` 及 `CREATION_LOCK`（2.5 秒防并发重复建房锁）。 |
| **Tier 3（通用兜底）** | **共享配对码接管（Attach by Code）** | Safari ITP 阻止第三方 iframe 存储分区，或跨浏览器/跨电脑协作 | 主屏配对弹窗内置「**加入已有伴侣屏**」输入框，或支持 URL 参数 `?sideCode=A3F9`；调用 `POST /api/sidescreen/sessions/attach` 凭 4 位配对码即可获取该会话的 `masterToken` 并无缝接管正在展示的手机副屏。 |

> **Safari / 隐私浏览器降级要求**：Tier 2 Iframe 桥初始化超时（如 600ms 未收到 `BRIDGE_READY` 或检测到存储被分区）时，SDK 必须静默回退到本域 `localStorage` + Tier 3「凭码加入」，绝不阻塞主应用加载。

### 4.2 多主控防串屏状态机（Master Controller Isolation）

为了彻底杜绝多 Tab / 多 App 并发推流导致的“副屏闪烁、字段拼错、旧 App 覆盖新 App”，Master SDK 与 Hub 必须严格执行以下 **7 条铁律**：

1. **Tab 级控制器标识**：每个加载 SDK 的标签页在内存中生成唯一 `controllerId = "ctrl_" + Date.now() + "_" + random(6)`（**不可持久化到 `localStorage`**，刷新即新控制器），并附带 `appId`。
2. **后台 Tab 推流禁令**：调用 `pushState` / `navigate` / `playEffect` 时，若 `document.hidden === true`，**仅更新本地 `lastSnapshot` 并将 `needsFullSync = true`，严禁发起任何网络请求**。
3. **被动回调门禁 (`canAutoPush()`)**：状态轮询（每 3 秒）检测到 `clientCount` 增加（新手机连入）或状态监听回调触发时，只有满足以下全部条件才允许自动补推全量快照：
   ```ts
   canAutoPush(): boolean {
     if (document.hidden) return false;
     if (this.activeControllerId && this.activeControllerId !== this.controllerId) {
       return false;
     }
     return true;
   }
   ```
4. **前台主动推送自动升级全量**：当前台 Tab 发生业务操作调用 `pushState(view, state, forceFull)` 时，若满足以下任一条件，**必须发送 `render.full`** 并声明夺取控制权（`claimControl()`）：
   - `forceFull === true`
   - `this.needsFullSync === true`
   - `this.activeControllerId !== this.controllerId`（控制权漂移）
   - `this.serverView && this.serverView !== view`（服务端视图漂移）
   - `!this.lastSnapshot || this.lastSnapshot.view !== view`（本地视图切换）
5. **后端强一致性拦截（HTTP 409）**：
   - 收到 `render.patch`：若 `session.activeControllerId` 存在且与请求 `controllerId` 不一致 ➔ 返回 `409 { code: 'CONTROLLER_MISMATCH', needFullSync: true, activeControllerId, activeApp, currentView }`；若 `expectedView` 与 `session.lastSnapshot.view` 不一致 ➔ 返回 `409 { code: 'VIEW_MISMATCH', needFullSync: true, ... }`。**拦截时严禁修改服务端 `lastSnapshot` 且严禁向副屏广播**。
   - 收到 `render.effect`：若 `controllerId` 不匹配 ➔ 同样返回 `409 CONTROLLER_MISMATCH`。
   - 收到 `render.full` / `render.navigate`：允许合法接管，原子更新 `session.activeControllerId`、`session.activeApp`、`session.lastSnapshot` 并广播给全部副屏。
6. **409 / 404 自动自愈重试（单次防循环）**：
   - Master SDK 收到 `409`：同步更新本地 `activeControllerId` 与 `serverView`、标记 `needsFullSync = true`；若当前仍是前台 Tab 且携带 `fallbackFullPayload` 且未重试过（`!_isRetry`），立即自动改发一次 `render.full` 完成无感恢复。
   - Master SDK 收到 `404`（会话过期或 Cloud Run 重启）：若全局开关仍开启且在前台，自动重建 Session（或重新解析账号 Session）并补发一次 `render.full`。
7. **关闭 Tab 仅释放控制权不毁房**：监听 `pagehide` 与 `beforeunload`，使用 `navigator.sendBeacon('/api/sidescreen/sessions/:id/release', blob)` 释放自身 `controllerId` 并在跨 Tab 通道广播 `CONTROLLER_RELEASED`，**严禁调用 `/close`**。只有用户显式关闭「伴侣屏联动开关」时才调用 `/close` 通知所有副屏退出。

---

## 5. 通信协议与接口规格 (SideScreen Protocol v2.0)

### 5.1 核心 TypeScript 类型定义

所有 Hub 后端、Master SDK 与 SideScreen Viewer 共用同一套强类型契约：

```ts
export const PROTOCOL_VERSION = '2.0';

export type MessageType =
  | 'session.welcome'
  | 'render.full'
  | 'render.patch'
  | 'render.navigate'
  | 'render.effect'
  | 'request.sync'
  | 'ping'
  | 'pong'
  | 'session.error';

export type ErrorCode =
  | 'MASTER_CLOSED'
  | 'AUTH_FAILED'
  | 'SESSION_EXPIRED'
  | 'INVALID_PROTOCOL'
  | 'INVALID_PAYLOAD'
  | 'CONTROLLER_MISMATCH'
  | 'VIEW_MISMATCH'
  | 'RATE_LIMITED';

export interface Envelope<T = Record<string, unknown>> {
  seq: number;
  type: MessageType;
  protocolVersion: string; // '2.0'，校验主版本号兼容
  timestamp: number;       // Unix epoch ms
  payload: T;
}

export interface PatchOp {
  path: string;            // 点号/数组下标路径，如 "detailRevealed", "word.ipa"
  value: unknown;          // undefined 表示删除该键
}

export interface RenderMeta {
  appId: string;           // 如 'core-words', 'dictation', 'course-review'
  appTitle: string;        // 副屏顶栏副标题，如 '核心词汇复习'
  badgeText?: string;      // 顶栏徽章文案，如 'CoreWords'
  badgeTheme?: 'indigo' | 'violet' | 'rose' | 'amber' | 'sky' | 'emerald';
  pushedAt: number;
}

export interface RenderFullPayload {
  view: string;            // 标准模板名 (template:*) 或自定义视图名
  state: Record<string, unknown>;
  meta?: RenderMeta;
}

export interface RenderPatchPayload {
  view: string;            // 目标视图名（副屏据此做 View Drift 防护）
  ops: PatchOp[];
}

export interface RenderEffectPayload {
  name: 'audio-playing' | 'detail-revealed' | 'highlight' | 'toast' | string;
  target?: string;
  duration?: number;       // 毫秒，默认 800~1200
  message?: string;
}
```

### 5.2 消息类型语义表

| 消息类型 (`type`) | 方向 | 触发时机 | Payload 结构与处理约定 |
| :--- | :--- | :--- | :--- |
| `session.welcome` | Hub ➔ 副屏 | WS 握手成功瞬间 | `{ protocolVersion, deviceId, sessionId, deviceName }` |
| `render.full` | 主屏 ➔ Hub ➔ 副屏 | 首次连接、视图切换、控制权接管、强制重发 | `RenderFullPayload`；副屏整卡替换或局部无闪烁刷新，并更新顶栏标题与主题徽章 |
| `render.patch` | 主屏 ➔ Hub ➔ 副屏 | 同视图局部字段变动 | `RenderPatchPayload`；副屏先校验 `payload.view === currentView`，不一致则丢弃并发送 `request.sync` |
| `render.navigate` | 主屏 ➔ Hub ➔ 副屏 | 纯路由切换 | `{ view, state? }` |
| `render.effect` | 主屏 ➔ Hub ➔ 副屏 | 播放朗读音频、揭晓高亮等瞬态反馈 | `RenderEffectPayload`；不修改持久快照 |
| `request.sync` | 副屏 ➔ Hub | 握手后、断线重连后、检测到 patch view 漂移时 | `{}`；Hub 立即回推最新权威 `render.full` 快照 |
| `ping` / `pong` | 双向 | 每 20s（客户端）/ 25s（服务端）保活探测 | `{}`；同时触发服务端会话滑动续期 (`touchSession`) |
| `session.error` | Hub ➔ 副屏 | 主屏关闭、会话过期、鉴权失败 | `{ code: ErrorCode, message: string }` |

### 5.3 HTTP REST 与 WebSocket 接口契约

> 所有 HTTP 端点在联邦模式下均须配置 CORS（动态校验 `Origin` 匹配 `https://*.ai.studio` 及 `http://localhost:*`）。

#### 1) `POST /api/sidescreen/sessions` — 创建伴侣屏会话（主屏）
- **Request Body**：`{ appId: string, deviceName?: string, allowMasterAttach?: boolean, ttlMs?: number }`
- **Response `200`**：
  ```json
  {
    "sessionId": "sess_1740000000000_a1b2c3d4",
    "pairingCode": "A3F9",
    "masterToken": "mtok_9f8e7d6c...",
    "sideScreenUrl": "https://sidescreen-hub.ai.studio/view?code=A3F9",
    "wsUrl": "wss://sidescreen-hub.ai.studio/api/sidescreen/ws",
    "expiresAt": 1740007200000
  }
  ```
- **配对码规则**：从 32 位免混淆字符集 `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`（剔除 `0/O/1/I`）密码学随机生成；4~6 位可配置（默认 4 位，高并发公网可配置为 6 位）。
- **URL 生成规则**：严格使用请求的公网 Origin（`https://${req.get('host')}` 或环境变量 `PUBLIC_HUB_ORIGIN`），**严禁读取本机内网网卡 IP**。

#### 2) `POST /api/sidescreen/sessions/attach` — 多 App 凭配对码接入已有会话（主屏）
- **Request Body**：`{ pairingCode: string, appId: string, deviceName?: string }`
- **Response `200`**：返回已有会话的 `sessionId`, `pairingCode`, 新签发或校验通过的 `masterToken`, `sideScreenUrl`, `wsUrl`, `expiresAt`, `clientCount`, `currentView`。
- **安全说明**：仅当会话开启 `allowMasterAttach: true`（或携带同一登录用户的有效 ID Token）时允许接管，并对失败尝试施加 IP 限流。

#### 3) `GET /api/sidescreen/pair/:code` — 副屏扫码/输码换取只读凭证（副屏）
- **Response `200`**：`{ sessionId, viewerToken, deviceName }`
- **Response `404`**：`{ error: "配对码无效或已过期，请在主操作台重新获取" }`
- **Response `429`**：触发限流时返回 `{ code: "RATE_LIMITED", error: "尝试过于频繁，请稍后再试" }`

#### 4) `POST /api/sidescreen/broadcast` — 主屏推流广播（需 `Authorization: Bearer <masterToken>`）
- **Request Body**：
  ```json
  {
    "sessionId": "sess_...",
    "controllerId": "ctrl_...",
    "appId": "core-words",
    "expectedView": "template:flashcard",
    "message": {
      "seq": 12,
      "protocolVersion": "2.0",
      "timestamp": 1740000000000,
      "type": "render.patch",
      "payload": {
        "view": "template:flashcard",
        "ops": [{ "path": "detailRevealed", "value": true }]
      }
    }
  }
  ```
- **Response `200`**：`{ success: true, clientCount, activeControllerId, activeApp, currentView }`
- **Response `409`**：`{ success: false, code: "CONTROLLER_MISMATCH" | "VIEW_MISMATCH", needFullSync: true, activeControllerId, activeApp, currentView, clientCount: 0 }`
- **Response `404`**：`{ success: false, code: "SESSION_EXPIRED", error: "Session not found or expired" }`

#### 5) `GET /api/sidescreen/sessions/:sessionId/status` — 查询在线设备与滑动续期（需 `masterToken`）
- **行为**：触发 `touchSession` 将 `expiresAt` 向后顺延 `ttlMs`（默认 2 小时）。
- **Response `200`**：
  ```json
  {
    "active": true,
    "sessionId": "sess_...",
    "pairingCode": "A3F9",
    "expiresAt": 1740007200000,
    "activeControllerId": "ctrl_...",
    "activeApp": "core-words",
    "currentView": "template:flashcard",
    "clientCount": 1,
    "clients": [
      { "clientId": "client_...", "deviceLabel": "iPhone · Safari", "connectedAt": 1740000000000 }
    ]
  }
  ```

#### 6) `POST /api/sidescreen/sessions/:sessionId/release` — Tab 关闭释放控制权
- **Request Body**：`{ controllerId: string, masterToken?: string }`（支持 `navigator.sendBeacon` 在 body 中携带鉴权凭证）
- **行为**：仅当 `session.activeControllerId === controllerId` 时清空 `activeControllerId` 与 `activeApp`，不关闭会话。

#### 7) `POST /api/sidescreen/sessions/:sessionId/close` — 主动关闭会话（需 `masterToken`）
- **行为**：向所有已连接副屏广播 `session.error (code: MASTER_CLOSED)` 后关闭 WS 连接并清理会话。

#### 8) `WSS /api/sidescreen/ws?session=<sessionId>&token=<viewerToken>` — 副屏只读长连接
- 校验 `viewerToken` 失败直接返回 `HTTP/1.1 401 Unauthorized` 并销毁 Socket；
- 握手成功后**立即依次下发** `session.welcome` 与当前最新快照 `render.full`；
- 副屏发来的非 `ping` / `pong` / `request.sync` 帧必须一律静默丢弃；
- 服务端每 60 秒扫描过期会话，到期时主动推送 `session.error (code: SESSION_EXPIRED)` 并关闭所有关联 Socket。

### 5.4 JSON Patch Diff 规范（`computePatch` & `setByPath`）
- **无差异**：返回空数组 `[]`，SDK 不发网络请求；
- **基础类型 / `null` / `Date` 变更**：生成 `{ path, value: next }`；
- **数组变更**：任意长度或元素变化时，对整个数组路径生成单条 `{ path: arrayPath, value: nextArray }`（避免复杂索引移位错乱，保证渲染幂等）；
- **嵌套对象**：递归比对所有键，新增/修改生成叶子路径补丁，移除键生成 `{ path, value: undefined }`；
- **路径解析**：`setByPath` 统一支持点号与下标语法（如 `word.meanings[0].examples`），`value === undefined` 时删除属性。

---

## 6. 可扩展副屏视图协议与渲染引擎规格

为避免每开发一个新的 `.ai.studio` App 都要修改中心副屏代码，副屏渲染器采用 **「标准通用模板库 + 声明式积木模板 + 可选专属视图插件」** 三层架构。

### 6.1 顶栏主题自动切换协议
副屏收到 `render.full` 时，读取 `payload.meta` 自动更新顶部状态栏，使用户清晰感知当前是哪个 `.ai.studio` App 在驱动伴侣屏：
- `meta.appTitle` ➔ 副屏顶栏副标题（如 `核心词汇复习`、`智能听写`、`课件知识复习`）
- `meta.badgeText` & `meta.badgeTheme` ➔ 顶栏彩色徽章（如 `CoreWords`=Indigo、`Dictation`=Violet、`RecallWords`=Rose、`CourseReview`=Amber、`Translate`=Sky、`Quiz`=Emerald）

### 6.2 标准内置模板库（覆盖全部核心教学/展示场景）

#### 模板 1：`template:idle`（待机 / 集合选择页）
对应 `appCoreWords` 的选择页（`viewCoreWordsSelection`）与 `appDictation` 的待机页：
```ts
interface IdleTemplateState {
  title: string;                // 如 "第 3 课 核心词集"
  subtitle?: string;            // 如 "泰语初级精读"
  statusText: string;           // 如 "就绪 · 等待主机开始核心词复习自测"
  directionBadge?: string;      // 如 "泰文 ➔ 中文" 或 "中文 ➔ 泰文"
  metrics: Array<{
    label: string;              // 如 "词汇总数" / "已复习" / "待复习"
    value: string | number;
    tone?: 'default' | 'emerald' | 'amber' | 'rose' | 'indigo';
  }>;
}
```

#### 模板 2：`template:flashcard`（双向渐进揭晓学习卡 — 提炼自 `appCoreWords.html`）
这是教学/自测类 App 最核心的模板，完整支持**正反双方向切换**与**零泄露分步揭晓**：
```ts
interface FlashcardTemplateState {
  collectionTitle: string;      // 顶栏集合徽章，如 "第 5 课核心词"
  direction: 'front2back' | 'back2front'; // 对应 th2zh / zh2th
  directionLabel?: string;      // 如 "中文 ➔ 泰文 · 请回答对应的泰语单词"
  currentIndex: number;         // 1-based
  totalCount: number;
  progressPercent: number;      // 0~100
  detailRevealed: boolean;      // false=遮蔽态, true=揭晓态
  stepLabels?: {
    shrouded: string;           // 如 "步骤 1/2: 认读泰语单词 (释义遮蔽中)"
    revealed: string;           // 如 "步骤 2/2: 已翻开释义与例句精读"
  };
  shroudHint?: {
    title: string;              // 如 "词汇释义与例句遮蔽中"
    description: string;        // 如 "请先在脑海中回忆词义，导师在主屏点击揭晓后同步展示"
  };
  // 正面常驻提示区（无论是否揭晓都显示）
  prompt: {
    primaryText: string;        // 大字主体（如泰语单词或中文释义）
    primaryFont?: 'default' | 'serif' | 'thai' | 'mono';
    phonetic?: string;          // 音标/拼音（可选）
    tags?: string[];            // 词性标签等
    showSoundWave?: boolean;    // 是否渲染 5 柱声波槽（响应 audio-playing 动效）
  };
  // 揭晓区（注意：detailRevealed === false 时，主屏必须将本对象置为 null 或空对象以防抓包泄题！）
  answer: null | {
    headline?: string;          // 揭晓主答案（如 back2front 模式下的目标外语词）
    headlineFont?: 'default' | 'serif' | 'thai' | 'mono';
    phonetic?: string;
    sections: Array<{
      tag?: string;             // 如词性 "n." / "v."
      title: string;            // 释义主文
      examples?: Array<{
        text: string;           // 例句原文（可仅传原文不传 translation，支持口译练习）
        translation?: string;   // 可选译文；省略则副屏不渲染译文行
        font?: 'default' | 'thai';
      }>;
    }>;
  };
}
```

#### 模板 3：`template:dictation`（听写 / 语音交互卡 — 提炼自 `appDictation.html`）
- 包含顶部进度条、中央脉冲声波环（响应 `render.effect: 'audio-playing'`）、阶段状态（`listening` / `writing` / `revealed`）、以及核对时的目标词、音标与例句。

#### 模板 4：`template:document`（PDF / 课件同步阅读器 — 提炼自 `appCourseReview.html`）
- 状态字段：`{ documentUrl, title, pageNum, totalPages, stepLabel?, zoom? }`
- **渲染防闪烁规范**：当 `render.full` 或 `render.patch` 仅改变 `pageNum` 而 `documentUrl` 未变时，**严禁销毁重建容器 DOM**，仅复用现有 PDF 实例重绘目标页 Canvas；
- 支持 `resize` / `orientationchange` 150ms 防抖自适应重绘，以及文档视口独立全屏放大按钮。

#### 模板 5：`template:summary`（完成结算看板）
- 状态字段：`{ title, headline, metrics: [{ label, value, tone }], items?: [{ primary, secondary, badge }] }`。

#### 模板 6：`template:blocks`（声明式自由积木模板 — 面向任意新 `.ai.studio` App）
任意新开发的 `.ai.studio` 应用无需修改 Hub 副屏代码，直接推送 `view: 'template:blocks'` 与 `blocks` 数组即可自由编排副屏页面：

```ts
type SideBlock =
  | { type: 'headerBar'; badge: string; progressText?: string; progressPercent?: number }
  | { type: 'heroText'; text: string; subtext?: string; font?: 'default' | 'thai' | 'mono'; align?: 'center' | 'left'; soundWave?: boolean }
  | { type: 'shroudBox'; title: string; description: string; waitingText?: string }
  | { type: 'statGrid'; columns?: 2 | 3 | 4; items: Array<{ label: string; value: string | number; tone?: string }> }
  | { type: 'cardList'; title?: string; items: Array<{ tag?: string; primary: string; secondary?: string }> }
  | { type: 'media'; kind: 'image'; src: string; caption?: string }
  | { type: 'alert'; tone: 'info' | 'success' | 'warning'; text: string };

interface BlocksTemplateState {
  footerText?: string;
  blocks: SideBlock[];
}
```

### 6.3 副屏防闪烁渲染规则
- 收到 `render.full` 时，若 `view` 与 `JSON.stringify(state)` 与当前已挂载状态完全一致且容器非空，直接跳过重绘避免闪烁；
- 收到 `render.patch` 时，React 渲染器基于不可变状态拷贝触发精准 Virtual DOM Diff（或原生实现按 `id` 局部更新 DOM），避免整页闪屏与滚动条复位；
- 收到 `render.effect`：
  - `audio-playing`：高亮声波条（`opacity-100 scale-110`）与脉冲环（`pulse-ring-active`），`duration`（默认 1200ms）后自动复原；
  - `detail-revealed`：给揭晓区卡片添加高光边框闪烁（`ring-2 ring-amber-400/60`），`duration`（默认 800ms）后复原。

---

## 7. 主屏 SDK 与 UX 交互规格 (React + TypeScript)

每个接入伴侣屏的 `.ai.studio` 业务 App 应集成以下**标准 SDK + 3 个标准 UI 组件**。

### 7.1 `useSideScreen` React Hook 规格

```ts
export interface UseSideScreenOptions {
  hubOrigin: string;              // 如 'https://sidescreen-hub.ai.studio'（自包含模式为 window.location.origin）
  appId: string;                  // 应用唯一标识，如 'core-words'
  appTitle: string;               // 副屏显示标题，如 '核心词汇复习'
  badgeText?: string;             // 如 'CoreWords'
  badgeTheme?: RenderMeta['badgeTheme'];
  getAuthToken?: () => Promise<string | null>; // 可选：Firebase Auth ID Token（开启 Tier 1 免扫码）
  getSnapshot: () => { view: string; state: Record<string, unknown> } | null; // 新设备接入或接管时拉取当前权威状态
}

export interface UseSideScreenReturn {
  status: {
    enabled: boolean;
    sessionId: string | null;
    pairingCode: string | null;
    sideScreenUrl: string | null;
    clientCount: number;
    connectedClients: Array<{ clientId: string; deviceLabel: string; connectedAt: number }>;
    isActiveController: boolean;
    connectionState: 'disabled' | 'connecting' | 'waiting' | 'connected' | 'error';
  };
  setEnabled: (enabled: boolean) => Promise<void>;
  attachByCode: (code: string) => Promise<{ ok: boolean; error?: string }>;
  pushState: (view: string, state: Record<string, unknown>, forceFull?: boolean) => void;
  playEffect: (name: RenderEffectPayload['name'], target?: string, duration?: number) => void;
  isModalOpen: boolean;
  openPairingModal: () => void;
  closePairingModal: () => void;
}
```

### 7.2 必选主屏 UI 组件规格

#### 1) 顶部导航栏「伴侣屏胶囊按钮」(`<SideScreenPill />`)
放置于主屏右上角操作区，点击打开配对管理弹窗，须呈现 3 种明确状态：
- **未开启**：灰色圆点 + `伴侣屏`
- **已开启（0 台在线，等待扫码）**：琥珀色脉冲圆点（`bg-amber-400 animate-pulse`）+ `伴侣屏 [A3F9]` + 琥珀微透边框
- **已连接（≥1 台在线）**：翠绿脉冲圆点（`bg-emerald-400 animate-pulse`）+ `伴侣屏 (1台)` + 翠绿微透边框

#### 2) 配对管理弹窗 (`<SideScreenPairingModal />`)
- **总开关卡片**：开关伴侣屏联动能力（开启即复用/创建会话并推送当前快照；关闭即调用 `/close` 并通知所有副屏）。
- **主区域（启用后展示）**：
  - **左侧二维码卡片**：使用 `qrcode` / `qrcode.react` 客户端本地生成（纠错级别 M，白底深色前景），支持手机原生相机直接扫码进入 `https://<hub>/view?code=XXXX`。
  - **右侧配对码与链接卡片**：
    - 大号等宽字体显示 4 位配对码（点击一键复制 + Toast 提示）；
    - 完整公网访问 URL + 一键复制按钮；
    - **「连接已有伴侣屏」快捷区**（多 `.ai.studio` App 场景必备）：输入框 + 「接管连接」按钮，允许用户输入已在其他 App 上连好手机的 4 位配对码，直接接管现有手机屏幕而无需重新扫码。
  - **已连接设备列表**：实时展示在线伴侣设备数量、`deviceLabel` 与「已保持同步」状态标签。
- **底部说明**：明确提示「支持跨网络实时同步（Wi-Fi / 4G / 5G），无需同一局域网」。

#### 3) 渐进揭晓控制条 (`<SideScreenRevealBar />`) — 强烈推荐用于复习/测验类 App
参照 `Pages/appCoreWords.html` 的成功交互实践，在题目/闪卡主区域及侧边评分面板提供独立于主屏展示状态的远程揭晓控制：
- **同步状态胶囊**：实时告知操作者副屏当前处于遮蔽态还是揭晓态（例如：`伴侣屏：仅显示泰语单词` / `伴侣屏：已展示解释与例句`）。
- **远程揭晓按钮**：
  - 未揭晓态（Indigo 主色）：`展示解释与例句（发送到伴侣屏 · S）`
  - 已揭晓态（Emerald 绿色）：`伴侣屏已展示解释（点击重发 · S）`
  - **关键交互细节**：
    1. 点击揭晓：若首次揭晓发送 `render.patch` 增量同步；若**已揭晓状态下再次点击，传入 `forceFull = true` 强制重发全量快照**（解决手机息屏唤醒后手动补刷需求），并附带 `playEffect('detail-revealed')` 与按钮 `scale-95` 微缩放触觉反馈。
    2. 切换下一题/卡片时，自动重置 `isSideScreenRevealed = false` 并下发新一题的遮蔽态全量快照。
    3. 绑定全局快捷键 `S` / `R`（当焦点在 `INPUT` / `TEXTAREA` / `contentEditable` 内时自动忽略）。

### 7.3 业务 App 零泄露状态构造示例（对标 `appCoreWords.html`）

```ts
function buildFlashcardState(word: CoreWord, direction: 'th2zh' | 'zh2th', detailRevealed: boolean) {
  const isZh2Th = direction === 'zh2th';
  // 核心防作弊原则：未揭晓时，敏感答案字段必须在主屏端直接置空，严禁下发到网络
  const answer = !detailRevealed
    ? null
    : {
        headline: isZh2Th ? word.word : undefined,
        headlineFont: 'thai' as const,
        phonetic: isZh2Th ? word.ipa : undefined,
        sections: word.meanings.map((m) => ({
          tag: m.partOfSpeech,
          title: m.meaning,
          // 教学口译优化：例句仅推送目标语原文，不推送中文译文
          examples: m.examples.map((ex) => ({
            text: ex.sentence,
            font: 'thai' as const
          }))
        }))
      };

  return {
    collectionTitle: word.wordsetTitle,
    direction: isZh2Th ? 'back2front' : 'front2back',
    directionLabel: isZh2Th ? '中文 ➔ 泰文 · 请回答对应的泰语单词' : undefined,
    currentIndex: currentIndex + 1,
    totalCount: queue.length,
    progressPercent: Math.round(((currentIndex + 1) / queue.length) * 100),
    detailRevealed,
    prompt: isZh2Th
      ? { primaryText: word.primaryMeaning, tags: [word.pos] }
      : { primaryText: word.word, primaryFont: 'thai', phonetic: word.ipa, showSoundWave: true },
    answer
  };
}
```

---

## 8. 副屏 Viewer 壳层与移动端沉浸体验规格

副屏页面（`https://<hub>/view` 或 `/side`）作为独立单页运行在手机/平板/外接屏上，须严格遵守以下体验规格：

### 8.1 视口与布局约束
- **动态视口锁定**：`html, body` 设为 `height: 100dvh; overflow: hidden;`（兼容 Safari 底部地址栏动态伸缩），适配刘海与底部指示条 `padding: env(safe-area-inset-*)`。
- **三段式 Flex 骨架**：
  - `header`（固定紧凑高度）：App 图标 + 标题 + 动态主题徽章 + 在线状态胶囊（绿点「已连接到主机」/ 琥珀点「连接中断」）+ 全屏切换按钮 + 重新配对按钮。
  - `main`（`flex-1 min-h-0 overflow-hidden`）：居中渲染当前模板视图；仅在卡片内部的释义/例句列表区允许纵向滚动（`flex-1 min-h-0 overflow-y-auto`），保证标题、题目和状态栏始终锁定在视口内。
  - `footer`（极简底栏）：协议版本提示 + 快捷切换全屏按钮。
- **横屏 / 小高度屏幕适配**：`@media (max-height: 520px)` 自动压缩 `header`/`footer` 内边距并隐藏副标题，最大化主卡片可读面积。
- **视觉体系**：深色径向渐变背景（`radial-gradient(circle at 50% 0%, #17112c 0%, #0c0a17 60%, #07060d 100%)`）+ 毛玻璃面板（`backdrop-filter: blur(20px)`），高对比度无眩光，支持自定义字体（如泰语 `Noto Serif Thai` / `Sarabun` 与中文 `Noto Sans SC`）。

### 8.2 三端全屏切换机制
1. **触发入口**：顶栏全屏图标按钮、键盘快捷键 `F`（`Esc` 退出伪全屏）、双击 `header` 空白区域。
2. **原生优先 + iOS 伪全屏降级**：
   - 优先调用 `document.documentElement.requestFullscreen()`（含 `webkitRequestFullscreen`）；
   - 当浏览器不支持（如 iPhone Safari）或抛异常时，自动给 `body` 添加 `.sidescreen-pseudo-fullscreen`（`position: fixed; inset: 0; width: 100vw; height: 100dvh; z-index: 40;`），调用 `window.scrollTo(0, 1)`，并弹出底部 Toast 提示「已开启沉浸模式（iOS 可添加至主屏幕实现原生全屏）」。
3. **防息屏优化（可选增强）**：在支持的浏览器中自动申请 `navigator.wakeLock?.request('screen')`，并在页面回到可见态时重新申请，防止课堂展示中手机自动黑屏。

### 8.3 连接入口、重连自愈与错误状态
- **4 种连接入口优先级**：
  1. URL 参数 `?session=...&token=...`（直连）
  2. URL 参数 `?code=A3F9`（扫码进入，自动调用 `/api/sidescreen/pair/A3F9` 换取 `viewerToken` 并缓存 `pairingCode` 至 `sessionStorage`）
  3. `sessionStorage.getItem('sidescreen_last_code')`（页面刷新自动无感重连）
  4. 弹出居中「输入 4 位配对码」玻璃拟态弹窗
- **心跳与指数退避重连**：
  - 每 20 秒发送 `{ type: 'ping' }`；
  - 断线后按 `1s -> 2s -> 4s -> 8s -> max 15s` 退避重连，顶部悬浮琥珀色脉冲横幅提示倒计时与重试次数；
  - 重连时优先复用 `pairingCode` 重新向 `/pair/:code` 校验（兼容主屏已更换会话的场景），连上后立即发送 `request.sync` 拉取最新全量快照。
- **终态错误区分**：
  - `MASTER_CLOSED`：停止自动重连，清除 `sessionStorage` 缓存，顶部红色横幅提示「主操作台已退出当前会话」。
  - `SESSION_EXPIRED`：停止自动重连，清除缓存，弹出配对码输入框并显示红色提示「伴侣屏会话已过期，请在主机重新获取配对码」。

---

## 9. 安全、防作弊与 Cloud Run 运维规范

### 9.1 安全清单
1. **双 Token 权限隔离**：
   - `masterToken`（前缀 `mtok_`）：仅主屏持有，用于 `/broadcast`、`/status`、`/release`、`/close`；禁止出现在二维码 URL 或副屏任何请求中。
   - `viewerToken`（前缀 `vtok_`）：副屏通过 `/pair/:code` 换取，**仅可用于只读订阅**，严禁拥有任何广播或关闭会话权限（若用 `viewerToken` 调用写接口必须返回 `403 Forbidden`）。
2. **CORS 严格白名单**：
   - 仅允许匹配 `^https:\/\/[a-z0-9-]+\.ai\.studio$`、环境变量 `ALLOWED_ORIGINS` 及本地开发 `^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$` 的 Origin；绝不对带认证头的接口返回 `Access-Control-Allow-Origin: *`。
3. **配对码防暴力枚举限流**：
   - 对 `GET /api/sidescreen/pair/:code` 与 `POST /api/sidescreen/sessions/attach` 实施滑动窗口限流（建议单 IP 每分钟最多 10 次失败校验，超限返回 `429 RATE_LIMITED`）。
4. **公网防抓包泄题**：
   - 所有渐进揭晓类模板在 `detailRevealed === false` 时，答案字段不得出现在 HTTP/WS 报文中。
5. **XSS 防护**：
   - 副屏全部采用 React 声明式 JSX 渲染文本；若存在自定义 HTML 渲染，必须经过严格 HTML 转义或 `DOMPurify` 清洗；`media.src` 与 `documentUrl` 仅允许 `https://` 或同源相对路径，拦截 `javascript:` 协议。
6. **防旧缓存策略**：
   - 托管副屏静态资源与 `index.html` 时返回 `Cache-Control: no-cache, no-store, must-revalidate`，确保主屏升级协议或新增模板后手机端即时生效。

### 9.2 Google Cloud Run 部署与运维参数
若使用 **引擎 1（Node.js + WebSocket Hub）** 部署在 Google Cloud Run：
- **请求超时**：设置 `--timeout=3600`（最长 60 分钟，配合副屏 20s 心跳与无感重连可连续稳定运行一整天）。
- **实例策略**：
  - 教学/个人/中小团队并发（< 1000 并发连接）：配置 `--max-instances=1`（可选 `--min-instances=1` 消除冷启动），内存 `SessionStore` 零外部依赖且绝对一致。
  - 大规模多实例扩展：将 `SessionStore` 迁移至 **Cloud Firestore / Memorystore (Redis)**，并配合 Redis Pub/Sub 跨实例广播或直接选用 **引擎 2（Firestore Realtime）**。
- **健康检查**：暴露 `GET /healthz` 返回 `{ ok: true, protocolVersion: '2.0', activeSessions }`（不泄露任何 token 或 sessionId）。
- **日志脱敏**：严禁在服务端日志打印 `masterToken`、`viewerToken` 或完整带敏感数据的业务内容。

---

## 10. 工程目录结构与分阶段实施指南

### 10.1 推荐工程目录结构

#### 项目 1：中心化伴侣屏服务（`sidescreen-hub`，托管于 `sidescreen-hub.ai.studio`）
```text
sidescreen-hub/
├── server/
│   ├── index.ts                 # Express 入口、CORS 白名单、限流中间件、WS Upgrade 挂载
│   └── sidescreen/
│       ├── protocol.ts          # Protocol v2.0 常量、Envelope 校验、computePatch / setByPath
│       ├── sessionStore.ts      # 会话池、4位免混淆码、双 Token 签发、滑动 TTL、过期通知
│       ├── wsHub.ts             # WSS 广播中枢、409 Controller/View 校验、25s 心跳巡检
│       ├── router.ts            # REST API (/sessions, /attach, /pair, /broadcast, /status, /release, /close)
│       └── __tests__/
│           └── sidescreen.test.ts  # 端到端协议、409 防串屏、TTL 过期自动化测试
├── public/
│   └── bridge-frame.html        # 跨 *.ai.studio 子域会话同步隐形 Iframe 桥
└── src/                         # React + Vite + Tailwind 通用副屏 Viewer
    ├── main.tsx
    ├── App.tsx                  # Shell 壳层（顶栏、全屏、状态横幅、Toast、配对弹窗）
    ├── lib/
    │   ├── wsClient.ts          # WS 客户端、心跳、指数退避重连、request.sync
    │   └── patch.ts             # 前端 setByPath 补丁应用器
    └── templates/
        ├── TemplateRegistry.tsx # 视图分发器 + View Drift 检测 + 动效调度
        ├── IdleTemplate.tsx
        ├── FlashcardTemplate.tsx
        ├── DictationTemplate.tsx
        ├── DocumentTemplate.tsx
        ├── SummaryTemplate.tsx
        └── BlocksTemplate.tsx
```

#### 项目 2：任意业务 App（如 `corewords.ai.studio`，仅需新增 1 个轻量子目录）
```text
your-ai-studio-app/
└── src/
    └── sidescreen/
        ├── types.ts             # Protocol v2.0 与模板类型定义
        ├── bridge.ts            # SideScreenBridge（Diff、前台门禁、Iframe 桥、409/404 自愈、sendBeacon）
        ├── useSideScreen.ts     # React Hook 封装
        ├── SideScreenPill.tsx   # 顶栏胶囊按钮
        ├── SideScreenPairingModal.tsx  # 扫码 + 4位码 + 接管已有房间弹窗
        └── SideScreenRevealBar.tsx     # 卡片内远程渐进揭晓控制条（含 S/R 快捷键）
```

### 10.2 四步落地实施路线
1. **Phase 1（搭建 Hub 与副屏）**：在 AI Studio 创建 `sidescreen-hub` 项目，实现 REST + WS（或 Firestore）中继、通用 6 大模板与移动端全屏 Shell，部署上线至 `https://<your-hub>.ai.studio`。
2. **Phase 2（封装业务端 Master SDK）**：实现 `src/sidescreen/` 目录（`bridge.ts`、`useSideScreen.ts` 与 3 个 UI 组件），配置 `VITE_SIDESCREEN_HUB_ORIGIN`。
3. **Phase 3（业务状态接入）**：在目标 App（如核心词复习、听写、翻译、课件阅读）中：
   - 顶栏放入 `<SideScreenPill />` 与 `<SideScreenPairingModal />`；
   - 业务状态变更（选集、切题、翻页、揭晓、完成）时调用 `pushState(templateView, sanitizedState)`；
   - 音频播放与远程揭晓时调用 `playEffect('audio-playing' | 'detail-revealed')`。
4. **Phase 4（多 App 联调与验收）**：至少打开 2 个不同 `.ai.studio` 子域业务 App，按第 11 节验收清单逐项验证。

---

## 11. 自动化测试与验收清单

### 11.1 自动化测试必测用例矩阵（对标 `sideapp.test.js` 并扩展云端场景）

| # | 测试分类 | 核心断言内容 |
| :--- | :--- | :--- |
| **T1** | 协议与版本校验 | `createEnvelope` 结构合规；主版本不匹配（如 `3.0`）拒绝；缺失 `type` 拒绝 |
| **T2** | Diff 与 Patch 精度 | 无变更返回 `[]`；基础字段、嵌套对象、数组替换与 `undefined` 删除经 `setByPath` 还原后与新状态深等 |
| **T3** | 双 Token 鉴权隔离 | 合法 `viewerToken` 可建连 WS；伪造 Token 建连返回 `401`；用 `viewerToken` 调用 `/broadcast` 返回 `403` |
| **T4** | 首次握手秒同步 | 副屏 WS 建连后立即收到 `session.welcome` 与最新 `render.full`（非白屏） |
| **T5** | 零泄露渐进揭晓 | `detailRevealed: false` 时广播载荷中 `answer` 为 `null`；点击揭晓后仅发 `render.patch` 补齐 `detailRevealed: true` 与答案字段 |
| **T6** | 多 App 切换防串屏 | App A 推 `render.full` 成为主控 ➔ App B 推 `render.full` 接管 ➔ App A 发送过期 `render.patch` / `render.effect` 必须返回 **`409 CONTROLLER_MISMATCH`**，且服务端快照与副屏 WS 零污染 |
| **T7** | 同控制器视图漂移拦截 | App B 当前为 `template:flashcard`，发送 `expectedView: 'template:idle'` 的 `render.patch` 必须返回 **`409 VIEW_MISMATCH`** |
| **T8** | 409 自动升级自愈 | 前台 App A 收到 409 后自动升级发送 `render.full`，副屏干净切回 App A 视图与徽章 |
| **T9** | 后台 Tab 推流抑制 | `document.hidden === true` 时触发状态变更或轮询回调，不产生网络推流请求 |
| **T10** | 优雅释放不毁房 | 主控 Tab 触发 `beforeunload` 调用 `/release`，服务端仅清空 `activeControllerId`，副屏保持在线不断连 |
| **T11** | 滑动 TTL 与过期驱逐 | `touchSession` 顺延 `expiresAt`；过期清理时向 WS 发送 `SESSION_EXPIRED` 并关闭连接，后续 `/broadcast` 返回 `404` |
| **T12** | 配对码防爆破限流 | 同一 IP 连续错误请求 `/pair/:code` 超过阈值返回 `429 RATE_LIMITED` |

### 11.2 端到端人工体验验收表

| 验收项 | 操作步骤 | 预期结果 |
| :--- | :--- | :--- |
| **跨网扫码连接** | 电脑连 Wi-Fi、手机切 5G 蜂窝网，用手机相机扫主屏二维码 | 1~2 秒内自动打开副屏并渲染主屏当前卡片，顶栏亮绿灯 |
| **多 App 无缝接管** | 手机保持不动，电脑打开第二个 `.ai.studio` App 并接入同一伴侣屏操作 | 手机无需重新扫码，自动切换顶栏主题徽章与业务视图 |
| **零泄露与远程揭晓** | 在主屏按 `S` 键或点击「发送到伴侣屏」 | 未按前副屏仅显示题目与遮蔽提示（Network 抓包无答案）；按下后副屏毫秒级展开答案并播放高光边框动效；再次点击可强制重发 |
| **声波反馈** | 主屏点击朗读音频按钮 | 副屏 5 柱声波条放大跳动并触发脉冲环动画 |
| **全屏与横屏适配** | 手机横屏旋转 + 点击全屏按钮 / 按 `F` 键 / 双击顶栏 | 紧凑模式下自动隐藏冗余副标题；Android/PC 进原生全屏，iOS Safari 平滑进入伪全屏并弹出 Toast 提示 |
| **弱网断线自愈** | 手机开启飞行模式 5 秒再恢复 | 顶部显示琥珀色指数退避重连横幅，恢复网络后 1~3 秒自动重连并同步至主屏最新题目 |

---

## 12. 可直接投喂给 Google AI Studio 的提示词模板

以下提供 3 套可直接复制到 **Google AI Studio Build** 对话框中的提示词，分别对应不同实施阶段。

### Prompt A：创建中心化 `SideScreen Hub`（多 App 共享中继 + 通用副屏）

```markdown
请严格按照 `sideScreen.md` 设计规格文档，使用 React + TypeScript + Tailwind CSS + Node.js/Express（托管于 Google Cloud Run / `.ai.studio`）构建一个中心化伴侣屏服务 `SideScreen Hub`。

核心要求：
1. **后端中继（Protocol v2.0）**：
   - 实现 `protocol.ts`（Envelope 校验、`computePatch`、`setByPath`）、`sessionStore.ts`（32 字符免混淆 4 位配对码、`masterToken` 与 `viewerToken` 权限隔离、2 小时滑动 TTL、60 秒过期清理与回调）、`wsHub.ts`（WSS `/api/sidescreen/ws`、握手即发 `session.welcome` + `render.full`、25 秒心跳、`409 CONTROLLER_MISMATCH / VIEW_MISMATCH` 防串屏拦截）。
   - 实现 REST API：`POST /api/sidescreen/sessions`、`POST /api/sidescreen/sessions/attach`、`GET /api/sidescreen/pair/:code`（带 IP 限流防爆破）、`POST /api/sidescreen/broadcast`、`GET /api/sidescreen/sessions/:id/status`、`POST /api/sidescreen/sessions/:id/release`、`POST /api/sidescreen/sessions/:id/close`、`GET /healthz`。
   - 所有接口配置动态 CORS 白名单，放行 `https://*.ai.studio` 与 `http://localhost:*`；配对 URL 必须基于公网 HTTPS Origin 构建，严禁嗅探内网 IP。
   - 托管 `public/bridge-frame.html`，用于多个 `*.ai.studio` 主控 App 之间通过带 Origin 白名单校验的 `postMessage` 共享活跃 Session 与控制权事件。
2. **通用副屏 Viewer（`/view`）**：
   - 深色径向玻璃拟态风格，`100dvh` 安全区布局，`@media (max-height: 520px)` 横屏紧凑适配。
   - 内置原生 Fullscreen API + iOS Safari 伪全屏降级（支持顶栏按钮、快捷键 `F`/`Esc`、双击顶栏、底部 Toast）。
   - 实现 `wsClient.ts`：支持 `?code=XXXX` 自动换票、`sessionStorage` 刷新续连、20 秒心跳、1s~15s 指数退避重连、重连 `request.sync`，并区分处理 `MASTER_CLOSED` 与 `SESSION_EXPIRED`。
   - 实现 6 个标准通用模板：`template:idle`、`template:flashcard`（支持双向与遮蔽/揭晓）、`template:dictation`、`template:document`（PDF 防闪烁局部翻页 + 内容全屏）、`template:summary`、`template:blocks`（声明式自由积木），以及 `audio-playing` / `detail-revealed` 动效。
3. **测试**：编写覆盖 Protocol、Diff、双 Token 鉴权、409 多主控防串屏、滑动 TTL 过期的自动化测试套件并确保全部通过。
```

---

### Prompt B：为任意已有的 `.ai.studio` 业务 App 接入伴侣屏能力

```markdown
请参考 `sideScreen.md` 设计规格文档，为当前托管在 `.ai.studio` 的业务应用接入伴侣屏（SideScreen）联动特性，连接到统一中心 Hub：`https://<你的-hub-域名>.ai.studio`（请抽离为环境变量 `VITE_SIDESCREEN_HUB_ORIGIN`）。

请完成以下改造：
1. **集成 Master SDK (`src/sidescreen/`)**：
   - 实现 `SideScreenBridge` 与 `useSideScreen` Hook，包含：Deep Diff 自动区分 `render.full` / `render.patch`、前台可见门禁（`!document.hidden`）、被动回调门禁（`canAutoPush`）、隐藏 Iframe 跨 `.ai.studio` 子域会话复用（带 Safari 降级）、409/404 自动升级全量自愈、以及 `pagehide`/`beforeunload` 使用 `sendBeacon` 仅释放 `controllerId` 控制权而不关闭共享会话。
2. **添加主屏 UI 组件**：
   - 在顶部导航栏添加 `<SideScreenPill />` 胶囊按钮（未开启/等待配对码/已连接 N 台三态）。
   - 添加 `<SideScreenPairingModal />` 弹窗（总开关、公网二维码、4 位配对码点击复制、访问链接复制、「输入 4 位码接管已有伴侣屏」输入框、在线伴侣设备列表）。
   - 在核心学习/演示卡片中增加 `<SideScreenRevealBar />` 远程揭晓控制条，独立控制副屏的遮蔽与揭晓状态，支持快捷键 `S` / `R` 与已揭晓状态下点击强制重发全量同步。
3. **业务状态映射与零泄露规范**：
   - 应用标识 `appId`: `[填写你的 appId]`，副屏标题：`[填写副屏标题]`，徽章主题：`[indigo/violet/sky/amber/rose/emerald]`。
   - 使用标准模板 `[template:flashcard / template:dictation / template:document / template:blocks]` 推送状态。
   - **严格遵守零泄露原则**：当 `detailRevealed === false` 时，构造状态对象必须直接将答案/译文字段置为 `null` 或空，不得传到网络；切换下一项时自动重置为未揭晓态；触发朗读音频时调用 `playEffect('audio-playing')`。
```

---

### Prompt C：单个独立 `.ai.studio` App 的自包含内置版（含 Firestore 可选）

```markdown
请参考 `sideScreen.md` 的「模式 B：自包含内置模式」，为当前 `.ai.studio` 单应用新增内置伴侣屏能力：
1. 在当前应用中新增只读副屏路由 `/side`（复用深色玻璃拟态 Shell、全屏/iOS 伪全屏降级、指数退避重连及 `template:flashcard` / `template:blocks` 渲染器）。
2. 实时同步层选用 `[Node.js WebSocket Hub (/api/sidescreen/*) 或 Firebase Firestore Realtime (sidescreen_sessions 集合)]`，严格遵循 Protocol v2.0 的双 Token 隔离、409/乐观锁防串屏、滑动 TTL 过期清理与零泄露渐进揭晓规范。
3. 在主应用顶部集成 `<SideScreenPill />` 与 `<SideScreenPairingModal />`（二维码指向当前公网 `window.location.origin + '/side?code=XXXX'`），并在核心卡片中接入远程揭晓控制条与快捷键 `S`。
```
