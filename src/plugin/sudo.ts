import { Plugin } from "@utils/pluginBase";
import { getPrefixes } from "@utils/prefixes";
import { SudoDB } from "@utils/sudoDB";
import { safeGetReplyMessage } from "@utils/safeGetMessages";
import { thtml as html } from "@mtcute/html-parser";
import { htmlEscape } from "@utils/htmlEscape";
import { logger } from "@utils/logger";
import { sleep } from "@utils/asyncHelpers";
import type { MessageContext } from "@mtcute/dispatcher";
import {
  dealCommandPluginWithMessage,
  getCommandFromMessage,
} from "@utils/pluginManager";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

// 缓存下用户设置的 sudo 前缀，减少频繁 IO
const envPrefixes =
  process.env.TB_SUDO_PREFIX?.split(/\s+/g).filter((p) => p.length > 0) || [];

// 简单缓存 sudo 用户 ID，减少频繁 IO
let sudoCache = { ids: [] as number[], cids: [] as number[], ts: 0 };
const SUDO_CACHE_TTL = 10_000; // 10s

function withSudoDB<T>(fn: (db: SudoDB) => T): T {
  const db = new SudoDB();
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function refreshSudoCache() {
  sudoCache.ids = withSudoDB((db) => db.ls().map((u) => u.uid));
  sudoCache.cids = withSudoDB((db) => db.lsChats().map((u) => u.id));
  sudoCache.ts = Date.now();
}
function getSudoIds() {
  if (Date.now() - sudoCache.ts > SUDO_CACHE_TTL) refreshSudoCache();
  return sudoCache.ids;
}
function getSudoCids() {
  if (Date.now() - sudoCache.ts > SUDO_CACHE_TTL) refreshSudoCache();
  return sudoCache.cids;
}

interface DisplayEntity {
  id?: number;
  title?: string;
  firstName?: string;
  lastName?: string;
  username?: string | null;
  type?: string;
}

function buildDisplay(
  id: number,
  entity: DisplayEntity | null | undefined,
  isUser: boolean,
  mention?: boolean,
) {
  const parts: string[] = [];
  if (entity?.title) parts.push(htmlEscape(entity.title));
  if (entity?.firstName) parts.push(htmlEscape(entity.firstName));
  if (entity?.lastName) parts.push(htmlEscape(entity.lastName));
  if (entity?.username)
    parts.push(
      mention ? `@${htmlEscape(entity.username)}` : `<code>@${htmlEscape(entity.username)}</code>`,
    );
  parts.push(
    isUser
      ? `<a href="tg://user?id=${id}">${id}</a>`
      : `<a href="https://t.me/c/${id}">${id}</a>`,
  );
  return parts.join(" ").trim();
}

async function handleAddDel(
  msg: MessageContext,
  target: string,
  action: "add" | "del",
) {
  let entity: DisplayEntity | null | undefined;
  let uid: number | undefined;
  let display: string = "";
  if (target) {
    try {
      entity = await msg.client?.getChat(target);
      uid = entity?.id;
      if (!uid) {
        await msg.edit({ text: "无法获取用户 ID" });
        return;
      }
      uid = Number(uid);
      display = buildDisplay(uid, entity, entity?.type === "user");
    } catch (e: unknown) {
      await msg.edit({ text: "无法获取用户信息" });
      return;
    }
  } else {
    if (!msg.replyToMessage) {
      await msg.edit({ text: "请回复目标用户的消息或带上 uid/@username" });
      return;
    }
    const reply = await safeGetReplyMessage(msg);
    if (!reply) {
      await msg.edit({ text: "无法获取回复消息" });
      return;
    }
    uid = reply.sender?.id;
    if (!uid) {
      await msg.edit({ text: "无法获取用户 ID" });
      return;
    }
    try {
      entity = await msg.client?.getChat(uid);
    } catch (e: unknown) {
      logger.error("[sudo] operation failed:", e);
    }
    display = buildDisplay(uid, entity, reply.sender?.type === "user");
  }

  withSudoDB((db) => {
    if (action === "add") db.add(uid, display);
    else db.del(uid);
  });
  sudoCache.ts = 0; // 失效缓存

  await msg.edit({
    text: html`已${action === "add" ? "添加" : "删除"}: ${display}`,
  });
  await sleep(2000);
  await msg.delete();
}

async function handleList(msg: MessageContext) {
  const users = withSudoDB((db) => db.ls());
  if (users.length === 0) {
    await msg.edit({ text: "当前没有任何用户" });
    return;
  }
  await msg.edit({
    text: html`当前用户列表：\n\n
${users.map((u) => "- " + u.username).join("\n")}`,
  });
}
async function handleChatAddDel(
  msg: MessageContext,
  target: string | undefined,
  action: "add" | "del",
) {
  let entity: DisplayEntity | null | undefined;
  let cid: number | undefined;
  let display: string = "";
  if (target) {
    try {
      entity = await msg.client?.getChat(target);
      cid = entity?.id;
      if (!cid) {
        await msg.edit({ text: "无法获取对话 ID" });
        return;
      }
      cid = Number(cid);
      display = buildDisplay(cid, entity, entity?.type === "user");
    } catch (e: unknown) {
      await msg.edit({ text: "无法获取对话信息" });
      return;
    }
  } else {
    cid = msg.chat.id;
    if (!cid) {
      await msg.edit({ text: "无法获取对话 ID" });
      return;
    }
    try {
      entity = await msg.client?.getChat(cid);
    } catch (e: unknown) {
      logger.error("[sudo] operation failed:", e);
    }
    display = buildDisplay(cid, entity, msg.chat?.type === "user");
  }

  withSudoDB((db) => {
    if (action === "add") db.addChat(cid, display);
    else db.delChat(cid);
  });
  sudoCache.ts = 0; // 失效缓存

  await msg.edit({
    text: html`已${action === "add" ? "添加" : "删除"}: ${display}`,
  });
  await sleep(2000);
  await msg.delete();
}
async function handleChatList(msg: MessageContext) {
  const chats = withSudoDB((db) => db.lsChats());
  if (chats.length === 0) {
    await msg.edit({ text: "⚠️ 未设置对话白名单, 所有对话中均可使用" });
    return;
  }
  await msg.edit({
    text: html`对话白名单列表：\n\n
${chats.map((c) => "- " + c.name).join("\n")}`,
  });
}
class sudoPlugin extends Plugin {
  cleanup(): void {
    // 真实资源清理：清空模块级 sudo 运行时缓存。
    sudoCache.ids = [];
    sudoCache.cids = [];
    sudoCache.ts = 0;
  }

  description: () => string = () => {
    let text = `赋予其他用户使用 bot 权限\n<code>${mainPrefix}sudo add (回复目标用户的消息或带上 uid/@username)</code> - 添加用户\n<code>${mainPrefix}sudo del (回复目标用户的消息或带上 uid/@username)</code> - 删除用户\n<code>${mainPrefix}sudo ls</code> - 列出所有用户\n\n⚠️ 若未设置对话白名单, 所有对话中均可使用\n<code>${mainPrefix}sudo chat add (在当前对话中使用 或带上 id/@name)</code> - 添加对话到白名单\n<code>${mainPrefix}sudo chat del (在当前对话中使用 或带上 id/@name)</code> - 从白名单删除对话\n<code>${mainPrefix}sudo chat ls/list</code> - 列出对话白名单`;
    if (envPrefixes.length > 0) {
      text += `\n\n‼️当前 sudo 前缀：${envPrefixes
        .map((p) => `<code>${p}</code>`)
        .join(" ")}`;
    }
    return text;
  };
  cmdHandlers: Record<string, (msg: MessageContext, trigger?: MessageContext) => Promise<void>> = {
    sudo: async (msg) => {
      const parts = msg.text.trim().split(/\s+/);
      let command = parts[1];
      if (command === "chat") {
        let subCommand = parts[2];
        if (subCommand === "add" || subCommand === "del") {
          await handleChatAddDel(msg, parts[3], subCommand);
          return;
        }
        if (subCommand === "ls" || subCommand === "list") {
          await handleChatList(msg);
          return;
        }
      }
      let target = parts[2];
      if (command === "add" || command === "del") {
        await handleAddDel(msg, target, command);
        return;
      }
      if (command === "ls" || command === "list") {
        await handleList(msg);
        return;
      }
      await msg.edit({
        text: html`未知命令, `,
      });
    },
  };

  listenMessageHandler?: (msg: MessageContext, options?: { isEdited?: boolean }) => Promise<void> =
    async (msg) => {
      if (msg.forward) return;
      const uid = msg.sender?.id;
      const cid = msg.chat.id;
      if (!uid || !cid) return;
      if (!getSudoIds().includes(uid)) return;
      const cids = getSudoCids();
      if (cids.length > 0 && !cids.includes(cid)) return;
      const cmd = getCommandFromMessage(msg, envPrefixes);
      if (!cmd) return;
      const replyInfo = msg.replyToMessage;
      const replyTo =
        replyInfo?.isForumTopic
          ? replyInfo.threadId
          : replyInfo?.id;
      const sudoMsg = await msg.client?.sendText(
        msg.chat.id,
        msg.text,
        replyTo ? { replyTo } : undefined,
      );
      if (sudoMsg)
        await dealCommandPluginWithMessage({
          cmd,
          msg: sudoMsg as MessageContext,
          trigger: msg,
          isEdited: false,
        });
    };
}
const plugin = new sudoPlugin();

export default plugin;