# 双人聊天游戏插件 v1（独立、默认关闭）
本次改造不迁移或重写内置猜画、五子棋，不部署。旧客户端也不必识别插件邀请：新宿主请求目录会登记能力七天，未登记的好友不能收到新邀请。邀请记录在扩展对局表；push 仅唤醒刷新，真正的局面以服务端快照为准。

## 玩家与游戏作者
清单引用受信任的服务端玩法适配器，不执行压缩包中的后端脚本。注册适配器提供 validate / open / start / project / action / expire / previewReady。公共协议包含房间、两名参与者、revision 和每人自己的 gameState。turnSeat、deadlineAt、result 可以为空；保密选择只由 project 提供当前玩家有权看到的字段。
- `connect-n@1`（turn-based）：落子/认输、交替回合、服务端胜负、连接恢复后按服务器时钟处理超时。
- `shared-care@1`（shared-care）：双方同一插件只有一个持久世界，配置物种 tree/flower/pet、growthTarget 2–200、cooldownSeconds 5–86400。可随时回来护理，不要求轮流、没有超时、没有输赢。care 或给树/花 water 均提交空对象；个人冷却独立。成长=累计有效护理+最多等于护理次数的存活天数奖励，不靠定时器。成熟后还能继续护理。
- ZIP：根目录 manifest.json，入口 HTML，静态 JS/CSS、图片/音频；不超过压缩 20 MiB、解开 60 MiB、单个文件 8 MiB、500 项。禁止目录越界、链接、大小写重名、不支持的文件类型或服务端规则。新规则由维护者在后端审核注册，与用户上传的静态包完全分离。

## 接口
玩家和后台都沿用桌宠会话；后台另查当前账号与权限，没有额外登录。/api/pets/game-plugins 下提供 catalog?hostApi=1、invites、invites/:id/accept、rooms（可按 peerId 和 cursor）、rooms/:id、rooms/:id/actions、history。不是成员不能获取快照；仅当前好友可接收/读取。请生成 UUID 作为 requestId/actionId。重复提交返回最新允许快照，不再执行动作；409 需先同步，不自动重放过期操作。
管理 /api/admin/pet-game-plugins（现有桌宠会话且有小游戏管理权限）：GET versions；POST imports（application/zip，原始字节）；POST :id/:version/preview；GET :id/:version/preview/:token；POST :id/:version/preview/:token/actions；POST :id/:version/publish（可切回已验收的旧版）；POST :id/unpublish。草稿可直接发布。预览可选，previewed 仅记录试玩进度，发布时仍检查归档与入口。预览有效 10 分钟、不触发玩家通知；锁定已发布版本资源，新房用当前版本，旧世界/旧局不改版本。普通下架不破坏旧局。菜单无新游戏时仍支持既有内置游戏。

桌宠官网后台沿用 `POST /api/pets/auth/login`、`GET /api/pets/auth/session` 与 `POST /api/pets/auth/logout`，管理接口接受同一个 `Authorization: Bearer pets_…`：原账号服务每次实时核验桌宠产品资格，Pets 再按会话返回的用户 ID 查找权威账号。只允许当前用户名为 `xiajq` 的已启用账号，并须具备 `admin-plus` 或现有角色和菜单同授的 `admin.pet-game-plugins.manage`。仅限制小游戏后台，不改变一般桌宠账号的登录与使用。官网只代理这些现有登录/会话路径和新的插件管理路径；不需要 CORS、不转发给旧管理接口、不新增登录，也不信任浏览器传来的权限。官网预览时独立资源服务的 `PETS_GAME_PLUGIN_ADMIN_ORIGIN` 指向 `https://pets.giovan.cn`。

## 使用原 Homepage 上传位置
管理上传仍走原有 Pets 游戏管理 API，不走 Homepage 的通用公开上传接口。Pets 完整校验后，仅将原始 ZIP 以内容哈希发布到 **Homepage 已有 uploads 根下的保留目录** `.pet-game-plugins/`；不创建另一个上传服务、卷或面向用户的目录，不解压散落 HTML/JS，不写原相册或文件。MongoDB 保留版本、验证过的条目名/大小、目录和对局等元数据，不再保存解压后的文件字节。

上线前，从**正在运行**的 Homepage 容器确认 `/app/uploads` 对应的宿主目录（不可仅用仓库默认值猜测）。在该目录下由维护者准备保留目录、设置写入与读取身份及组权限，然后用 `compose.game-plugins.example.yml` 仅为 Pets 业务容器挂载同一个保留目录。将 `PETS_HOMEPAGE_UPLOAD_ROOT` 设为确认的 Homepage uploads 根，通过覆盖文件设置容器的 `PETS_GAME_PLUGIN_ARCHIVE_DIR`。该可选挂载不会随常规部署自动启用；已有 Pets 素材目录保持不变。使用专用读者启动静态服务时，把 `PETS_GAME_PLUGIN_ARCHIVE_DIR` 指向同一目录并以只读方式挂载；不要把它配置成站点公开根、另一块卷或以 HTTP 代理公开 ZIP。目录或权限不对时不得启用。

Homepage 的 `/uploads` 代理沿用 koa-static 的隐藏路径拒绝，保留目录无需改 Homepage；部署前须确认没有额外直出的 proxy/alias 并逐条验证普通旧文件仍 200、保留 ZIP GET/HEAD 均 404，不能仅依靠哈希文件名保密。静态资源读取器只按有效预览或曾发布的版本查元数据，验证原 ZIP 大小及内容哈希，只解压指定的登记条目。当前生产插件未启用，没有生产包需要迁移。仅有解压字节而无原包的旧隔离测试草稿不自动迁移；可用原包更换版本号再导入。不得在管理界面或失败重试自动删除原包，因为历史已发布版本仍可能引用。

## 上线前置（此处是说明，不是自动发布）
1. 玩家 API 仍默认 `PETS_GAME_PLUGINS_ENABLED=0`，不会注册玩家扩展接口；用隔离开发环境验收时才显式设置 1，并使用现有业务/测试身份与归档挂载。管理始终由已有桌宠后台权限和挂载保护，不受此玩家开关影响。旧消息模型/格式、旧数据库表无回填操作。
2. 如需独立 HTTPS 静态托管，使用与主站不同的可注册域并配置 `GIOVAN_GAME_PLUGIN_ASSET_ORIGIN`；不接受 giovan.cn 子域、带路径、用户信息、查询和非 HTTPS。不要向静态代理转发 Cookie/Authorization，静态服务不能返回 Set-Cookie。未配置该来源时，已开启玩家功能的后端明确返回 `assetTransport: "bundle"`，使用仅限已授权桌宠用户的惰性 JSON 附件，而不是在 API 域上直接运行 HTML/JS。档案资源读取支持当前上架版 `GET /api/pets/game-plugins/games/:id/:version/bundle` 和仅当前好友参与者可读的对局锁定版 `GET /api/pets/game-plugins/rooms/:id/bundle`；不会向播放器交出登录令牌或管理员预览令牌。与后台惰性包相同，限 15 MiB 解码、250 条目；宿主应使用不带 same-origin 权限的隔离渲染。仅浏览目录可用 `GET /api/pets/game-plugins/catalog?hostApi=1&browse=1`，不登记可收邀请能力。
3. 独立进程 `node src/services/gamePlugins/staticServer.js`，仅监听回环的 `PETS_GAME_PLUGIN_ASSET_PORT`，要求 `PETS_GAME_PLUGIN_ASSET_MONGO_URI` 的账号只读 `pet_plugin_v1_versions` 与 `pet_plugin_v1_previews`、并只读挂载现有 uploads 保留目录；专用 TLS 代理保留专用 Host；后台预览还需配置确切 HTTPS 的 `PETS_GAME_PLUGIN_ADMIN_ORIGIN`。不要在登录站点挂载此资源处理程序。它只接受 GET/HEAD，资源有 nosniff、无外部连接的 CSP、无凭据跨域读取，绝不提供业务 API。双端宿主也必须维持无原生权限的隔离 iframe。预览令牌不进访问日志；外部代理也需关闭/遮蔽预览路径的访问日志。
4. 业务写入须只增加 pet_plugin_v1_* 版本、目录、房间等集合及索引权限，文件写入限现有 uploads 保留目录。实际开关前，分别用预发两台真机和两名测试用户验证好友邀请、长期养树、完整对战、升级回滚，另测 0.2.29 两个内置游戏。未满足不要启用，未配置独立域也不要尝试向所有客户端分发。
5. 紧急停用可同时关闭宿主、API/Gateway 开关并撤掉专用静态入口；本版普通下架不等于安全封禁，**没有单个版本紧急撤销功能**。没有外部资源服务可用性探针：建议发布前自行检查预览加载与真机隔离效果。

## 检查
`node --test test/game-plugins.test.js` 提供规则和默认开关检查。指定 `PET_PLUGIN_TEST_MONGOD` 为本机 mongod 二进制即可跑 API、数据库和共享目录回归（新建独立临时数据库和 uploads 目录，绑定回环，结束销毁）；可选 `PET_PLUGIN_TEST_KIT_DIR` 指向桌宠开发包工具目录来打包并验证两份真实静态示例、`PET_PLUGIN_TEST_HOMEPAGE_SERVER` 指向已安装依赖的 Homepage server 目录以使用其真实静态中间件验证旧公开文件和私有原包。缺少相关参数时报告对应项未测，不等于通过。

## 双人经营与制作

将 `profiles/farm-example.json` 的 `mode` 和 `rules` 放入自己的完整清单，使用新游戏 ID。此配置片段需配合自己编写的游戏界面。两人共用一个长期存档，旧世界继续使用原版。无需回合或胜负，双方都可以操作。

- `mode` 为 `cooperative`，模板为 `resources@1`。清单最多 16 KiB。资源和动作各 1–32 项，名称以小写英文字母开头，仅含英文字母、数字、下划线，最长 32 位，禁用 constructor、prototype。
- 每项资源声明 scope（shared 或 personal）、整数 max（1–1000000）和 initial（0 至 max）。动作声明个人独立冷却 cooldownSeconds（整数 0–86400）和非空 changes。每个变化是已声明资源的非零整数增量，绝对值不超过该资源上限。任意一项不足或超限，整步取消。
- 通过 SDK 提交动作名和空 payload，例如 `{actionId: crypto.randomUUID(), expectedRevision: room.revision, type: 'bake', payload: {}}`。读取 gameState.shared、gameState.personal 和 gameState.readyAt（本人的各动作下次可用时间，Unix 毫秒，未使用时无对应键）。以服务器快照为准。版本冲突时刷新后由玩家重新确认。
- 本地工具可校验清单，随附双窗模拟器只演示原有两个游戏。使用已更新的后台预览，座位 0 收获 harvest 后共享粮食从 1 变 3，座位 1 烘焙 bake 后剩 1，只有座位 1 的面包变成 1。预览可选，发布不要求完成上述操作。
