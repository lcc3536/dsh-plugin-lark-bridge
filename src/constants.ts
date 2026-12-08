/** 共享常量：插件标识、默认值、工具名与状态目录。 */

/** 插件标识，与包名、cordis.patch.yml 的 id 一致。 */
export const PLUGIN_LABEL = 'dsh-plugin-lark-bridge';

/** 工具名。 */
export const NOTIFY_TOOL_NAME = 'lark_notify';

/** 桥接会话的固定标题。 */
export const SESSION_TITLE = '飞书桥接会话';

/** 状态目录名，位于 DSH home 下。 */
export const STATE_DIR = 'lark-bridge';

/** 状态文件名。 */
export const STATE_FILE = 'state.json';

/** 已发送卡片索引文件名。 */
export const CARD_INDEX_FILE = 'card-index.json';

/** 去重窗口最多保留的消息条数。 */
export const SEEN_LIMIT = 500;

/** 卡片本地索引最多保留的消息条数。 */
export const CARD_INDEX_LIMIT = 500;

/** 单条飞书文本消息的最大字符数。 */
export const MAX_MESSAGE_CHARS = 15_000;

/** mode: 'auto' 下维持轻量气泡文本的最大字符数。 */
export const AUTO_CARD_MAX_TEXT_CHARS = 400;

/** mode: 'auto' 下维持轻量气泡文本的最大非空行数。 */
export const AUTO_CARD_MAX_TEXT_LINES = 8;

/** 引用正文最多保留的字符数。 */
export const QUOTE_MAX_CHARS = 500;

/** 读取被引消息单次调用的超时毫秒数。 */
export const QUOTE_TIMEOUT_MS = 8_000;

/** 飞书消息按 createdAt 相邻间隔合并/延续同一 turn 的业务窗口毫秒数。 */
export const MESSAGE_MERGE_WINDOW_MS = 3_000;

/** 本机定时器的飞书网络推送宽限毫秒数。 */
export const MESSAGE_WINDOW_GRACE_MS = 500;

/** 注入前的本机等待毫秒数（3s 合并窗口 + 0.5s 网络宽限）。 */
export const MESSAGE_WINDOW_MS = MESSAGE_MERGE_WINDOW_MS + MESSAGE_WINDOW_GRACE_MS;

/** 监听重启的初始与最大退避。 */
export const RESTART_MIN_MS = 2_000;
export const RESTART_MAX_MS = 60_000;
