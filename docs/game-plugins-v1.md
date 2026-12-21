# 双人聊天游戏插件 v1（独立、默认关闭）
本次改造不迁移或重写内置猜画、五子棋，不部署。旧客户端也不必识别插件邀请：新宿主请求目录会登记能力七天，未登记的好友不能收到新邀请。邀请记录在扩展对局表；push 仅唤醒刷新，真正的局面以服务端快照为准。

## 玩家与游戏作者
清单引用受信任的服务端玩法适配器，不执行压缩包中的后端脚本。注册适配器提供 validate / open / start / project / action / expire / previewReady。公共协议包含房间、两名参与者、revision 和每人自己的 gameState。turnSeat、deadlineAt、result 可以为空；保密选择只由 project 提供当前玩家有权看到的字段。
- `connect-n@1`（turn-based）：落子/认输、交替回合、服务端胜负、连接恢复后按服务器时钟处理超时。
- `shared-care@1`（shared-care）：双方同一插件只有一个持久世界，配置物种 tree/flower/pet、growthTarget 2–200、cooldownSeconds 5–86400。可随时回来护理，不要求轮流、没有超时、没有输赢。care 或给树/花 water 均提交空对象；个人冷却独立。成长=累计有效护理+最多等于护理次数的存活天数奖励，不靠定时器。成熟后还能继续护理。
- ZIP：根目录 manifest.json，入口 HTML，静态 JS/CSS、图片/音频；不超过压缩 20 MiB、解开 60 MiB、单个文件 8 MiB、500 项。禁止目录越界、链接、大小写重名、不支持的文件类型或服务端规则。新规则由维护者在后端审核注册，与用户上传的静态包完全分离。

## 接口
沿用原来的两套身份（玩家桌宠会话，后台原管理员），没有额外登录。/api/pets/game-plugins 下提供 catalog?hostApi=1、invites、invites/:id/accept、rooms（可按 peerId 和 cursor）、rooms/:id、rooms/:id/actions、history。不是成员不能获取快照；仅当前好友可接收/读取。请生成 UUID 作为 requestId/actionId。重复提交返回最新允许快照，不再执行动作；409 需先同步，不自动重放过期操作。
管理 /api/admin/pet-game-plugins（现有桌宠会话且有小游戏管理权限）：GET versions；POST imports（application/zip，原始字节）；POST :id/:version/preview；GET :id/:version/preview/:token；POST :id/:version/preview/:token/actions；POST :id/:version/publish（可切回已验收的旧版）；POST :id/unpublish。草稿必须先在独立预览房通过玩法验收（四连棋胜/和，养成两个座位都护理过）。预览有效 10 分钟、不触发玩家通知；锁定已发布版本资源，新房用当前版本，旧世界/旧局不改版本。普通下架不破坏旧局。菜单无新游戏时仍支持既有内置游戏。

桌宠官网后台沿用 `POST /api/pets/auth/login`、`GET /api/pets/auth/session` 与 `POST /api/pets/auth/logout`，管理接口接受同一个 `Authorization: Bearer pets_…`：原账号服务每次实时核验桌宠产品资格，Pets 再按会话返回的用户 ID 查找权威账号。只允许当前用户名为 `xiajq` 的已启用账号，并须具备 `admin-plus` 或现有角色和菜单同授的 `admin.pet-game-plugins.manage`。仅限制小游戏后台，不改变一般桌宠账号的登录与使用。官网只代理这些现有登录/会话路径和新的插件管理路径；不需要 CORS、不转发给旧管理接口、不新增登录，也不信任浏览器传来的权限。官网预览时独立资源服务的 `PETS_GAME_PLUGIN_ADMIN_ORIGIN` 指向 `https://pets.giovan.cn`。

## 上线前置（此处是说明，不是自动发布）
1. 业务后端和既有入口新代码默认 PETS_GAME_PLUGINS_ENABLED=0，不注册扩展接口；启用必须显式设置 1。宿主/管理台也要单独打开对应入口。canary 配置只透传此开关和新的资产来源，默认值均不启用。旧接口、旧消息模型/格式、旧数据库表无回填操作。
2. 准备管理员可控、与主站和登录域**不同可注册域**的 HTTPS 静态资源来源，客户端、后台构建和资源服务/业务后端配置同一个 `GIOVAN_GAME_PLUGIN_ASSET_ORIGIN`。不接受 giovan.cn 子域、带路径、用户信息、查询和非 HTTPS。请勿使用有登录 cookie 的域，不要给静态代理转发 Cookie/Authorization，不返回 Set-Cookie；首选仅映射 /game-plugins/。未配置时不得启用，不要用当前 API 源兜底。
3. 独立进程 `node src/services/gamePlugins/staticServer.js`，仅监听回环的 `PETS_GAME_PLUGIN_ASSET_PORT`，要求 `PETS_GAME_PLUGIN_ASSET_MONGO_URI` 使用只可读 pet_plugin_v1_assets、versions、previews 的账号；专用 TLS 代理保留专用 Host；后台预览还需配置确切 HTTPS 的 `PETS_GAME_PLUGIN_ADMIN_ORIGIN`。不要在登录站点挂载此资源处理程序。它只接受 GET/HEAD，资源有 nosniff、无外部连接的 CSP、无凭据跨域读取，绝不提供业务 API。双端宿主也必须维持无原生权限的隔离 iframe。预览令牌不进访问日志；外部代理也需关闭/遮蔽预览路径的访问日志。
4. 业务写入须只增加 pet_plugin_v1_* 资源、版本、目录、房间等集合及索引权限。实际开关前，分别用预发两台真机和两名测试用户验证好友邀请、长期养树、完整对战、升级回滚，另测 0.2.29 两个内置游戏。未满足不要启用，未配置独立域也不要尝试向所有客户端分发。
5. 紧急停用可同时关闭宿主、API/Gateway 开关并撤掉专用静态入口；本版普通下架不等于安全封禁，**没有单个版本紧急撤销功能**。没有外部资源服务可用性探针：发布审批仍需实际预览加载成功；服务端规则预览通过不能取代浏览器隔离/真机验收。

## 检查
`node --test test/game-plugins.test.js` 提供规则和默认开关检查。指定 `PET_PLUGIN_TEST_MONGOD` 为本机 mongod 二进制即可跑 API/数据库回归（新建独立临时数据库，绑定回环，结束销毁），可选 `PET_PLUGIN_TEST_KIT_DIR` 指向桌宠开发包工具目录来打包并验证两份真实静态示例。未提供二进制时报告跳过真库项，不等于通过。
