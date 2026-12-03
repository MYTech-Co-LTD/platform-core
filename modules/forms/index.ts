// index.ts — forms 模块入口（issue #708 骨架 → #710 内核）。
//
// 接入姿势照 modules/demo：manifest.yaml 单一事实源——启动时读同目录 yaml 经
// ManifestSchema 校验后交给 defineModule，不在 TS 里维护第二份副本（防漂移）。
// 路由只写业务：身份由宿主注入 c.get('identity')，权限门禁由宿主按 manifest.api.internal
// 声明施加（模块零认证代码），DB 连接从 createRouter 的 ctx.pool 拿——模块零连接代码。
// 声明↔注册双向核对：路由与 api.internal 任一方向差集 = 装载失败（进程起不来）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { ManifestSchema, defineModule } from '@platform/sdk'
import { FormsError } from './domain/errors'
import { makeOaEngineResolver } from './domain/engine-client'
import { llmFromEnv, openAiCompatModel } from './domain/llm'
import { createFormsRouter } from './routes'
import { createFormsPorts } from './ports'
import * as store from './storage'

// ⚠️ manifest 路径用 node:path 取（不 new URL(rel, import.meta.url)）：happy-dom 环境下
// 全局 URL 被换成分辨不出 file: 方案的实现，组件测试会整文件炸（#718 实测）。
const manifest = ManifestSchema.parse(
  parseYaml(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'manifest.yaml'), 'utf8')),
)

// AI 起草的模型（#724）：`FORMS_LLM_*` 优先、缺省回落 `DATA_LLM_*`；都没配 ⇒ null
// ⇒ /generate 回可解释的 503（不是 500，也不是启动失败）。在模块加载期解析一次。
const chatModel = (() => {
  const cfg = llmFromEnv()
  return cfg === null ? null : openAiCompatModel(cfg)
})()

export default defineModule({
  manifest,
  // 组织查询面 / 通知端口 / OA 引擎查询面由宿主注入（OA P1）：
  //   · org：审批编译必须有组织事实（查不了 ⇒ 503，不是「没人」）；
  //   · oaEngine：`platform.oa_engine` 是引擎映射唯一登记点（模块读不到 platform，B1）；
  //   · notify：回调事件投递（未注入 ⇒ 事件静默，宿主装配面另有报告）。
  // `makeOaEngineResolver`：port 优先；旧宿主/单测未注入时回落单租户 env（本地兜底）。
  createRouter: ({ pool, org, notify, oaEngine }) => createFormsRouter({
    pool,
    chatModel,
    orgPort: org ?? null,
    notify: notify ?? null,
    engineFor: makeOaEngineResolver({ oaEngine: oaEngine ?? null }),
  }),
  // 宿主企微回调（OA P2 / issue #2385）只经这个端口写镜像：绑定解析 + 幂等 upsert 都在模块侧，
  // 宿主不碰 forms schema（B1）。未装配 forms 的部署没有这个端口 ⇒ 宿主回调 503（fail-closed）。
  createPorts: ({ pool }) => ({
    // F0：目标件发布校验的只读契约（goals 不直读 forms schema，B1）。
    ...createFormsPorts({ pool }),
    async upsertExternalApproval(input) {
      const binding = await store.findPublishedWecomBinding(pool, input.org, input.processCode)
      if (binding === null) return { ok: false, reason: 'unknown_template' }
      try {
        await store.upsertExternalApproval(pool, {
          org: input.org,
          processCode: input.processCode,
          providerRef: input.providerRef,
          title: input.title ?? null,
          requester: input.requester ?? null,
          status: input.status,
          startedAt: input.startedAt ?? null,
          finishedAt: input.finishedAt ?? null,
          detail: input.detail ?? null,
        })
      } catch (e) {
        // 状态白名单是**运行期**数据（回调不可信）⇒ 用机检码回给宿主，让它落 attention；
        // 其余错误（DB 故障等）原样上抛——不能把基础设施故障伪装成「数据不合法」。
        if (e instanceof FormsError && e.code === 'EXTERNAL_APPROVAL_STATUS_INVALID') {
          return { ok: false, reason: 'status_invalid' }
        }
        throw e
      }
      return { ok: true }
    },
  }),
})
