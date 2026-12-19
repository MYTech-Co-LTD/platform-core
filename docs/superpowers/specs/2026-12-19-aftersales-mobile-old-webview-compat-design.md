# 售后移动端兼容旧版 iOS 微信：UUID 生成走 getRandomValues 兜底

> 日期：2026-12-19　状态：已批准（人裁：让客户升级系统不现实，由平台做兼容；issue #3319）
> 上游：`2026-09-15-aftersales-module-design.md` §3.2（`clientRequestId` 的三条语义——本稿不改语义，只改键怎么生成）

## 1. 现象

2026-12-19 10:33–10:41，一名门店员工在微信里打开售后提报页（iPhone，**iOS 15.2.1**，微信 8.0.81），
选图后立刻弹 toast「文件 2E9B2CAD-….jpeg 上传失败」，附件区一直是空的，两轮都失败，工单没提上来。

边缘访问日志按设备归因后的事实：这台设备**一次 `POST /guest/attachments` 都没发出**，
而同一页面查单接口前后都是 200（10:34:27、10:41:01）⇒ 不是网络问题，也不是对象存储的问题——
请求发出之前客户端代码就抛了。

## 2. 根因

`crypto.randomUUID()` 是 Safari / iOS **15.4** 才有的；微信用的是系统 WebKit。移动端有两处无条件裸调用，
且没有任何 polyfill（Vite 没配 legacy 插件，构建只转语法、不补内置）：

| 位置 | 用途 | 在旧系统上的后果 |
|---|---|---|
| `mobile/src/composables/useFileUpload.ts` 的 `addAttachment` 第一行 | 附件行的本地稳定 id（F1） | 占位行还没入列就抛 ⇒ 附件区一直为空、零请求 |
| `mobile/src/shims/client-request-id.ts` 的 `currentClientRequestId()` | 幂等键（预签名与**提交**共用） | 就算绕过上传，这台手机也**提交不了** |

外层 `afterSalesWorkOrderSubmit.vue` 的 `handleFileInputChange` 把异常对象丢掉、只弹「文件 X 上传失败」，
所以表象像网络/存储故障，而服务端零痕迹。本地真浏览器反向复现（线上同款包）：只把
`Crypto.prototype.randomUUID` 置为 `undefined`，就得到同一条 toast + 附件区为空 + 零请求；对照组上传成功。

## 3. 设计

### 3.1 `randomUuid()`：移动端生成 UUID 的唯一入口

新增 `mobile/src/utils/random-uuid.ts`：

- 有原生 `crypto.randomUUID` 就用原生（输出同形：小写、带连字符的 v4）。
- 没有就用 `crypto.getRandomValues` 取 16 字节，按 RFC 4122 §4.4 置版本位与变体位，拼成 v4。
  `getRandomValues` 自 Safari 11.1 起就有，而且**不要求安全上下文**（`randomUUID` 要求）。
- 两者都没有就**明说原因并抛**，不静默降级（见 3.2）。

两处调用点都换成它；`clientRequestId` 三条语义（重试同键 / 跨刷新同键 / 成功后轮换）一字不改。

### 3.2 为什么兜底不用 `Math.random`

`clientRequestId` 是幂等键，也是附件归属的隔离边界之一：服务端按
`(org, clientRequestId, uploader)` 认领附件，同 `(org, clientRequestId)` 已有工单则直接回既有工单
（`ticket-guest.ts`）。键**必须不可猜**——`Math.random` 做不到，`getRandomValues` 可以
（按 WebCrypto 规范是密码学随机数）。所以兜底只有这一条路，再往下没有就抛。

### 3.3 错误留痕

`handleFileInputChange` 的 catch 在弹提示之前把文件名和**真实异常对象**写到 `console.error`。
这条改动不解决「看不到」——移动端没有客户端错误上报通道，日志只有连得上调试时才读得到；
它的作用是下次能连上调试时不必再靠排除法。要不要加轻量上报，另议（见 §5）。

## 4. 验收

- **单元/组件**（`pnpm --filter @aftersales/mobile test`）：测试专用开关 `test-utils/old-webview.ts`
  把 `crypto.randomUUID` 置为 `undefined`（不是 `mockReturnValue(undefined)`——那只是返回 undefined、不抛，
  与旧系统不同形）。覆盖两层：助手本身（原生优先 / 兜底是 v4 / 1000 个互不相同且每一位取遍 0–f /
  两者皆无则抛），以及两个调用点（`useFileUpload`、`client-request-id`、预签名 shim、提交 shim、页面级选图）。
- **真浏览器端到端**（本地栈 + 假对象存储，线上同款包；不是真机 iOS 15.2.1）：导航前注入脚本拿掉 API，
  走「选单 → 填原因 → 选图上传 → 提交工单」：
  - 拿掉 `randomUUID`：预签名 201 → 直传 200 → `POST /guest/tickets` 201，提示「工单提交成功！」；
    幂等键是兜底生成的 v4，上传与提交用的是同一个键，库里该附件被这张工单认领。
  - 再拿掉另外 29 个比 iOS 15.3 新的内置（`Array.prototype.at`、`structuredClone`、`Object.hasOwn`、
    `findLast`、`toSorted` 系、Set 方法系等）：同样走通。
  - 对照组不动任何东西：同样走通。
  - 反向校验：把两处调用临时改回裸调重建 ⇒ 前两组在「上传」一步失败（零请求），对照组照过。

## 5. 边界与后续

- **没有正式声明移动端的最低支持版本**。事实：设备跨度 iOS 15–27、Android 10–17（微信 XWEB 内核 146–156）、
  鸿蒙 ArkWeb（Chromium 144）；iOS 上引擎跟系统版本走，所以风险集中在多年没升级的 iPhone。
  对线上包按一份常见清单（31 项新内置 / CSS 特性）做过一次静态扫描：无条件调用的、比 iOS 15.3 新的内置
  只有这两处 `randomUUID`（其余命中是 Vue 数组的惰性包装或特性探测，不在热路径）。清单不是全集——
  **声明版本下限并对构建产物做自动扫描**需要另行决定。
- 范围只有移动端（`modules/aftersales/mobile`）。console 跑在桌面浏览器，不动。
- 客户端错误上报通道不存在：这次若不是服务端恰好零请求、日志能按设备归因，很难定位。是否加轻量上报，另议。
- iOS 15.2.1 真机上未实测（没有该设备）。证据链是「真机日志 + 线上同款包在拿掉同一 API 的浏览器里复现并修好」。
