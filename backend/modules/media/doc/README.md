# 图片存储

入口：`routes/upload.js`（`/upload`，认证由 index.js 挂载）、services/imageStorage.js、imageUrls.js。地点图片保存为公开 URL。账号头像使用 `imageStorage.js` 的 OSS 存储，并通过 [账号头像迁移](../../accounts/doc/README.md#头像) 处理旧 BLOB。日记私图仍由 journeys 管理。分享缩略图生成逻辑在 places/placeCard。

```mermaid
flowchart TD
    Upload[已认证 multipart 上传] --> Limit[multer 限制 20MB]
    Limit --> Sniff[sharp 按真实内容识别 jpg/png/webp/gif]
    Sniff --> Valid{格式有效?}
    Valid -->|否| Reject[拒绝 不按客户端扩展名放行]
    Valid -->|是| Privacy[prepareImage 清理 Exif/XMP/IPTC 等隐私信息]
    Privacy --> Orientation{需要方向纠正或重编码?}
    Orientation -->|是| Encode[解码并保存正确方向的图片]
    Orientation -->|否| Preserve[允许的 JPEG 路径保留像素编码]
    Encode --> Mode{IMAGE_STORAGE}
    Preserve --> Mode
    Mode -->|本地| Local[写 backend/uploads 唯一文件名]
    Mode -->|oss| OSS[写配置的 OSS_PREFIX]
    Local --> URL[返回本地或自有域名 URL]
    OSS --> URL
    Legacy[读取历史 uploads URL] --> Exists{本地存在?}
    Exists -->|是| Static[immutable 静态响应]
    Exists -->|否| Redirect[OSS 模式且路径安全时 302]
```

| 选择 | 当前实现 | 对照与约束 |
| --- | --- | --- |
| 格式判断 | 内容嗅探，不信任文件名 | 仅扩展名检查不能保证浏览器可显示 |
| 隐私与质量 | 能移除段信息时不重编码，需转向时重编码 | 全部压缩会重复损失画质；全部原样保存会带出元数据 |
| 存储 | local/OSS 适配、自有域名与限定前缀 | 直接把厂商默认域名写库会绑定部署地址；共享 bucket 不能越过本站前缀 |
| 历史迁移 | 预演、备份、显式 apply、幂等 | 启动时自动重写历史数据不便审核与回滚 |

维护命令见 [运维目录](../../../scripts/doc/README.md)，案例见 [TEST_CASES.md](TEST_CASES.md)。历史 `2eadd01`、`d285076`；待办 MED-01 见 [清单](../../../doc/HISTORY_AND_TODO.md)。

## 违规检测与上传者

地点图片、头像及聚餐相册照片上传成功后写 `ImageUpload`，包括对象键、住民 UUID、请求编号和写入字节数。注销后可用 UUID 追溯，记录里没有 IP。本地上传使用 `local/` 键。历史 OSS 引用里的旧域名和 `/uploads/` 路径按相同 OSS 对象键处理。打卡照片、反馈截图和日记图片沿用各自的 SQLite 存储。

聚餐相册照片以 `dinner` 种类记录，放在 `food/dinners/`（自定义 OSS 前缀时为该前缀下的 `dinners/`）或本地 `uploads/dinners/`。纪念卡可选最多四张相册照片作为背景，无有效选择时使用公开关联地点的最多四张本站门面照。背景复用已有图片，由后端按序号读取并转为 JPEG，供已授权的住民在画布中使用。通用删除只处理本站地址，删除本地文件或 OSS 对象，尽力请求 ESA 刷新原图与缩略图。聚餐图片使用 `no-store`，删除和刷新失败会记录日志。

1. 配好 OSS 图片存储，按 `.env.example` 给 RAM 授权。隔离目录 `OSS_QUARANTINE_PREFIX` 默认 `food-removed/`，与业务前缀 `food/` 分开。
2. 进入阿里云「内容安全 → OSS 违规检测 2.0 → 消息通知」，添加 `https://www.dinnerparty.cc/backend/internal/oss-moderation/<token>`。生成 URL 安全的 `OSS_MODERATION_CALLBACK_TOKEN` 并填入路径，复制控制台 Seed 到 `OSS_MODERATION_SEED`，填入 `OSS_MODERATION_ACCOUNT_UID`（主账号 UID）。消息选择仅推送有风险的结果。
3. 在增量任务和存量任务中选择图片检测，将对象范围限定为 `food/` 并排除隔离目录。关闭自动冻结，管理员在后台人工处理。使用自定义 `OSS_PREFIX` 的部署填写对应目录。
4. 先用控制台测试推送验 checksum。`OSS_MODERATION_CHECKSUM=sha256` 直接对 `UID + Seed + content` 求摘要。若控制台样本使用 HMAC，将配置切换为 `hmac-sha256`，使用 Seed 作密钥，仍对同一字符串计算。使用预期 Bucket 和前缀的样本核对管理端已接收，再启动存量扫描。[增量检测与回调](https://help.aliyun.com/en/document_detail/2804490.html)
5. 上线验收时在已配置 ESA 的环境先预览 `npm run esa:purge -- --url <公开图片地址>`，再加 `--send` 发送并核对任务和带查询参数的缩略图。`purged` 表示 ESA 已接收刷新任务，以 `cdn_task_id` 查询处理结果。代码先发 `Type=ignoreparams`（接口取值表里的全小写写法，驼峰的 `ignoreParams` 会返回 `InvalidType`）的忽略参数刷新，`Content` 是单个 JSON 字符串查询参数。站点套餐没有忽略参数刷新的额度时接口返回 `QuotaExceeded`（本站的 ESA 站点就是这样），这时改用 `Type=file` 按 URL 刷新：原图加上 `services/imageCdnVariants.js` 列出的缩略图地址（前端 `buildImageThumbnailUrl` 的各个宽度和分享页卡片图）。前端新增缩略图宽度时要加进这个清单，`test:image-moderation` 会对照前端代码检查。[接口参考](https://www.alibabacloud.com/help/zh/edge-security-acceleration/esa/api-esa-2024-09-10-purgecaches)

回调保存原始 `content`，按阿里云请求编号或内容摘要去重。每个对象归并成一项标记。管理员移除时在事务中清理业务引用。地点图片和头像复制到私有隔离目录后删除原对象，聚餐图片直接删除。聚餐引用返回活动 ID、标题、照片编号和 `field: 'photo'`，移除时删除对应照片行，纪念卡读取时自动跳过该照片，审计附上 `dinner_ids`。删除原对象后请求 ESA 刷新，对象操作或刷新失败时可重试移除。管理员缩略图使用带签名的 OSS 读取。[ESA 缓存排查](https://www.alibabacloud.com/help/en/edge-security-acceleration/esa/user-guide/the-resources-accessed-after-using-the-esa-refresh-warm-up-function-are-not-updated)

历史归属可通过 `npm run images:uploaders` 预览。实时上传、当前头像和唯一命中的请求日志查到的住民显示为已确认，修订、申请和创建者记录显示为线索。
