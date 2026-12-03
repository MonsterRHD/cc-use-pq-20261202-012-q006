# 农场遥测可信接收与审计

采集端按预约观测试段回传合成观测帧。中心核对采集端登记、材料代次、时段、序号和观测量范围。同一采集流的乱序帧暂存，只有连续确认后才进入可供报告使用的观测表。发现合法签章下的冲突时，该时段停止新增确认。错过截止的待收帧保留拒收依据。本项目用于安全接收和审计合成读数。

## 环境与使用

Node.js 22.23.4，使用原生 SQLite、HTTP 和密码库，业务运行无需第三方依赖。

```sh
npm test
npm run build
npm run demo
node src/cli.js help
```

演示启动本机回环 HTTP 服务，通过真实请求提交乱序帧，再补齐、结束观测试段并发布报告。独立验证可追溯到原始帧及报告截面。

管理员使用 `key` 与 `init` 生成私有中心材料和账本，以 `operate` 办理登记。输入为规范 JSON（可由 `src/contract.js` 中 canonical 函数生成）。管理员运行的目录应由本机账号独占，中心材料不得交给采集端。

- `add-plot` 接收 plot、label。 `add-source` 接收 source、plot、label、material（32 字节独立合成登记材料的十六进制表示）。
- `open-assignment` 接收 assignment、source、starts、ends、channels、expected。时间用整数 Unix 秒；预期帧数 1 至 180。支持 air-index、soil-index、light-index 三种合成量，允许范围为 0 至 1000。观测时段是左闭右开，等待补收最长到时段结束后 120 秒。
- 本机 `serve` 仅开放 `POST /intake`，使用规范 JSON 和 HMAC 身份绑定。 `outbox` 根据源登记配置提交，配置含 source、epoch、assignment、material、receiptMaterial。最后一项由管理员执行 `receipt-key` 取得的 Ed25519 公钥。每帧含完整范围、观测时刻、序号及前序包摘要。采集端验证中心回执，只有实际接收状态成立才在本机标记确认。中断后可以重送帧或用 `outbox bind` 导入原帧的合法确认。
- `lane`、`packets`、`observations`、`quality`、`monitor` 和 `diagnose` 提供管理端发现缺失与乱序的查询。 `review-anomaly` 保存复核意见，不把曾经冲突的链恢复为可信。
- `preview` 接收 plot、starts、ends。报告必须覆盖完整观测窗，所有预期帧及对应的有效观测量都实际接收，且时段已经封闭。 `publish-report` 使用同样范围和 expectChecksum，报告改变后必须重新预览；已有报告可用 prior 关联。报告撤下或之后状态变化不破坏原有签章事实。
- `historical-report` 按原发布截点重放；`report-bundle` 生成可独立核验的报告及可找到的单帧签章回执。一份离线证明只能证明其给出的证据，离线时不能证明此刻报告未撤下。 `inspect` 独立对照权威记录、接收链与物化观测。 `freeze` 生成私有 SQLite 快照及独立签章清单，`verify-copy` 验证独立快照。

### 分口径披露

同一份已发布报告可面向不同业务组办理不同披露范围与粒度，所有办理过程进入签章账本。

- `add-disclosure-group` 接收 group、label，登记业务组；`close-disclosure-group` 停用并级联收窄其未了结授权。 `disclosure-groups`、`disclosure-grants`、`disclosures` 分别查询业务组、授权与已发出材料。
- `grant-disclosure` 按 group、report 办理授权。粒度 `exact` 只保留跨来源汇总的精确统计（count/sum/min/max）与可用性，不含任何单来源范围、帧证据或回执；粒度 `bucketed` 须附 `bands` 批准区间（从零开始、连续、标签唯一），只给出各统计落入的区间标签和可用性说明，数值超出已批准区间会在发出时拒绝而非静默归并。
- 同一业务组同时持有多个范围的报告时，系统检查组合后的可披露范围：观测区与时间窗重叠但策略摘要不同的授权进入 `pending` 待核，无法确定时不发出材料；`review-disclosure-grant` 由人工 `confirm` 或 `reject`。不同观测区或同策略的组合直接成立。
- `issue-disclosure` 仅在存在有效（active）授权、报告未撤下且组合检查通过时发出。材料是原始报告在该策略下的确定性派生，经 Ed25519 签章并绑定原报告号、修订、摘要 checksum 与策略摘要，可由 `disclosure-envelope` 取件。
- `revoke-disclosure-grant` 收窄许可后立即停止按原口径取得新材料；已发出的历史材料不删除、不改写，其签章仍可由具备权限的复核方核验。在线 `verify-disclosure` 会从原始报告重新派生披露文档逐字节比对（证明对应关系，而非仅声明“已脱敏”），并标注授权当前是否仍活跃。
- 离线审核机只需要 `receipt-key` 取得的公钥与披露信封：本机 `verify-disclosure <公钥文件> <披露材料>` 或库函数 `verifyOffline` 即可核验签章、报告锚点、区间一致性，并内置最小证明泄漏自检（低精度材料出现精确读数或单来源证据字段即判无效）。离线同样不能证明报告此刻未撤下。

 
所有读数与标识都是本地合成样本。HTTP 接收面限本机回环，消息签章校验真实性和完整性。采集端 HMAC 材料及中心数据库必须由私有路径保护。报告与账本是独立用途，账本快照含内部数据和登记材料，只提供给系统管理员。
