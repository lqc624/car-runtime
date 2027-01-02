/**
 * KernelSeam 公开导出面（1.10.0 加法——D16 T-6 冻结面口径：本文件即内核库形态的 semver 承诺面）
 *
 * 消费方：CAR 平台层（KernelSeam 适配器）；约定：
 *  - 仅暴露进程内挂接所需的最窄面（装配/会话/turn/遥测），禁止透出内核内部模块路径语义；
 *  - 破坏性变更须内核 major；加法演进走 minor 并在本文件头登记；
 *  - 语义不变：runTurn/chatStep/SessionLog 即 CLI 与测试承载的同一实现（非转发壳）。
 *
 * 加法登记：1.11.0 —— AuthzService/checkCapability 出面（平台确认桥幂等决策 + 会话策略直判承载；F4 US-3 语义同源）。
 * 加法登记：1.12.0 —— MCP/PTC 真桥出面（D-20/D-35/D-36：McpGateway + 双 transport 工厂 + resolveMcpHeaders +
 *   makePtcToolDefinition + renderSdkFromRegistry + 8 类型）。负面清单（不出面）：worker-entry/budget/erasable/
 *   runCode（PTC 红线单点——erasable-only/预算/授权门仅经 makePtcToolDefinition 行为面可达）、JsonRpc 编码层、
 *   rawPost/parseTraceparent/formatTraceparent（trace 通道内部件）。jiti epoch 面（D-37）：mountPlugin.reloadEpoch
 *   自 1.10.0 起已随本面可达，零加法登记确认。
 * 加法登记：1.13.0 —— 桌面 S3 治理面（文件安全设计 §7 / S3 迭代规划 D-S3-1）：K-FS-4 redact 出面（fs_read 落链前
 *   脱敏——链上不得进密钥原文）+ K-S3-1 loadSessionLog/deriveSessionId 出面（审计页历史会话链校验/取证导出的
 *   只读载入面；载入/校验单一权威在内核，桌面禁自实现哈希重算）+ K-S3-3 exportForensicsBundle/verifyBundle 出面
 *   （取证包导出 + 读回重验；断链即中止语义随本面）。恢复面 K-S3-2 零登记确认：SessionLog.fromEvents 自 M5 DEC-4
 *   起已随本面可达（fork.ts 生产调用点），S2 D-S2-6 前提修正登记（S3 执行期发现）。
 * 加法登记：1.14.0 —— PluginManager 装载报告面（K-S4-1 / D-43）：loadPlugins 出面（六阶段流水线
 *   discover/verify/parse/validate/topo/register——LoadReportVO 结构化 VO，verify/topo 真值取代 v0.1 桌面
 *   mountPlugin 组合呈现的 SKIPPED 标注）+ ReloadManager 出面（热重载 epoch 击穿 + invalidate 语义随本面）+
 *   verifyPluginFile 出面（签名校验挂载点——宿主自有装载路径可复用同一签名门；minisign 轨唯一实装，sigstore
 *   主轨维持 verifier 骨架期预留——D-43 裁决：登记 strict 期限不引入 sigstore 依赖，engines 硬不兼容见评估报告）。
 * 加法登记：1.14.1 —— B2 前置补出面（1.14 消费面完成）：K-MP-2 压缩行为 API（shouldCompact/applyCompaction
 *   + CompactionConfig——自动挂载点在宿主装配层〔runTurn 之间〕，立即压缩 API 独立可用，append-only 红线随本面）
 *   + K-POOL-1 池装配行为 API（assembleModelPool/probePoolMember + PoolMember/RoutingDecision 类型——
 *   桌面模型池设置 UI 与 doctor 池健康行消费面；routing/decide 落链由宿主接线 onDecide）。
 * 加法登记：1.15.0 —— K-MEM-1 白盒记忆面（T-10 / D-46）：MemoryStore 出面（`.car/memory/` 逐条 JSON 存储 +
 *   CRUD 落链行为 API——memory/write·edit·delete·rollback 审计事件随会话链哈希链保护，rollback = 链上版本栈
 *   单步回退〔链即版本库〕；log 参数必填 = 无会话上下文显式拒绝）+ loadMemoryForInjection（确定性拼装 + 字符
 *   近似预算门控 fail-visible；注入落链 = 宿主装配层 system ctx 行〔D-C3 预留位〕）+ 5 类型（MemoryEntry/
 *   MemoryOp/MemoryEventPayload/MemoryInjectionResult + MemoryStore 随类）+ K-STEER-1 排队扫描（T-17 / D-47）：
 *   pendingSteerTurns + PendingSteerTurn（未消费引导队列按 seq 序枚举，excludeTurnId 排除执行中 turn；FIFO 消费
 *   调度留宿主装配层；投影隔离〔引导不进当前 turn 投影〕在 deriveMessages/chatStep 内建，随既有符号语义可达
 *   零新符号）。负面清单（不出面）：存储引擎内部件（文件读写器/预算计算器/版本栈重放器——#私有方法）、
 *   记忆注入落链执行器（宿主 system ctx 行职责）、消费调度器（宿主 FIFO 续跑职责）、cli 引导接线（非验收必需）。
 * 加法登记：1.15.1 —— 恢复层出面（K-STEER-1 桌面消费面缺口）：recoverInterrupted + RecoveryReport
 *   出面（未闭合 turn 补记 turnEnd=interrupted + 未配对 toolCall 合成 toolResult——桌面 resume 接入
 *   R-8 语义：消费前崩溃 → 执行中与引导 turn 均补记 interrupted，渲染层待执行徽标据此消隐；桌面禁
 *   私补内核 = 本出面为唯一合法通道）。
 * 加法登记：1.25.0 —— 记忆召回层（Z-5 / Q-Z1 裁决 / D-Z5-1~9，《内核1.25-记忆召回层-迭代规划.md》）：
 *   buildMemoryIndex 出面（索引常驻——index.md 派生投影 + CRUD 同步重写 + 读时 updatedAt 对拍修复
 *   三重兜底，driftRepaired 可见禁静默；索引超预算 fail-visible）+ recallMemories 出面（每 turn
 *   确定性召回——tags ∪ keywords ≥2 字符子串匹配禁 LLM，matchedKeys 字面 = 「有据可查的选择性
 *   注入」落链数据源〔D-46 2026-11-21 修订生效〕；零命中零注入零落链；召回后仍超才拒）+
 *   3 类型（MemoryType/MemoryIndexResult/MemoryRecallResult）。
 *   负面清单（不出面）：MEMORY_TYPES 四型注册表（store 包内公开——桌面消费批需要时另行加法）、
 *   索引对拍内部件（loadIndexState 私有）、#rewriteIndex（CRUD 内部）、
 *   legacy loadMemoryForInjection 保持 1.15.0 登记原样（行为逐字节不变，桌面切换召回形态后不再调用）。
 *   桌面消费面（召回接线 + MemoryView 编辑面）= Z-7/Z-11 独立小批（D-Z5-7），非本批。
 * 加法登记：1.26.0 —— 会话内分叉面（Z-1 / Q-Z2 / D-Z13-1~2，《v0.13-Z1会话内分叉-迭代规划.md》）：
 *   forkInSession 出面（同宿主消息边界分支——子链 [0,upToSeq) 逐字节迁移〔哈希链与 sessionId 解耦纪律〕
 *   + 双向留痕：子链 fork-in payload.type='branch' / 源链 fork-out type='branch-out'〔append-only 零改写〕，
 *   断链拒绝 fail-visible；排除语义 = 回到所选问题之前重新问）；+ 3 类型（ForkBranchMarkerPayload/
 *   ForkBranchOutMarkerPayload/InSessionFork）。负面清单（不出面）：跨宿主 forkCrossHost/loadForkedLog
 *   （T-1④ 迁移面——宿主自行经 JSONL 工件消费，不在本面）、标记 payload.type 判别的消费方（渲染/审计页
 *   零内核面）。EventKind 零新增（'fork' 已在册）。
 * 加法登记：1.27.0 —— Q-D1 第二步落码批（《内核1.27-Q-D1第二步-PTC子链与REPL-迭代规划.md》D-QD1-1~8，
 *   C 全量立项用户批）：createPtcRepl/bindReplToTool 出面（子代理专属 scoped REPL——acorn 绑定复制
 *   〔D-22 例外裁决随批：MIT/零传递依赖/parse-only〕+ inspect-only 输出契约〔OutputLedger 字节预算，
 *   仅 REPL——fresh run_code 零变化〕+ 生命周期 release/assertIdle + 崩溃/强杀状态丢失如实报告
 *   D-QD1-8；run_code 同名绑定纪律 D-QD1-7——ptc 型子链唯一 run_code = REPL 实例）+ PTC_FAILURE_KINDS
 *   失败细类注册表出面（D-QD1-6 工具面分立——与 LlmErrorKind 两域各自注册，F-W0-2 教训）+ 4 类型
 *   （PtcReplHandle/PtcReplResult/PtcReplOpts/PtcFailureKind）。负面清单（不出面）：REPL worker 内部件
 *   （绑定扫描器/OutputLedger 类本体/worker-entry REPL 协议层）、acorn 传递面、E-4/E-5 登记维持。
 *   EventKind 零新增。
 * 加法登记：1.27.4 —— 调用代次配对器出面（2026-12-04 内核与桌面端会话交互复核 S-08）：
 *   pairToolCalls + 2 类型（ToolCallGeneration/ToolPairing）。投影 / 恢复 / 结算 / 压缩四处配对
 *   收敛为该单点规则（结果归入其之前最近的同 id 调用；授权通过留痕不是结果）；宿主侧对账面
 *   （桌面链盘对账）消费同一函数——禁各写一套（漂移实锤：桌面曾把授权通过留痕当失败结果）。
 *   负面清单（不出面）：isAuthzPassTrace（配对器内部判别——消费方读代次 final 即可）。
 *   EventKind 零新增；runTurn 新增可选 prepare 钩子（S-05 回合装配——同版本内，类型面加法零符号）。
 * 加法登记：1.27.6 —— 排队消息撤回出面（ZS-2 / 2026-12-08《ZCode会话交互借鉴与CAR桌面优化方案》Q-ZS2
 *   用户裁决）：retractQueuedTurn 出面（唯一写入点——校验 + 追加 `turn/retract` 对象形态 system 叙事
 *   〔payload.type 先例，事件归属被撤回回合，EventKind 零新增〕；撤回 = 该输入不执行且不进后续任何模型
 *   请求）+ TurnRetractPayload 类型。单点规则四处消费：pendingSteerTurns（FIFO 消费面）/ deriveMessages
 *   （模型投影面——与 D-47 steerSkip 同层过滤，前缀纯函数）/ recoverInterrupted（恢复补记面——不补记
 *   interrupted、不进 notExecutedTurns）/ applyCompaction（摘要输入剔除）。校验 fail-visible：仅限从未派发
 *   的回合（名下只有 user 事件——turn/retry 叙事不算派发）、未收口、未重复、未折入压缩摘要。
 *   负面清单（不出面）：retractedTurnIds（已撤回回合集判别——内部单点，消费方读 pendingSteerTurns 结果
 *   与链上叙事即可；渲染层按 payload.type 派生展示态）、TURN_RETRACT_TYPE 常量（随类型载荷语义可达）。
 * 语义登记：1.27.7 —— 排队输入锚定派发点（2026-12-12 用户令「新发现的修复」；0.24.0 批 A 验收抓出的既有
 *   缺陷，自引导功能上线即存在）：deriveMessages 把回合的**派发前输入**（排队消息——发出时刻落链，链上
 *   位置早于正在执行回合的回答）投影到派发点之后（装配注入行之后、首个响应事件之前）——排队回合的首个
 *   请求与串行发送逐字节同形（末条 user），不再以 assistant 结尾；压缩折叠边界同口径（排队输入不再被
 *   摘要吞掉）。既有符号语义变更、零符号加法（seam 计数不变）；判别读宿主 turn/dispatch 叙事（恢复层 /
 *   撤回面同源）。兼容线：无叙事的链投影逐字节不变；含叙事且含排队回合的链（桌面 0.23.0 起）新请求的
 *   历史重排为对话序——链不改写（append-only 不破），模型可见历史与修复前实际发出的请求不一致，显式登记。
 * 加法登记：1.29.0 —— 回合内压缩内核加法（2026-12-19 用户令「回合内压缩（内核 4 项加法）…开工」；
 * 《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.10 K-1~K-4，S94）：pruneToolResults 出面（工具结果
 * 修剪的唯一写入点——追加 tool/prune 对象形态 system 叙事〔payload.type 先例，EventKind 零新增〕，投影在原位
 * 把结果换成「前 head + 标记 + 后 tail」，原始结果不改写）+ planCompaction 出面（折叠区间规划，纯函数零落链——
 * 宿主为回合内压缩准备模型生成的检查点摘要时，先取折叠区间与保留集合 inTurn.keptSeqs）+ 4 类型
 * （CompactionPlan / InTurnCompaction / ToolPrunePayload / ToolPruneTarget）。
 * 语义登记（零符号加法）：runTurn 新增可选 beforeStep 钩子（每一步请求快照之前执行；抛错不收口回合，
 * turnEnd 尾键 beforeStepFailed；同步返回的钩子不让出——首个请求与不传钩子时同拍）与 recover 回调
 * （context-limit-suspect 失败先交宿主恢复，返回 true 重试同一步，每回合至多 1 次，turnEnd 尾键 contextRetry）；
 * planCompaction / applyCompaction 支持回合内模式（inTurn：保护活动回合最近 N 步；本回合用户原话 / 常驻注入 /
 * 折叠区间内的排队输入保留为原文；compact 事件尾键 mode / turnId / compactedSteps / keptInputs；投影 = 前序摘要
 * 顺延 + 回合内摘要 + 保留原文的事件）；shouldCompact 跳过 payload.purpose='compaction' 的用量（摘要请求不计入
 * 压力事实）。
 * 兼容线：不传新钩子、链上无 mode='in-turn' 与 tool/prune 事件时，runTurn 收口形态与投影同 1.28 逐字节一致。
 * 负面清单（不出面）：defaultSummarizer（策略内部件——宿主经 applyCompaction 的 summarize 缝可达）、
 * inTurnKeptSeqs / pruneReplacement（plan 与投影共用的内部单点）、TOOL_PRUNE_TYPE 常量（随 ToolPrunePayload
 * 类型语义可达）。
 * 加法登记：1.30.0 —— 前序摘要合并 K-5（2026-12-19 用户裁决 N3 立项；设计稿 §13.13，S95）：liveSummaries 出面
 * （当前活着的摘要，带 seq 与模式——与投影出站的 system 摘要同一判据；宿主据此探测能力：1.29 及之前为
 * undefined）+ LiveSummary 类型。语义登记（零符号加法）：applyCompaction 新增可选项 mergePriorSummaries——
 * 开启时活着的前序摘要作为第二个参数交给 summarize(events, prior)，compact 事件多带尾键 supersedes（被取代的
 * 前序摘要 seq）；投影收集前序摘要时跳过已被取代的（按快照自洽——atSeq 早于取代标记时旧摘要照常可见）；
 * supersedes 坏载荷 CAR-E-COMPACT-PAYLOAD fail-visible。兼容线：不开该选项时 compact 载荷键集、摘要器实参个数
 * 与投影同 1.29 逐字节一致；旧链（无 supersedes 键）投影不变。
 * 负面清单（不出面）：MERGED_SUMMARY_MAX_CHARS / supersededSummarySeqs / carriedSummariesOf（投影与合并共用的
 * 内部单点——语义经 liveSummaries 与 applyCompaction 可达）。
 * 契约加法登记（运行时符号零加法，seam 55 不变；版本号由发版链定——1.32.0 留给 Cordis 批二）——
 * 2027-01-02 九篇裁决三件（《CAR待拍板清单》H 组 H13 / H27 / H17，落码记录《内核借鉴三件-OR-A4-AT2-I2》）：
 *   OR-A4（Q-OR-4 = A 修复类）：StdioServerSpec.env 可选字段——stdio 显式启动环境，原始 `${NAME}` 引用形态；
 *   明文拒绝 + 引用展开在 createStdioClientTransport 内单点 resolveStdioEnv（先拒后展开；引用缺席 CAR-E-MCP
 *   fail-visible）；解析值只进 spawn env，永不落链 / 日志 / 投影；无声明 = buildChildEnv 白名单逐字节不变。
 *   两宿主接线：CLI 随本版；桌面 toolSources 随桌面升级本版后跟（禁在 node_modules 私补）。
 *   AT-2（AT-Q2 = A）：McpToolDefinition.destructiveHint 加法字段（仅 annotations.destructiveHint === true
 *   落键——宿主决策点升档信号〔恒逐次人审，AT-Q4〕）；declaredSideEffect 解析改走 resolveDeclaredSideEffect
 *   （内部 sideEffect > destructiveHint 升档 > readOnlyHint 降档 > write；缺席仍 write，T-22 缺省不动）。
 *   resolveDeclaredSideEffect / McpToolAnnotations / resolveStdioEnv = 内部件不出面（宿主读 McpToolDefinition 即可）。
 *   I-2（G/I-CONF-1 = A）：deriveMessages 语义登记——opt-in 画像取代：meta.injection='user-profile' 且
 *   meta.replace===true 的字符串 system 事件（seq 最大者）之前的 user-profile 注入不再出站、空载荷 clear
 *   不出站；旧链与其它 injection（persona / repo-wiki …）逐字节不变；EventKind 零新增。
 * 负面清单登记（DF-Q1 = A，清单 H30）：HostGateway / HOST_TOOLS（src/host/hostGateway.ts）与 createRuntimeFacade
 *   （src/host/facade.ts）——宿主 → CAR 的 MCP server 侧兼容面，仅 CLI mcp-serve 装配可达；不出面、不新增
 *   消费通道（出面待平台线重启另裁；深导入 = 违规，桌面 / 平台分层门禁兜底）。
 */
export { SessionLog, loadSessionLog, deriveSessionId, type SessionEvent, type EventKind, type Actor } from './session/log.ts'
export { SessionFileStore } from './session/store.ts'
export { runTurn, type TurnEndReason, type TurnPreset, type TurnResult } from './loop/stop.ts'
export { chatStep } from './runtime-core/chatStep.ts'
export { RuntimeCore, createOpenAICompatAdapter, createAnthropicAdapter } from './runtime-core/llm.ts'
export { CredentialService } from './runtime-core/credentials.ts'
export type { LlmAdapter, LlmRequest, LlmChunk } from './runtime-core/types.ts'
export { mountPlugin } from './load/loader.ts'
export { Context } from './kernel/context.ts'
export { loadCarConfig, mergeLlmConfig, mergeSignatureGate, warmCarConfig, type CarConfig, type LlmConfig, type SubagentConfig } from './load/config.ts'
export { probeCapabilities, SandboxExecutor } from './sandbox/sandbox.ts'
export { AuthzService, checkCapability, type Decision, type AuthzRequest, type AuthzDecision, type DeclaredCapabilities } from './authz/authz.ts'
export { createTelemetryFacade, telemetryConfigFromEnv } from './runtime-core/telemetry.ts'
export { TurnTracer, type TurnSpanHandle } from './runtime-core/trace.ts'
// —— 1.12.0（D-20/D-35/D-36）：MCP/PTC 真桥面 ——
export { McpGateway, type ClientTransport, type McpServerConfig, type McpToolDefinition } from './mcp/gateway.ts'
export { createStdioClientTransport, type StdioServerSpec } from './mcp/stdioClient.ts'
export { createHttpMcpTransport, resolveMcpHeaders, type HttpMcpServerSpec } from './mcp/httpClient.ts'
export { makePtcToolDefinition, type ToolBridge } from './ptc/runCode.ts'
export { renderSdkFromRegistry } from './ptc/sdk.ts'
export type { McpClientSpanHandle, PtcRelayHandle } from './runtime-core/trace.ts'
// —— 1.13.0：桌面 S3 治理面（文件安全/审计/取证）——
export { redact, type RedactionResult } from './runtime-core/redaction.ts'
export { exportForensicsBundle, verifyBundle, type ForensicsBundle, type ExportMeta } from './session/export.ts'
// —— 1.14.0（K-S4-1 / D-43）：PluginManager 装载报告面 + 签名校验挂载点 ——
export { loadPlugins, ReloadManager, type LoadReportVO, type LoadPluginsResult, type LoadPluginsOptions, type LoadStage, type StageStatus, type PeerConflictChain } from './load/report.ts'
export { verifyPluginFile, type SignatureGateOptions, type SigGateResult } from './load/sigGate.ts'
// —— 1.14.1（B2 前置补出面）：K-MP-2 压缩行为 API + K-POOL-1 池装配行为 API（1.14 消费面完成）——
// 1.29.0：+ pruneToolResults（K-3 工具结果修剪写入点）/ planCompaction（K-2 折叠区间规划）与回合内压缩类型
// 1.30.0：+ liveSummaries（K-5 前序摘要合并——当前活着的摘要）与 LiveSummary 类型
export { shouldCompact, applyCompaction, planCompaction, pruneToolResults, liveSummaries, type CompactionConfig, type CompactionPlan, type InTurnCompaction, type ToolPrunePayload, type ToolPruneTarget, type LiveSummary } from './session/compact.ts'
export { assembleModelPool, probePoolMember, type PoolMember, type PoolMemberHealth, type RoutingDecision, type RoutingAttempt } from './load/pool.ts'
// —— 1.15.0（K-MEM-1 / D-46）：白盒记忆面 +（K-STEER-1 / D-47）：引导消息排队扫描 ——
export { MemoryStore, loadMemoryForInjection, type MemoryEntry, type MemoryOp, type MemoryEventPayload, type MemoryInjectionResult, type MemoryEvidence } from './memory/store.ts'
// —— 1.25.0（Z-5 / Q-Z1 / D-Z5-1~9）：记忆召回层（索引常驻 + 确定性召回；D-46 红线修订首次兑现）——
export { buildMemoryIndex, recallMemories, type MemoryType, type MemoryIndexResult, type MemoryRecallResult } from './memory/store.ts'
// —— 1.26.0（Z-1 / Q-Z2 / D-Z13-1~2）：会话内分叉面（同宿主消息边界分支——双向留痕；跨宿主迁移面不出面）——
export { forkInSession, type ForkBranchMarkerPayload, type ForkBranchOutMarkerPayload, type InSessionFork } from './session/fork.ts'
// —— 1.27.0（Q-D1 第二步 / D-QD1-1~8）：PTC 子链与 REPL（acorn 绑定复制 D-22 例外；inspect-only 仅 REPL）——
export { createPtcRepl, bindReplToTool, type PtcReplHandle, type PtcReplResult, type PtcReplOpts } from './ptc/repl.ts'
export { PTC_FAILURE_KINDS, type PtcFailureKind } from './ptc/runCode.ts'
export { pendingSteerTurns, type PendingSteerTurn } from './session/steer.ts'
// —— 1.15.1（K-STEER-1 桌面消费面缺口）：恢复层出面（resume 补记 interrupted = R-8 语义）——
export { recoverInterrupted, type RecoveryReport } from './loop/recover.ts'
// —— 1.27.4（S-08 / 2026-12-04 交互复核）：调用代次配对器（投影 / 恢复 / 结算 / 压缩 / 宿主对账面共用）——
export { pairToolCalls, type ToolCallGeneration, type ToolPairing } from './session/toolPairing.ts'
// —— 1.27.6（ZS-2 / 2026-12-08 会话交互借鉴篇 Q-ZS2）：排队消息撤回（唯一写入点——校验 + turn/retract 叙事）——
export { retractQueuedTurn, type TurnRetractPayload } from './session/retract.ts'
// —— 1.31.0（清单 C 组 · Harness² H2-2）：harness 现态只读投影（装配快照 + 六组 harness 面；指纹 = 规范化 JSON sha256；
//    只读、redact、不导提示原文；dumpAssembly / dumpEventGraph 仍内部件不出面）——
export { dumpHarnessSurface, type HarnessSurface, type HarnessSurfaceInput, type HarnessPromptInput, type HarnessToolInput } from './governance/dump.ts'
