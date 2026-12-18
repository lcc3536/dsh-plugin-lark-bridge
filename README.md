# dsh-plugin-lark-bridge

[![npm](https://img.shields.io/npm/v/dsh-plugin-lark-bridge?logo=npm&label=npm)](https://www.npmjs.com/package/dsh-plugin-lark-bridge)

借助 lark-cli，让 DSH 以飞书机器人身份和你私聊对话。

## 使用

1. 安装或升级 lark-cli：

   ```sh
   npm install -g @larksuite/cli@latest
   ```

2. 配置机器人身份：

   ```sh
   lark-cli config init
   ```

3. 登录授权用户：

   ```sh
   lark-cli auth login --scope auth:user.id:read
   ```

4. 在「用飞书和DSH对话」的配置页选择工作区。
5. 在飞书私聊机器人，与 DSH 对话。

## 关于调度会话

本插件提供 `SA-调度会话` 预设，用于派发与统一管理任务会话。

每个 Worker 使用独立话题。新建时若未指定来源消息，主聊天中的首张派单回执就是话题入口。已被活跃 Worker 占用的消息无法用于新建任务。

桥接会话默认使用 `SA-调度会话` 预设，如果希望使用会话调度能力，请勿改此配置。
