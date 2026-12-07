# 基础设施

database.js：better-sqlite3 连接、同步 `client`、回调兼容包装、事务工具、旧表迁移和向量扩展。redis.js：ioredis 连接与就绪状态。logger.js：结构化日志、脱敏、请求上下文和进程桥接。aiClients.js：Embedding / Chat HTTP 边界与响应校验。aliyunSms.js：短信验证码下发边界（+86 号码认证服务 SendSmsVerifyCode、其他区号国际/港澳台短信 SendMessageToGlobe，RPC 签名 1.0，可注入 fetch，测试用 setSmsClientForTesting 替换；用法见 [账号文档](../../modules/accounts/doc/README.md#手机号)）。paths.js：BACKEND_ROOT 与 backendPath，供数据位置固定。

```mermaid
flowchart TD
    Require[require database] --> Path[以 backend 根解析 DB_FILE]
    Path --> Open[打开 SQLite / busy_timeout / WAL]
    Open --> Vec[尝试加载 sqlite-vec 并记录可用状态]
    Init[监听前 init] --> Legacy[兼容旧 User ID 与基础表列]
    Legacy --> Domain[调用评分 / 偏好 / 日记 / Bot / 定位 schema]
    Domain --> Seed[加载 backend/seeds/categories.json]
    SQL[业务 SQL] --> Wrapper[同步 SQL client 或旧接口]
    Wrapper --> Slow{慢查询或失败?}
    Slow -->|是| Log[结构化日志与脱敏]
    AI[AI 请求] --> Timeout[超时 / HTTP 状态 / JSON 与维度校验]
    Timeout --> Result[返回有效结构或抛可处理错误]
    Redis[Redis 客户端] --> Ready[重连与 isReady]
    Ready --> Consumer[认证层决定故障降级]
```

| 当前选型 | 替代与维护判断 |
| --- | --- |
| 同步 SQLite 与 store | 连接复用语句；服务通过 `client.read` / `client.write` 管理事务；旧回调接口仍可用 |
| 可选向量扩展 | 扩展不可用时由消费者降级，基本 CRUD 不能依赖 AI 可用 |
| 单一 backendPath | 比各层 __dirname 推算更稳定；UPLOADS_DIR 已有 cwd 语义不改 |
| 可注入/可替换 HTTP 边界 | 用本机替身验证失败与重试，不用真实模型当回归依赖 |

## 同步 SQL client

`sqlClient.js` 的 `clientFor(raw)` 为每个 SQLite 连接提供同一个根 client。`one` 查一行，`all` 查多行，`run` 返回受影响行数，`insert` 返回数字 id 或 `null`（实际未插入）。`each(sql, params, fn)` 逐行调用 `fn`，回调耗时不计入查询耗时。参数可以省略，也可以用位置参数数组或具名参数对象。语句缓存按 SQL 文本查找，最多保留 256 条，满时淘汰最早加入的语句。`each` 使用独立语句。慢查询和失败日志都省略绑定参数，约束错误原样抛出。

`write` 开 IMMEDIATE 事务，`read` 开 DEFERRED 事务，嵌套事务使用 savepoint。回调同步执行，抛错或返回 Promise 会回滚。回调把当前 `tx` 传给所有 store，事务结束后该 `tx` 失效，`read` 的 `tx` 不能再开 `write`。误用根 client 或外层 `tx` 默认抛错。服务启动时显式切换为警告模式，同一条 SQL 只告警一次并记录调用栈。旧代码用 `db._raw.transaction` 开的事务允许使用根 client。

已有自动化包括 `test:sql-client`、`test:migration`、`test:transactions`、`test:ai-clients`、`test:logging`、`test:phone-verification` 和 `test:structure`。重要案例：旧库重复 init 不重复迁移；失败事务完整回滚；模型异常/空文本/错误维度被拒；日志不含凭证、带客户端源端口且保留期不低于六个月；资源路径不随 cwd 改变。详细日志用法保留在 [LOGGING.md](LOGGING.md)。

SQLite 在线快照、独立私有 OSS、Windows 每 6 小时备份任务及隔离恢复演练见 [DATABASE_BACKUP.md](DATABASE_BACKUP.md)。`test:backup` 使用临时数据库和 OSS 替身覆盖备份流程；真实云端权限、30 天生命周期和正式恢复需要部署环境验证。

database.js 尚包含较长的基础表迁移，模块化目录不代表已经拆完所有大文件。待办 INF-01 / INF-02 / INF-03 见 [清单](../../doc/HISTORY_AND_TODO.md)。
