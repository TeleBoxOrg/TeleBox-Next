import { Plugin, isValidPlugin } from "@utils/pluginBase";
import { loadPlugins } from "@utils/pluginManager";
import {
  createDirectoryInTemp,
  createDirectoryInAssets,
} from "@utils/pathHelpers";
import path from "path";
import fs from "fs";
import axios from "axios";
import { logger } from "@utils/logger";
import { getErrorMessage } from "@utils/errorHelpers";
import { sleep } from "@utils/asyncHelpers";
import type { MtcuteMessageContext, MtcuteFileLocation } from "@utils/mtcuteTypes";

import type { MessageContext } from "@mtcute/dispatcher";

import { safeGetReplyMessage } from "@utils/safeGetMessages";
import { openStore, type Store } from "@utils/lowdbStore";
import { getPrefixes } from "@utils/pluginManager";
import { tryGetCurrentGenerationContext, getGlobalClient } from "@utils/runtimeManager";
import type { Message } from "@mtcute/node";
import { htmlEscape } from "@utils/htmlEscape";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];
const MAX_MESSAGE_LENGTH = 4000;
const PLUGINS_INDEX_URL =
  "https://raw.githubusercontent.com/TeleBoxOrg/TeleBox-Next-Plugins/main/plugins.json";
const CUSTOM_SOURCE_CONFIG_PATH = path.join(
  createDirectoryInAssets("tpm"),
  "source.json"
);
const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 4;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const DEFAULT_HEADERS = {
  "User-Agent": "TeleBox-TPM/1.0",
  Accept: "application/json, text/plain, */*",
};

interface PluginRecord {
  url: string;
  desc?: string;
  _updatedAt: number;
}

type Database = Record<string, PluginRecord>;
type RemotePluginInfo = { url: string; desc?: string };
type RemotePluginsIndex = Record<string, RemotePluginInfo>;

interface CustomSourceConfig {
  url: string;
}

const PLUGIN_PATH = path.join(process.cwd(), "plugins");

class EntityManager {
  private count = 0;
  private readonly LIMIT = 100;
  private readonly IMPORTANT_TAGS = ['blockquote', 'a', 'b', 'i', 'u'];
  
  canAdd(tag: string): boolean {
    if (this.IMPORTANT_TAGS.includes(tag)) {
      return true;
    }
    return this.count < this.LIMIT;
  }
  
  add(tag: string) {
    this.count++;
  }
  
  getCount(): number {
    return this.count;
  }
  
  hasReachedLimit(): boolean {
    return this.count >= this.LIMIT;
  }
}

function codeTag(value: string): string {
  return `<code>${htmlEscape(value)}</code>`;
}

function getCustomSourceConfigPath(): string {
  try {
    return path.join(createDirectoryInAssets("tpm"), "source.json");
  } catch {
    return CUSTOM_SOURCE_CONFIG_PATH;
  }
}

async function getCustomSourceConfig(): Promise<CustomSourceConfig | null> {
  try {
    const cfgPath = getCustomSourceConfigPath();
    if (!fs.existsSync(cfgPath)) return null;
    const raw = fs.readFileSync(cfgPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function setCustomSourceConfig(url: string): Promise<void> {
  const cfgPath = getCustomSourceConfigPath();
  fs.writeFileSync(cfgPath, JSON.stringify({ url }, null, 2));
}

async function clearCustomSourceConfig(): Promise<void> {
  const cfgPath = getCustomSourceConfigPath();
  if (fs.existsSync(cfgPath)) {
    fs.unlinkSync(cfgPath);
  }
}

function convertGithubToRawPluginUrl(url: string): string {
  if (!url || typeof url !== 'string') {
    return url;
  }
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "github.com") {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 2) {
        const [owner, repo, ...rest] = parts;
        const branch = rest.length >= 1 && rest[0] !== "blob" && rest[0] !== "tree" ? rest[0] : "main";
        return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/plugins.json`;
      }
    }
    return url;
  } catch {
    return url;
  }
}

/** Fetch official + custom source index (custom overrides official). */
async function getMergedRemotePluginsIndex(): Promise<RemotePluginsIndex> {
  const merged: RemotePluginsIndex = {};

  // Fetch official index first
  try {
    const officialRes = await fetchWithRetry<RemotePluginsIndex>(PLUGINS_INDEX_URL);
    if (officialRes.status === 200 && officialRes.data && typeof officialRes.data === "object") {
      Object.assign(merged, officialRes.data);
    }
  } catch (error: unknown) {
    logger.info(`[TPM] 获取官方插件源失败: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Merge custom source entries (override official)
  const customSource = await getCustomSourceConfig();
  if (customSource) {
    const rawUrl = convertGithubToRawPluginUrl(customSource.url);
    try {
      const customRes = await fetchWithRetry<RemotePluginsIndex>(rawUrl);
      if (customRes.status === 200 && customRes.data && typeof customRes.data === "object") {
        Object.assign(merged, customRes.data);
      }
    } catch (error: unknown) {
      logger.info(`[TPM] 自定义插件源获取失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return merged;
}

async function sendOrEditMessage(
  msg: MessageContext, 
  text: string, 
  options?: { linkPreview?: boolean }
): Promise<MessageContext> {
  const editOpts: { text: string; disableWebPreview?: boolean } = { text };
  if (options?.linkPreview === false) editOpts.disableWebPreview = true;

  try {
    await msg.edit(editOpts);
    return msg;
  } catch (error: unknown) {
    logger.info(`[TPM] 编辑消息失败，尝试发送新消息: ${error}`);
  }

  const client = await getGlobalClient();
  if (!client) return msg;
  const sendOpts: { replyTo?: number } = {};
  if (msg.replyToMessage?.id) sendOpts.replyTo = msg.replyToMessage.id;
  try {
    const newMsg = await client.sendText(msg.chat.id, text, sendOpts);
    return newMsg as MessageContext;
  } catch (e: unknown) {
    return msg;
  }
}

/**
 * 在调用 loadPlugins() 之后写最终状态消息。
 *
 * loadPlugins() 内部会触发 reloadRuntime()，它会 abort 当前 GenerationContext
 * 并销毁旧 TelegramClient。statusMsg 对象绑定的是已销毁的 client，
 * 此后 statusMsg.edit / statusMsg.delete / sendOrEditMessage 都会静默失败
 * （报 "Cannot send requests while disconnected"，被 try/catch 吞掉），
 * 用户最终看到的就是 "正在更新..." 这种中间态卡住。
 *
 * 这个 helper 在 reload 前快照 peerId+msgId，reload 后从新 runtime 拿活的
 * client，按 id 重新编辑消息。所有需要在 reload 之后显示最终状态的命令
 * （install / installAll / installMultiple / uninstall / uninstallMultiple
 * / uninstallAll / update）都应通过它走。
 */
async function reloadAndFinalize(
  statusMsg: MessageContext,
  finalText: string,
  options?: { linkPreview?: boolean }
): Promise<void> {
  const targetPeerId = statusMsg.chat.id;
  const targetMsgId = statusMsg.id;

  try {
    await loadPlugins();
  } catch (error: unknown) {
    logger.error("[TPM] 重新加载插件失败:", error);
  }

  try {
    const freshClient = await getGlobalClient();
    await freshClient.editMessage({
      chatId: targetPeerId,
      message: targetMsgId,
      text: finalText,
    });
  } catch (error: unknown) {
    logger.info(`[TPM] 最终状态消息编辑失败 (reload 后): ${error}`);
  }
}

async function updateProgressMessage(
  msg: MessageContext, 
  text: string, 
  options?: { linkPreview?: boolean }
): Promise<boolean> {
  const messageOptions = {
    text,
    linkPreview: options?.linkPreview !== false,
  };

  try {
    await msg.edit(messageOptions);
    return true;
  } catch (error: unknown) {
    logger.info(`[TPM] 编辑进度消息失败，静默继续: ${error}`);
    return false;
  }
}

function splitLongText(text: string, maxLength: number = MAX_MESSAGE_LENGTH): string[] {
  if (text.length <= maxLength) {
    return [text];
  }

  const messages: string[] = [];
  const lines = text.split('\n');
  let currentMessage = '';
  let inBlockquote = false;

  for (const line of lines) {
    // Track blockquote state
    if (line.includes('<blockquote')) {
      inBlockquote = true;
    }
    if (line.includes('</blockquote>')) {
      inBlockquote = false;
    }

    if (line.length > maxLength) {
      if (currentMessage) {
        // Close blockquote if open before pushing
        if (inBlockquote) {
          currentMessage += '</blockquote>';
        }
        messages.push(currentMessage);
        currentMessage = '';
        // Reopen blockquote in next message if we were in one
        if (inBlockquote) {
          currentMessage = '<blockquote expandable>';
        }
      }
      for (let i = 0; i < line.length; i += maxLength) {
        let chunk = line.substring(i, i + maxLength);
        if (inBlockquote && i === 0) {
          chunk = '<blockquote expandable>' + chunk;
        }
        if (inBlockquote && i + maxLength >= line.length) {
          chunk = chunk + '</blockquote>';
        }
        messages.push(chunk);
      }
      continue;
    }

    if (currentMessage.length + line.length + 1 > maxLength) {
          // Close blockquote if open before pushing
          if (inBlockquote) {
            currentMessage += '</blockquote>';
          }
          messages.push(currentMessage);
          currentMessage = line;
          // Reopen blockquote in next message if we were in one
          if (inBlockquote && !line.includes('<blockquote')) {
            currentMessage = '<blockquote expandable>' + currentMessage;
          }
        } else {
          currentMessage += (currentMessage ? '\n' : '') + line;
        }
  }

  if (currentMessage) {
    messages.push(currentMessage);
  }

  return messages;
}

async function sendLongMessage(
  msg: MessageContext,
  text: string,
  options?: { linkPreview?: boolean },
  isEdit: boolean = true,
  footer?: string
): Promise<void> {
  const messages = splitLongText(text);
  
  if (messages.length === 0) {
    return;
  }

  const messageOptions = {
    linkPreview: options?.linkPreview !== false,
  };

  // Footer must go on the LAST part. Appending to part[0] overflows Telegram's
  // 4096 limit when the body already spans multiple messages, so the repo link
  // (and totals) get truncated / never reach the user-visible last bubble.
  if (footer) {
    const lastIdx = messages.length - 1;
    const candidate = `${messages[lastIdx]}\n${footer}`;
    if (candidate.length <= MAX_MESSAGE_LENGTH) {
      messages[lastIdx] = candidate;
    } else {
      messages.push(footer.replace(/^\n+/, ""));
    }
  }

  const firstMessage = messages[0];

  if (isEdit) {
    try {
      await msg.edit({
        text: firstMessage,
        ...messageOptions,
      });
    } catch (error: unknown) {
      const _client = await getGlobalClient();
      await _client.sendText(msg.chat.id, firstMessage);
    }
  } else {
    const _client = await getGlobalClient();
    await _client.sendText(msg.chat.id, firstMessage);
  }

  for (let i = 1; i < messages.length; i++) {
    await msg.replyText(messages[i]);
  }
}


/** Local plugin .ts basenames under plugins/ (exclude backups / types). */
function listLocalPluginNames(): string[] {
  try {
    if (!fs.existsSync(PLUGIN_PATH)) return [];
    return fs
      .readdirSync(PLUGIN_PATH)
      .filter(
        (f) =>
          f.endsWith(".ts") &&
          !f.includes("backup") &&
          !f.endsWith(".d.ts") &&
          !f.startsWith("_"),
      )
      .map((f) => f.replace(/\.ts$/, ""));
  } catch (err: unknown) {
    logger.error("[TPM] 读取本地插件目录失败:", err);
    return [];
  }
}

/**
 * Always rebuild the installed-plugin DB from disk + remote catalog.
 * Scans plugins/*.ts, fetches remote plugins.json, and writes a fresh
 * record set so tpm ls / update always reflect reality.
 */
async function rebuildPluginDb(db: Awaited<ReturnType<typeof getDatabase>>): Promise<number> {
  const localNames = listLocalPluginNames();
  let catalog: RemotePluginsIndex = {};
  try {
    catalog = await getMergedRemotePluginsIndex();
  } catch (error: unknown) {
    logger.error("[TPM] 获取远程插件目录失败，重建使用旧记录:", error);
    return 0;
  }

  let written = 0;
  const now = Date.now();
  const oldData = JSON.parse(JSON.stringify(db.data));
  db.data = {};

  for (const name of localNames) {
    const entry = catalog[name];
    if (entry?.url) {
      db.data[name] = {
        url: entry.url,
        desc: entry.desc || oldData[name]?.desc || "暂无描述",
        _updatedAt: oldData[name]?._updatedAt || now,
      };
    } else if (oldData[name]) {
      // local plugin has no remote match — keep old record
      db.data[name] = { ...oldData[name] };
      logger.info(`[TPM] 本地插件 ${name} 无远程记录，保留旧记录`);
    } else {
      logger.info(`[TPM] 本地插件 ${name} 无远程记录且无旧记录，跳过`);
    }
    written++;
  }

  await db.write();
  logger.info(`[TPM] 插件数据库已重建: ${Object.keys(db.data).length} 条记录 (${localNames.length} 个本地文件)`);
  return Object.keys(db.data).length;
}

async function getDatabase() {
  const filePath = path.join(createDirectoryInAssets("tpm"), "plugins.json");
  const db = await openStore<Database>(filePath, {});
  return db;
}

async function getMediaFileName(msg: MessageContext | Message): Promise<string> {
  const media = msg.media;
  if (!media || media.type !== 'document') {
    throw new Error('[tpm] 无法获取媒体文件名: 消息不包含文档');
  }
  const fileName = media.fileName;
  if (!fileName) {
    throw new Error('[tpm] 无法获取媒体文件名: document.fileName 不存在');
  }
  return fileName;
}

function normalizeGithubUrl(input: string): string {
  if (!input || typeof input !== 'string') {
    return input;
  }
  try {
    const parsed = new URL(input);
    if (parsed.hostname === "github.com") {
      const parts = parsed.pathname.split("/").filter(Boolean);
      if (parts.length >= 5 && parts[2] === "blob") {
        const [owner, repo, , branch, ...rest] = parts;
        return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${rest.join("/")}`;
      }
      return input;
    }
    if (parsed.hostname === "raw.githubusercontent.com") {
      parsed.search = "";
      return parsed.toString();
    }
    return input;
  } catch (e: unknown) {
    return input;
  }
}

function getRetryDelayMs(error: unknown, attempt: number): number {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    if (status === 429) {
      const retryAfter = error.response?.headers?.["retry-after"];
      if (typeof retryAfter === "string") {
        const seconds = Number.parseInt(retryAfter, 10);
        if (!Number.isNaN(seconds)) {
          return Math.max(0, seconds * 1000);
        }
        const date = Date.parse(retryAfter);
        if (!Number.isNaN(date)) {
          return Math.max(0, date - Date.now());
        }
      }
    }
  }
  const base = 600 * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 250);
  return base + jitter;
}

async function lifecycleDelay(ms: number, label: string): Promise<void> {
  const lifecycle = tryGetCurrentGenerationContext();
  if (lifecycle) {
    await lifecycle.delay(ms, { label });
    return;
  }
  await sleep(ms);
}

async function fetchWithRetry<T>(
  url: string,
  options?: Parameters<typeof axios.get>[1]
) {
  let lastError: unknown;
  const normalizedUrl = normalizeGithubUrl(url);
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await axios.get<T>(normalizedUrl, {
        timeout: REQUEST_TIMEOUT_MS,
        ...options,
        headers: {
          ...DEFAULT_HEADERS,
          ...(options?.headers || {}),
        },
      });
    } catch (error: unknown) {
      lastError = error;
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (!status || !RETRYABLE_STATUS.has(status) || attempt === MAX_RETRIES) {
        throw error;
      }
      const delay = getRetryDelayMs(error, attempt);
      await lifecycleDelay(delay, "tpm:fetch-retry");
    }
  }
  throw lastError;
}

async function installRemotePlugin(plugin: string, msg: MessageContext) {
  const [statusMsg, catalog] = await Promise.all([
    sendOrEditMessage(msg, `正在安装插件 ${plugin}...`),
    getMergedRemotePluginsIndex(),
  ]);
  if (!catalog[plugin]) {
    await sendOrEditMessage(statusMsg, `未找到插件 ${plugin} 的远程资源`);
    return;
  }
  const pluginData = catalog[plugin];
  if (!pluginData.url) {
    await sendOrEditMessage(statusMsg, `插件 ${plugin} 未配置下载URL`);
    return;
  }
  const pluginUrl = normalizeGithubUrl(pluginData.url);
  const response = await fetchWithRetry<string>(pluginUrl, {
    responseType: "text",
  });
  if (response.status !== 200) {
    await sendOrEditMessage(statusMsg, `无法下载插件 ${plugin}`);
    return;
  }
  const filePath = path.join(PLUGIN_PATH, `${plugin}.ts`);
  const oldBackupPath = path.join(PLUGIN_PATH, `${plugin}.ts.backup`);

  if (fs.existsSync(filePath)) {
    const cacheDir = createDirectoryInTemp("plugin_backups");
    const timestamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, -5);
    const backupPath = path.join(cacheDir, `${plugin}_${timestamp}.ts.bak`);
    fs.copyFileSync(filePath, backupPath);
    logger.info(`[TPM] 旧插件已转移到缓存: ${backupPath}`);
  }

  if (fs.existsSync(oldBackupPath)) {
    fs.unlinkSync(oldBackupPath);
    logger.info(`[TPM] 已清理旧备份文件: ${oldBackupPath}`);
  }

  fs.writeFileSync(filePath, response.data);

  try {
    const db = await getDatabase();
    db.data[plugin] = { ...pluginData, _updatedAt: Date.now() };
    await db.write();
    logger.info(`[TPM] 已记录插件信息到数据库: ${plugin}`);
  } catch (error: unknown) {
    logger.error(`[TPM] 记录插件信息失败: ${error}`);
  }

  await reloadAndFinalize(statusMsg, `插件 ${plugin} 已安装并加载成功`);
}

async function installAllPlugins(msg: MessageContext) {
  const statusMsg = await sendOrEditMessage(msg, "🔍 正在获取远程插件列表...");
  try {
    const catalog = await getMergedRemotePluginsIndex();
    const plugins = Object.keys(catalog);
    const totalPlugins = plugins.length;
    if (totalPlugins === 0) {
      await sendOrEditMessage(statusMsg, "📦 远程插件库为空");
      return;
    }

    let installedCount = 0;
    let failedCount = 0;
    const failedPlugins: string[] = [];

    await sendOrEditMessage(statusMsg, `📦 开始安装 ${totalPlugins} 个插件...\n\n🔄 进度: 0/${totalPlugins} (0%)`);

    for (let i = 0; i < plugins.length; i++) {
      const plugin = plugins[i];
      const progress = Math.round(((i + 1) / totalPlugins) * 100);
      const progressBar = htmlEscape(generateProgressBar(progress));
      try {
        if ([0, plugins.length - 1].includes(i) || i % 2 === 0) {
          await sendOrEditMessage(statusMsg, `📦 正在安装插件: ${codeTag(plugin)}\n\n${progressBar}\n🔄 进度: ${
              i + 1
            }/${totalPlugins} (${progress}%)\n✅ 成功: ${installedCount}\n❌ 失败: ${failedCount}`);
        }

        const pluginData = catalog[plugin];
        if (!pluginData || !pluginData.url) {
          failedCount++;
          failedPlugins.push(`${plugin} (无URL)`);
          continue;
        }

        const pluginUrl = normalizeGithubUrl(pluginData.url);
        const response = await fetchWithRetry<string>(pluginUrl, {
          responseType: "text",
        });
        if (response.status !== 200) {
          failedCount++;
          failedPlugins.push(`${plugin} (下载失败)`);
          continue;
        }

        const filePath = path.join(PLUGIN_PATH, `${plugin}.ts`);
        const oldBackupPath = path.join(PLUGIN_PATH, `${plugin}.ts.backup`);

        if (fs.existsSync(filePath)) {
          const cacheDir = createDirectoryInTemp("plugin_backups");
          const timestamp = new Date()
            .toISOString()
            .replace(/[:.]/g, "-")
            .slice(0, -5);
          const backupPath = path.join(cacheDir, `${plugin}_${timestamp}.ts.bak`);
          fs.copyFileSync(filePath, backupPath);
          logger.info(`[TPM] 旧插件已转移到缓存: ${backupPath}`);
        }
        if (fs.existsSync(oldBackupPath)) {
          fs.unlinkSync(oldBackupPath);
          logger.info(`[TPM] 已清理旧备份文件: ${oldBackupPath}`);
        }

        fs.writeFileSync(filePath, response.data);

        try {
          const db = await getDatabase();
          db.data[plugin] = {
            url: pluginUrl,
            desc: pluginData.desc,
            _updatedAt: Date.now(),
          };
          await db.write();
          logger.info(`[TPM] 已记录插件信息到数据库: ${plugin}`);
        } catch (dbError: unknown) {
          logger.error(`[TPM] 记录插件信息失败: ${dbError}`);
        }

        installedCount++;
        await lifecycleDelay(100, "tpm:batch-install-throttle");
      } catch (error: unknown) {
        failedCount++;
        failedPlugins.push(`${plugin} (${htmlEscape(String(error))})`);
        logger.error(`[TPM] 安装插件 ${plugin} 失败:`, error);
      }
    }

    const successBar = generateProgressBar(100);
    let resultMsg = `🎉 <b>批量安装完成!</b>\n\n${successBar}\n\n📊 <b>安装统计:</b>\n✅ 成功安装: ${installedCount}/${totalPlugins}\n❌ 安装失败: ${failedCount}/${totalPlugins}`;
    if (failedPlugins.length > 0) {
      const failedList = failedPlugins.slice(0, 5).map(htmlEscape).join("\n• ");
      const moreFailures =
        failedPlugins.length > 5
          ? `\n• ... 还有 ${failedPlugins.length - 5} 个失败`
          : "";
      resultMsg += `\n\n❌ <b>失败列表:</b>\n• ${failedList}${moreFailures}`;
    }
    resultMsg += `\n\n🔄 插件已重新加载，可以开始使用!`;

    await reloadAndFinalize(statusMsg, resultMsg);
  } catch (error: unknown) {
    await sendOrEditMessage(statusMsg, `❌ 批量安装失败: ${error}`);
    logger.error("[TPM] 批量安装插件失败:", error);
  }
}

async function installMultiplePlugins(pluginNames: string[], msg: MessageContext) {
  const totalPlugins = pluginNames.length;
  if (totalPlugins === 0) {
    await sendOrEditMessage(msg, "❌ 未提供要安装的插件名称");
    return;
  }

  const statusMsg = await sendOrEditMessage(msg, `🔍 正在获取远程插件列表...`);

  try {
    const catalog = await getMergedRemotePluginsIndex();

    let installedCount = 0;
    let failedCount = 0;
    const failedPlugins: string[] = [];
    const notFoundPlugins: string[] = [];

    await sendOrEditMessage(statusMsg, `📦 开始安装 ${totalPlugins} 个插件...\n\n🔄 进度: 0/${totalPlugins} (0%)`);

    for (let i = 0; i < pluginNames.length; i++) {
      const pluginName = pluginNames[i];
      const progress = Math.round(((i + 1) / totalPlugins) * 100);
      const progressBar = htmlEscape(generateProgressBar(progress));

      try {
        if ([0, pluginNames.length - 1].includes(i) || i % 2 === 0) {
          await sendOrEditMessage(statusMsg, `📦 正在安装插件: ${codeTag(pluginName)}\n\n${progressBar}\n🔄 进度: ${
              i + 1
            }/${totalPlugins} (${progress}%)\n✅ 成功: ${installedCount}\n❌ 失败: ${failedCount}`);
        }

        if (!catalog[pluginName]) {
          failedCount++;
          notFoundPlugins.push(pluginName);
          continue;
        }

        const pluginData = catalog[pluginName];
        if (!pluginData.url) {
          failedCount++;
          failedPlugins.push(`${pluginName} (无URL)`);
          continue;
        }

        const pluginUrl = normalizeGithubUrl(pluginData.url);
        const response = await fetchWithRetry<string>(pluginUrl, {
          responseType: "text",
        });
        if (response.status !== 200) {
          failedCount++;
          failedPlugins.push(`${pluginName} (下载失败)`);
          continue;
        }

        const filePath = path.join(PLUGIN_PATH, `${pluginName}.ts`);
        const oldBackupPath = path.join(PLUGIN_PATH, `${pluginName}.ts.backup`);

        if (fs.existsSync(filePath)) {
          const cacheDir = createDirectoryInTemp("plugin_backups");
          const timestamp = new Date()
            .toISOString()
            .replace(/[:.]/g, "-")
            .slice(0, -5);
          const backupPath = path.join(
            cacheDir,
            `${pluginName}_${timestamp}.ts`
          );
          fs.copyFileSync(filePath, backupPath);
          logger.info(`[TPM] 旧插件已转移到缓存: ${backupPath}`);
        }

        if (fs.existsSync(oldBackupPath)) {
          fs.unlinkSync(oldBackupPath);
          logger.info(`[TPM] 已清理旧备份文件: ${oldBackupPath}`);
        }

        fs.writeFileSync(filePath, response.data);

        try {
          const db = await getDatabase();
          db.data[pluginName] = {
            url: pluginUrl,
            desc: pluginData.desc,
            _updatedAt: Date.now(),
          };
          await db.write();
          logger.info(`[TPM] 已记录插件信息到数据库: ${pluginName}`);
        } catch (dbError: unknown) {
          logger.error(`[TPM] 记录插件信息失败: ${dbError}`);
        }

        installedCount++;
        await lifecycleDelay(100, "tpm:batch-install-throttle");
      } catch (error: unknown) {
        failedCount++;
        failedPlugins.push(`${pluginName} (${htmlEscape(String(error))})`);
        logger.error(`[TPM] 安装插件 ${pluginName} 失败:`, error);
      }
    }

    const successBar = generateProgressBar(100);
    let resultMsg = `🎉 <b>批量安装完成!</b>\n\n${successBar}\n\n📊 <b>安装统计:</b>\n✅ 成功安装: ${installedCount}/${totalPlugins}\n❌ 安装失败: ${failedCount}/${totalPlugins}`;

    if (notFoundPlugins.length > 0) {
      const notFoundList = notFoundPlugins.slice(0, 5).map(htmlEscape).join("\n• ");
      const moreNotFound =
        notFoundPlugins.length > 5
          ? `\n• ... 还有 ${notFoundPlugins.length - 5} 个未找到`
          : "";
      resultMsg += `\n\n🔍 <b>未找到的插件:</b>\n• ${notFoundList}${moreNotFound}`;
    }

    if (failedPlugins.length > 0) {
      const failedList = failedPlugins.slice(0, 5).map(htmlEscape).join("\n• ");
      const moreFailures =
        failedPlugins.length > 5
          ? `\n• ... 还有 ${failedPlugins.length - 5} 个失败`
          : "";
      resultMsg += `\n\n❌ <b>其他失败:</b>\n• ${failedList}${moreFailures}`;
    }

    resultMsg += `\n\n🔄 插件已重新加载，可以开始使用!`;

    await reloadAndFinalize(statusMsg, resultMsg);
  } catch (error: unknown) {
    await sendOrEditMessage(statusMsg, `❌ 批量安装失败: ${error}`);
    logger.error("[TPM] 批量安装插件失败:", error);
  }
}

function generateProgressBar(percentage: number, length: number = 20): string {
  const filled = Math.round((percentage / 100) * length);
  const empty = length - filled;
  const bar = "█".repeat(filled) + "░".repeat(empty);
  return `🔄 当前进度: [${bar}] ${percentage}%`;
}

async function installPlugin(args: string[], msg: MessageContext) {
  if (args.length === 1) {
    if (!!msg.replyToMessage) {
      const replied = await safeGetReplyMessage(msg);
      if (replied?.media) {
        let fileName: string;
        try {
          fileName = await getMediaFileName(replied);
        } catch (e: unknown) {
          await sendOrEditMessage(msg, `❌ 无法获取文件名: ${getErrorMessage(e)}`);
          return;
        }

        if (!fileName.endsWith(".ts")) {
          await sendOrEditMessage(msg, `❌ 文件格式错误\n文件不是有效插件`);
          return;
        }
        
        const pluginName = fileName.replace(".ts", "");
        const statusMsg = await sendOrEditMessage(msg, `🔍 正在验证插件 ${pluginName} ...`);
        const filePath = path.join(PLUGIN_PATH, fileName);

        const _dlClient = await getGlobalClient();
        const buf = await _dlClient.downloadAsBuffer(replied.media as MtcuteFileLocation);
        fs.writeFileSync(filePath, buf as Buffer);
        
        try {
          const pluginModule = require(filePath);
          const pluginInstance = pluginModule.default || pluginModule;
          
          if (!isValidPlugin(pluginInstance)) {
            if (fs.existsSync(filePath)) {
              fs.unlinkSync(filePath);
            }
            await sendOrEditMessage(statusMsg, `❌ 插件验证失败\n文件不是有效插件`);
            return;
          }
        } catch (error: unknown) {
          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }
          await sendOrEditMessage(statusMsg, `❌ 插件加载失败\n错误信息:\n${getErrorMessage(error)}`);
          return;
        }

        await sendOrEditMessage(statusMsg, `✅ 验证通过，正在安装插件 ${pluginName} ...`);

        let overrideMessage = "";
        try {
          const db = await getDatabase();
          if (db.data[pluginName]) {
            delete db.data[pluginName];
            await db.write();
            overrideMessage = `\n⚠️ 已覆盖之前已安装的远程插件\n若需保持更新, 请 ${codeTag(`${mainPrefix}tpm i ${pluginName}`)}`;
            logger.info(`[TPM] 已从数据库中清除同名插件记录: ${pluginName}`);
          }
        } catch (error: unknown) {
          logger.error(`[TPM] 清除数据库记录失败: ${error}`);
        }

        await reloadAndFinalize(
          statusMsg,
          `✅ 插件 ${htmlEscape(pluginName)} 已安装并加载成功${overrideMessage}`,
          
        );
      } else {
        await sendOrEditMessage(msg, "请回复一个插件文件");
      }
    } else {
      await sendOrEditMessage(msg, "请回复某个插件文件或提供 tpm 包名");
    }
  } else {
    const pluginNames = args.slice(1);

    if (pluginNames.length === 1 && pluginNames[0] === "all") {
      await installAllPlugins(msg);
    } else if (pluginNames.length === 1) {
      await installRemotePlugin(pluginNames[0], msg);
    } else {
      await installMultiplePlugins(pluginNames, msg);
    }
  }
}

async function uninstallPlugin(plugin: string, msg: MessageContext) {
  if (!plugin) {
    await sendOrEditMessage(msg, "请提供要卸载的插件名称");
    return;
  }
  const statusMsg = await sendOrEditMessage(msg, `正在卸载插件 ${plugin}...`);
  const pluginPath = path.join(PLUGIN_PATH, `${plugin}.ts`);
  let finalText: string;
  if (fs.existsSync(pluginPath)) {
    fs.unlinkSync(pluginPath);
    try {
      const db = await getDatabase();
      if (db.data[plugin]) {
        delete db.data[plugin];
        await db.write();
        logger.info(`[TPM] 已从数据库中删除插件记录: ${plugin}`);
      }
    } catch (error: unknown) {
      logger.error(`[TPM] 删除插件数据库记录失败: ${error}`);
    }
    finalText = `插件 ${plugin} 已卸载`;
  } else {
    finalText = `未找到插件 ${plugin}`;
  }
  await reloadAndFinalize(statusMsg, finalText);
}

async function uninstallMultiplePlugins(
  pluginNames: string[],
  msg: MessageContext
) {
  if (!pluginNames || pluginNames.length === 0) {
    await sendOrEditMessage(msg, "请提供要卸载的插件名称");
    return;
  }

  const results: { name: string; success: boolean; reason?: string }[] = [];
  let processedCount = 0;
  const totalCount = pluginNames.length;

  const statusMsg = await sendOrEditMessage(msg, `开始卸载 ${totalCount} 个插件...\n${generateProgressBar(
      0
    )} 0/${totalCount}`);

  try {
    const db = await getDatabase();

    for (const pluginName of pluginNames) {
      const trimmedName = pluginName.trim();
      if (!trimmedName) {
        results.push({
          name: pluginName,
          success: false,
          reason: "插件名称为空",
        });
        processedCount++;
        continue;
      }

      const pluginPath = path.join(PLUGIN_PATH, `${trimmedName}.ts`);

      if (fs.existsSync(pluginPath)) {
        try {
          fs.unlinkSync(pluginPath);
          if (db.data[trimmedName]) {
            delete db.data[trimmedName];
            logger.info(`[TPM] 已从数据库中删除插件记录: ${trimmedName}`);
          }
          results.push({ name: trimmedName, success: true });
        } catch (error: unknown) {
          logger.error(`[TPM] 卸载插件 ${trimmedName} 失败:`, error);
          results.push({
            name: trimmedName,
            success: false,
            reason: `删除失败: ${getErrorMessage(error)}`,
          });
        }
      } else {
        results.push({
          name: trimmedName,
          success: false,
          reason: "插件不存在",
        });
      }

      processedCount++;
      const percentage = Math.round((processedCount / totalCount) * 100);

      await sendOrEditMessage(statusMsg, `卸载插件中...\n${generateProgressBar(
          percentage
        )} ${processedCount}/${totalCount}\n当前: ${trimmedName}`);
    }

    await db.write();
  } catch (error: unknown) {
    logger.error(`[TPM] 批量卸载过程中发生错误:`, error);
    await sendOrEditMessage(msg, `批量卸载过程中发生错误: ${getErrorMessage(error)}`);
    return;
  }

  const successCount = results.filter((r) => r.success).length;
  const failedCount = results.filter((r) => !r.success).length;

  let resultText = `\n📊 卸载完成\n\n`;
  resultText += `✅ 成功: ${successCount}\n`;
  resultText += `❌ 失败: ${failedCount}\n\n`;

  if (successCount > 0) {
    const successPlugins = results.filter((r) => r.success).map((r) => r.name);
    resultText += `✅ 已卸载:\n${successPlugins
      .map((name) => `  • ${name}`)
      .join("\n")}\n\n`;
  }

  if (failedCount > 0) {
    const failedPlugins = results.filter((r) => !r.success);
    resultText += `❌ 卸载失败:\n${failedPlugins
      .map((r) => `  • ${r.name}: ${r.reason}`)
      .join("\n")}`;
  }

  await reloadAndFinalize(statusMsg, resultText);
}

async function uninstallAllPlugins(msg: MessageContext) {
  try {
    const statusMsg = await sendOrEditMessage(msg, "⚠️ 正在清空插件目录并刷新缓存...");

    let removed = 0;
    let failed: string[] = [];

    try {
      if (fs.existsSync(PLUGIN_PATH)) {
        const files = fs.readdirSync(PLUGIN_PATH);
        for (const file of files) {
          const full = path.join(PLUGIN_PATH, file);
          const isPluginTs =
            file.endsWith(".ts") &&
            !file.includes("backup") &&
            !file.endsWith(".d.ts") &&
            !file.startsWith("_");
          if (!isPluginTs) continue;
          try {
            fs.unlinkSync(full);
            removed++;
          } catch (e: unknown) {
            failed.push(file);
          }
        }
      }
    } catch (e: unknown) {
      logger.error("[TPM] 扫描插件目录失败:", e);
    }

    try {
      const db = await getDatabase();
      for (const k of Object.keys(db.data)) delete db.data[k];
      await db.write();
    } catch (e: unknown) {
      logger.error("[TPM] 清空数据库失败:", e);
    }

    let text = `✅ 已清空插件目录并刷新缓存\n\n🗑 删除文件: ${removed}`;
    if (failed.length) {
      const show = failed.slice(0, 10).map(htmlEscape).join("\n• ");
      text += `\n❌ 删除失败: ${failed.length}\n• ${show}${
        failed.length > 10 ? `\n• ... 还有 ${failed.length - 10} 个失败` : ""
      }`;
    }
    await reloadAndFinalize(statusMsg, text);
  } catch (error: unknown) {
    logger.error("[TPM] 清空插件目录失败:", error);
    await sendOrEditMessage(msg, `❌ 清空插件目录失败: ${error}`);
  }
}

async function uploadPlugin(args: string[], msg: MessageContext) {
  const pluginName = args[1];
  if (!pluginName) {
    await sendOrEditMessage(msg, "请提供插件名称");
    return;
  }
  const pluginPath = path.join(PLUGIN_PATH, `${pluginName}.ts`);
  if (!fs.existsSync(pluginPath)) {
    await sendOrEditMessage(msg, `未找到插件 ${pluginName}`);
    return;
  }
  
  const statusMsg = await sendOrEditMessage(msg, `正在上传插件 ${pluginName}...`);
  
  const sendOptions: { file: string; thumb?: string; caption?: string; replyTo?: number } = {
    file: pluginPath,
    thumb: path.join(process.cwd(), "telebox.png"),
    caption: `**TeleBox_Plugin ${pluginName} plugin.**`,
  };

  if (msg.replyToMessage?.threadId) {
    sendOptions.replyTo = msg.replyToMessage.threadId;
  } else if (msg.replyToMessage?.id) {
    sendOptions.replyTo = msg.replyToMessage.id;
  }

  const _sendClient = await getGlobalClient();
  await _sendClient.sendMedia(msg.chat.id, pluginPath, {
    caption: `**TeleBox_Plugin ${pluginName} plugin.**`,
    ...(sendOptions.replyTo ? { replyTo: sendOptions.replyTo } : {}),
  });
  
  if (statusMsg.id !== msg.id) {
    await statusMsg.delete();
  } else {
    await msg.delete();
  }
}

async function search(msg: MessageContext) {
  const text = msg.text;
  const parts = text.trim().split(/\s+/);
  const keyword = parts.length > 2 ? parts[2].toLowerCase() : "";
  
  try {
    const [statusMsg, remotePlugins] = await Promise.all([
      sendOrEditMessage(msg, keyword ? `🔍 正在搜索插件: ${keyword}` : "🔍 正在获取插件列表..."),
      getMergedRemotePluginsIndex(),
    ]);
    const pluginNames = Object.keys(remotePlugins);

    const localPlugins = new Set<string>();
    try {
      if (fs.existsSync(PLUGIN_PATH)) {
        const files = fs.readdirSync(PLUGIN_PATH);
        files.forEach((file) => {
          if (file.endsWith(".ts") && !file.includes("backup")) {
            localPlugins.add(file.replace(".ts", ""));
          }
        });
      }
    } catch (error: unknown) {
      logger.error("[TPM] 读取本地插件失败:", error);
    }

    const db = await getDatabase();
    const dbPlugins = db.data;

    const filteredPlugins = keyword 
      ? pluginNames.filter(name => {
          const pluginData = remotePlugins[name];
          const nameMatch = name.toLowerCase().includes(keyword);
          const descMatch = pluginData?.desc?.toLowerCase().includes(keyword) || false;
          return nameMatch || descMatch;
        })
      : pluginNames;
    
    const totalPlugins = filteredPlugins.length;
    
    if (totalPlugins === 0 && keyword) {
      await sendOrEditMessage(statusMsg, `🔍 未找到包含 "<b>${htmlEscape(keyword)}</b>" 的插件`);
      return;
    }

    let installedCount = 0;
    let localOnlyCount = 0;
    let notInstalledCount = 0;

    const entityMgr = new EntityManager();
    
    // 预留重要标签的位置
    entityMgr.add('b'); // 标题
    entityMgr.add('b'); // 统计标题
    entityMgr.add('b'); // 搜索关键词
    entityMgr.add('b'); // 搜索结果标题
    entityMgr.add('blockquote'); // 插件列表
    entityMgr.add('b'); // 快捷操作标题
    entityMgr.add('code'); // 第一个命令
    entityMgr.add('code'); // 第二个命令
    entityMgr.add('code'); // 第三个命令
    entityMgr.add('code'); // 第四个命令
    entityMgr.add('code'); // 第五个命令
    entityMgr.add('code'); // 第六个命令
    entityMgr.add('b'); // 仓库标题

    const highlightMatch = (text: string) => {
      const escapedText = htmlEscape(text);
      if (!keyword) return escapedText;
      const escapedKeyword = htmlEscape(keyword);
      const regex = new RegExp(`(${escapedKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
      return escapedText.replace(regex, '<b>$1</b>');
    };

    function getPluginStatus(pluginName: string) {
      const hasLocal = localPlugins.has(pluginName);
      const dbRecord = dbPlugins[pluginName];

      if (hasLocal && dbRecord) {
        installedCount++;
        return { status: "✅", label: "已安装" } as const;
      } else if (hasLocal && !dbRecord) {
        localOnlyCount++;
        return { status: "🔶", label: "本地同名" } as const;
      } else {
        notInstalledCount++;
        return { status: "❌", label: "未安装" } as const;
      }
    }

    const pluginLines: string[] = [];
    for (const plugin of filteredPlugins) {
      const pluginData = remotePlugins[plugin];
      const { status } = getPluginStatus(plugin);
      const description = pluginData?.desc || "暂无描述";
      
      const highlightedName = highlightMatch(plugin);
      const highlightedDesc = highlightMatch(description);
      
      const allowCodeTag = entityMgr.canAdd('code');
      const nameTag = allowCodeTag && !keyword ? codeTag(plugin) : highlightedName;
      
      pluginLines.push(`${status} ${nameTag} - ${highlightedDesc}`);
      
      if (allowCodeTag) {
        entityMgr.add('code');
      }
      
      if (keyword) {
        entityMgr.add('b');
      }
    }

    let statsInfo = `📊 <b>插件统计:</b>\n`;
    if (keyword) {
      statsInfo += `• 搜索关键词: "<b>${htmlEscape(keyword)}</b>"\n`;
    }
    statsInfo += `• 总计: ${totalPlugins} 个插件\n`;
    statsInfo += `• ✅ 已安装: ${installedCount} 个\n`;
    statsInfo += `• 🔶 本地同名: ${localOnlyCount} 个\n`;
    statsInfo += `• ❌ 未安装: ${notInstalledCount} 个`;

    const installTip = `\n💡 <b>快捷操作:</b>\n` +
      `• <code>${mainPrefix}tpm i [名称1] [名称2 ...]</code> 安装/批量安装\n` +
      `• <code>${mainPrefix}tpm i all</code> 全部安装\n` +
      `• <code>${mainPrefix}tpm update</code> 更新已装\n` +
      `• <code>${mainPrefix}tpm ls</code> 查看记录\n` +
      `• <code>${mainPrefix}tpm rm [名称]</code> 卸载\n` +
      `• <code>${mainPrefix}tpm rm all</code> 清空`;

    const repoLink = `\n🔗 <b>插件仓库:</b> <a href="https://github.com/TeleBoxOrg/TeleBox-Next-Plugins">TeleBox-Next-Plugins</a>`;

    const title = keyword ? `🔍 搜索 "${htmlEscape(keyword)}" 结果` : `🔍 远程插件列表`;
    const fullMessage = [
      `${title}`,
      `━━━━━━━━━━━━━━━━━`,
      "",
      statsInfo,
      "",
      keyword ? `📦 <b>搜索结果:</b>` : `📦 <b>插件详情:</b>`,
      `<blockquote expandable>${pluginLines.join("\n")}</blockquote>`,
    ].join("\n");

    const footer = installTip + repoLink;

    await sendLongMessage(statusMsg, fullMessage, { linkPreview: false }, true, footer);
  } catch (error: unknown) {
    logger.error("[TPM] 搜索插件失败:", error);
    await sendOrEditMessage(msg, `❌ 搜索插件失败: ${error}`);
  }
}

async function showPluginRecords(msg: MessageContext, verbose?: boolean) {
  try {
    const [statusMsg, db] = await Promise.all([
      sendOrEditMessage(msg, "📚 正在读取插件数据..."),
      getDatabase(),
    ]);
    await rebuildPluginDb(db);
    const dbNames = Object.keys(db.data);

    let filePlugins: string[] = [];
    try {
      if (fs.existsSync(PLUGIN_PATH)) {
        filePlugins = fs
          .readdirSync(PLUGIN_PATH)
          .filter(
            (f) =>
              f.endsWith(".ts") &&
              !f.includes("backup") &&
              !f.endsWith(".d.ts") &&
              !f.startsWith("_")
          )
          .map((f) => f.replace(/\.ts$/, ""));
      }
    } catch (err: unknown) {
      logger.error("[TPM] 读取本地插件目录失败:", err);
    }

    const notInDb = filePlugins.filter((n) => !dbNames.includes(n));

    const sortedPlugins = dbNames
      .map((name) => ({ name, ...db.data[name] }))
      .sort((a, b) => a._updatedAt - b._updatedAt);

    const entityMgr = new EntityManager();
    
    entityMgr.add('b');
    entityMgr.add('b');
    entityMgr.add('b');
    entityMgr.add('b');
    entityMgr.add('b');
    entityMgr.add('blockquote');
    entityMgr.add('blockquote');

    const dbLinesSimple: string[] = [];
    const dbLinesVerbose: string[] = [];
    
    for (const p of sortedPlugins) {
      const allowCodeTag = entityMgr.canAdd('code');
      
      if (verbose) {
        const updateTime = new Date(p._updatedAt).toLocaleString("zh-CN");
        const desc = p.desc ? `\n📝 ${htmlEscape(p.desc)}` : "";
        const nameTag = allowCodeTag ? codeTag(p.name) : htmlEscape(p.name);
        const urlTag = allowCodeTag ? codeTag(p.url) : htmlEscape(p.url);
        dbLinesVerbose.push(`${nameTag} 🕒 ${updateTime}${desc}\n🔗 ${urlTag}`);
        
        if (allowCodeTag) {
          entityMgr.add('code');
          entityMgr.add('code');
        }
      } else {
        const nameTag = allowCodeTag ? codeTag(p.name) : htmlEscape(p.name);
        dbLinesSimple.push(`${nameTag}${p.desc ? ` - ${htmlEscape(p.desc)}` : ""}`);
        
        if (allowCodeTag) {
          entityMgr.add('code');
        }
      }
    }

    const localLinesSimple: string[] = [];
    const localLinesVerbose: string[] = [];
    
    for (const name of notInDb) {
      const allowCodeTag = entityMgr.canAdd('code');
      const nameTag = allowCodeTag ? codeTag(name) : htmlEscape(name);
      
      if (verbose) {
        const filePath = path.join(PLUGIN_PATH, `${name}.ts`);
        let mtime = "未知";
        try {
          const stat = fs.statSync(filePath);
          mtime = stat.mtime.toLocaleString("zh-CN");
        } catch (e: unknown) { logger.error("[tpm] 获取文件修改时间失败:", e); }
        localLinesVerbose.push(`${nameTag} 🗄 ${mtime}`);
      } else {
        localLinesSimple.push(nameTag);
      }
      
      if (allowCodeTag) {
        entityMgr.add('code');
      }
    }

    const tip = verbose
      ? ""
      : `💡 可使用 <code>${mainPrefix}tpm ls -v</code> 查看详情信息`;

    const dbLines = verbose ? dbLinesVerbose : dbLinesSimple;
    const localLines = verbose ? localLinesVerbose : localLinesSimple;

    const messageParts: string[] = [];
    
    messageParts.push(`📚 <b>插件记录</b>`);
    messageParts.push(`━━━━━━━━━━━━━━━━━`);
    
    if (tip) {
      messageParts.push("", tip);
      entityMgr.add('code');
    }
    
    if (dbNames.length > 0) {
      messageParts.push("", `📦 <b>远程插件记录 (${dbNames.length}个):</b>`);
      messageParts.push(`<blockquote expandable>${dbLines.join("\n")}</blockquote>`);
    } else {
      messageParts.push("", `📦 <b>远程插件记录:</b> (空)`);
    }
    
    if (notInDb.length > 0) {
      messageParts.push("", `🗂 <b>本地插件 (${notInDb.length}个):</b>`);
      messageParts.push(`<blockquote expandable>${localLines.join("\n")}</blockquote>`);
    }
    
    const footer = [
      "",
      `━━━━━━━━━━━━━━━━━`,
      `📊 总计: ${dbNames.length + notInDb.length} 个插件`,
      "", `🔗 <b>插件仓库:</b> <a href="https://github.com/TeleBoxOrg/TeleBox-Next-Plugins">TeleBox-Next-Plugins</a>`,
    ].join("\n");
    const fullMessage = messageParts.join("\n");
    
    await sendLongMessage(statusMsg, fullMessage, { linkPreview: false }, true, footer);
  } catch (error: unknown) {
    logger.error("[TPM] 读取插件数据库失败:", error);
    await sendOrEditMessage(msg, `❌ 读取数据库失败: ${error}`);
  }
}

export async function updateAllPlugins(
  msg: MessageContext,
  opts?: { silent?: boolean; force?: boolean },
): Promise<{ failedCount: number; statusPeerId?: number; statusMsgId?: number }> {
  const silent = !!opts?.silent;
  const force = !!opts?.force;
  let statusMsg: MessageContext = msg;
  let canEdit = !silent;
  if (!silent) {
    statusMsg = await sendOrEditMessage(msg, "🔍 正在检查待更新的插件...");
  }
  
  try {
    const db = await getDatabase();
    await rebuildPluginDb(db);
    const dbPlugins = Object.keys(db.data);

    if (dbPlugins.length === 0) {
      if (!silent) {
        await sendOrEditMessage(
          statusMsg,
          "📦 没有可更新的插件记录\n\n" +
            "本地 plugins 目录为空，或远程目录中找不到对应插件。\n" +
            `可用 <code>${mainPrefix}tpm install &lt;插件名&gt;</code> 安装后再更新。`,
        );
      }
      return { failedCount: 0, statusPeerId: statusMsg.chat?.id, statusMsgId: statusMsg.id };
    }

    const totalPlugins = dbPlugins.length;
    let updatedCount = 0;
    let failedCount = 0;
    let skipCount = 0;
    
    const failedPlugins: string[] = [];

    if (canEdit) {
      canEdit = await updateProgressMessage(statusMsg, `📦 开始更新 ${totalPlugins} 个插件...\n\n🔄 进度: 0/${totalPlugins} (0%)`);
    }

    for (let i = 0; i < dbPlugins.length; i++) {
      const pluginName = dbPlugins[i];
      const pluginRecord = db.data[pluginName];
      const progress = Math.round(((i + 1) / totalPlugins) * 100);
      const progressBar = htmlEscape(generateProgressBar(progress));

      try {
        if (canEdit && ([0, dbPlugins.length - 1].includes(i) || i % 2 === 0)) {
          canEdit = await updateProgressMessage(statusMsg, `📦 正在更新插件: ${codeTag(pluginName)}\n\n${progressBar}\n🔄 进度: ${
              i + 1
            }/${totalPlugins} (${progress}%)\n✅ 成功: ${updatedCount}\n⏭️ 跳过: ${skipCount}\n❌ 失败: ${failedCount}`)
        }

        if (!pluginRecord.url) {
          skipCount++;
          logger.info(`[TPM] 跳过更新插件 ${pluginName}: 无URL记录`);
          continue;
        }

        const response = await fetchWithRetry<string>(
          normalizeGithubUrl(pluginRecord.url),
          { responseType: "text" }
        );
        if (response.status !== 200) {
          failedCount++;
          failedPlugins.push(`${pluginName} (下载失败)`);
          continue;
        }

        const filePath = path.join(PLUGIN_PATH, `${pluginName}.ts`);

        if (!fs.existsSync(filePath)) {
          skipCount++;
          logger.info(`[TPM] 跳过更新插件 ${pluginName}: 本地文件不存在`);
          continue;
        }

        const currentContent = fs.readFileSync(filePath, "utf8");
        if (currentContent === response.data) {
          skipCount++;
          logger.info(`[TPM] 跳过更新插件 ${pluginName}: 内容无变化`);
          continue;
        }

        const cacheDir = createDirectoryInTemp("plugin_backups");
        const timestamp = new Date()
          .toISOString()
          .replace(/[:.]/g, "-")
          .slice(0, -5);
        const backupPath = path.join(cacheDir, `${pluginName}_${timestamp}.ts`);
        fs.copyFileSync(filePath, backupPath);
        logger.info(`[TPM] 旧版本已备份到: ${backupPath}`);

        fs.writeFileSync(filePath, response.data);

        try {
          db.data[pluginName]._updatedAt = Date.now();
          await db.write();
          logger.info(`[TPM] 已更新插件数据库记录: ${pluginName}`);
        } catch (dbError: unknown) {
          logger.error(`[TPM] 更新插件数据库记录失败: ${dbError}`);
        }

        updatedCount++;
        await lifecycleDelay(100, "tpm:update-throttle");
      } catch (error: unknown) {
        failedCount++;
        failedPlugins.push(`${pluginName} (${htmlEscape(String(error))})`);
        logger.error(`[TPM] 更新插件 ${pluginName} 失败:`, error);
      }
    }

    if (updatedCount === 0 && silent) {
      // Nothing changed: skip full reload to avoid crash from
      // unreferenced rejections during disposeRuntime.
      logger.info("[TPM] 更新跳过: 无变化，跳过 reload");
      const skipPeerId = statusMsg.chat?.id;
      const skipMsgId = statusMsg.id;
      return { failedCount: 0, statusPeerId: skipPeerId, statusMsgId: skipMsgId };
    }

    const finalText = `✅ 更新完成 (成功${updatedCount}个, 跳过${skipCount}个, 失败${failedCount}个)`;
    const statusPeerId = statusMsg.chat?.id;
    const statusMsgId = statusMsg.id;
    if (silent) {
      if (updatedCount > 0) {
        try {
          const { loadPlugins } = require("@utils/pluginManager");
          await loadPlugins();
        } catch (e) {
          logger.error("[TPM] silent reload failed:", e);
        }
      }
    } else {
      await reloadAndFinalize(statusMsg, finalText);
    }
    logger.info(`[TPM] 更新完成。统计: 成功${updatedCount}个, 跳过${skipCount}个, 失败${failedCount}个`);
    return { failedCount, statusPeerId, statusMsgId };
  } catch (error: unknown) {
    logger.error("[TPM] 一键更新失败:", error);
    if (!silent) {
      try {
        await statusMsg.edit({ text: `❌ 一键更新失败: ${htmlEscape(String(error))}` });
      } catch (editError: unknown) {
        logger.info(`[TPM] 错误消息编辑失败: ${editError}`);
      }
    }
    return { failedCount: 1, statusPeerId: statusMsg?.chat?.id, statusMsgId: statusMsg?.id };
  }
}

async function handleSourceCommand(args: string[], msg: MessageContext): Promise<void> {
  const subCmd = args[1];
  
  if (!subCmd || subCmd === "show" || subCmd === "info") {
    const cfg = await getCustomSourceConfig();
    if (cfg) {
      await sendOrEditMessage(msg, `🗄️ <b>自定义插件源</b>\n\n${codeTag(cfg.url)}\n\n使用 <code>${mainPrefix}tpm source remove</code> 清除`);
    } else {
      await sendOrEditMessage(msg, `🗄️ <b>自定义插件源</b>\n\n未设置自定义插件源\n\n使用 <code>${mainPrefix}tpm source add &lt;仓库URL&gt;</code> 设置`);
    }
    return;
  }
  
  if (subCmd === "add") {
    const url = args[2];
    if (!url) {
      await sendOrEditMessage(msg, "❌ 请提供 GitHub 仓库地址\n如: <code>tpm source add https://github.com/xxx/xxx</code>");
      return;
    }
    try {
      new URL(url);
    } catch {
      await sendOrEditMessage(msg, "❌ URL 格式无效");
      return;
    }
    await setCustomSourceConfig(url);
    const statusMsg = await sendOrEditMessage(msg, "🔍 正在验证自定义插件源...");
    try {
      const rawUrl = convertGithubToRawPluginUrl(url);
      const test = await fetchWithRetry(rawUrl, { timeout: 10000 });
      if (test.status !== 200) {
        await clearCustomSourceConfig();
        await sendOrEditMessage(statusMsg, `❌ 自定义插件源验证失败（HTTP ${test.status}）\n请确保仓库包含 plugins.json`);
        return;
      }
      const pluginCount = Object.keys(test.data || {}).length;
      const repoLink = url.replace(/\/?$/, "");
      await reloadAndFinalize(statusMsg,
        `✅ <b>自定义插件源已设置</b>\n\n🔗 ${codeTag(repoLink)}\n📦 包含 ${pluginCount} 个插件\n\n💡 同名插件将优先使用自定义源版本`,
      );
    } catch (error: unknown) {
      await clearCustomSourceConfig();
      await sendOrEditMessage(statusMsg, `❌ 自定义插件源验证失败: ${error instanceof Error ? error.message : String(error)}\n请确认仓库可访问且包含 plugins.json`);
    }
    return;
  }
  
  if (subCmd === "remove" || subCmd === "rm" || subCmd === "del" || subCmd === "delete" || subCmd === "clear") {
    const cfg = await getCustomSourceConfig();
    if (!cfg) {
      await sendOrEditMessage(msg, "当前没有设置自定义插件源");
      return;
    }
    await clearCustomSourceConfig();
    await reloadAndFinalize(
      await sendOrEditMessage(msg, "🗑️ 正在清除自定义插件源..."),
      "✅ 自定义插件源已清除"
    );
    return;
  }
  
  await sendOrEditMessage(msg, `❌ 未知 source 子命令: ${codeTag(subCmd)}\n\n用法:\n• <code>${mainPrefix}tpm source add &lt;url&gt;</code> - 设置\n• <code>${mainPrefix}tpm source remove</code> - 清除\n• <code>${mainPrefix}tpm source</code> - 查看状态`);
}

class TpmPlugin extends Plugin {

  description: string = `<b>📦 TeleBox-Next 插件管理器 (TPM)</b>

<b>🔍 查看插件:</b>
• <code>${mainPrefix}tpm search</code> (别名: <code>s</code>) - 显示远程插件列表
• <code>${mainPrefix}tpm ls</code> (别名: <code>list</code>) - 查看已安装记录
• <code>${mainPrefix}tpm ls -v</code> 或 <code>${mainPrefix}tpm lv</code> - 查看详细记录

<b>⬇️ 安装插件:</b>
• <code>${mainPrefix}tpm i [插件名]</code> (别名: <code>install</code>) - 安装单个插件
• <code>${mainPrefix}tpm i [插件名1] [插件名2]</code> - 安装多个插件
• <code>${mainPrefix}tpm i all</code> - 一键安装全部远程插件
• <code>${mainPrefix}tpm i</code> (回复插件文件) - 安装本地插件文件

<b>🔄 更新插件:</b>
• <code>${mainPrefix}tpm update</code> (别名: <code>updateAll</code>, <code>ua</code>) - 一键更新所有已安装的远程插件
• <code>${mainPrefix}tpm update -f</code> - 强制更新（覆盖本地修改过的插件）

<b>🗑️ 卸载插件:</b>
• <code>${mainPrefix}tpm rm [插件名]</code> (别名: <code>remove</code>, <code>uninstall</code>, <code>un</code>) - 卸载单个插件
• <code>${mainPrefix}tpm rm [插件名1] [插件名2]</code> - 卸载多个插件
• <code>${mainPrefix}tpm rm all</code> - 清空插件目录并刷新本地缓存

<b>⬆️ 上传插件:</b>
• <code>${mainPrefix}tpm upload [插件名]</code> (别名: <code>ul</code>) - 上传指定插件文件

<b>🗄️ 自定义源:</b>
• <code>${mainPrefix}tpm source add &lt;giturl&gt;</code> - 设置自定义插件源（1个）
• <code>${mainPrefix}tpm source remove</code> - 清除自定义插件源
• <code>${mainPrefix}tpm source</code> - 查看当前自定义源`;

  ignoreEdited: boolean = true;

  cmdHandlers: Record<string, (msg: MessageContext) => Promise<void>> = {
    tpm: async (msg) => {
      const text = msg.text;
      const [, ...args] = text.split(" ");
      if (args.length === 0) {
        await sendOrEditMessage(msg, this.description);
        return;
      }
      const cmd = args[0];
      if (cmd === "install" || cmd === "i") {
        await installPlugin(args, msg);
      } else if (
        cmd === "uninstall" ||
        cmd === "un" ||
        cmd === "remove" ||
        cmd === "rm"
      ) {
        const pluginNames = args.slice(1);
        if (pluginNames.length === 0) {
          await msg.edit({ text: "请提供要卸载的插件名称" });
        } else if (pluginNames.length === 1) {
          const name = pluginNames[0].toLowerCase();
          if (name === "all") {
            await uninstallAllPlugins(msg);
          } else {
            await uninstallPlugin(pluginNames[0], msg);
          }
        } else {
          await uninstallMultiplePlugins(pluginNames, msg);
        }
      } else if (cmd === "upload" || cmd === "ul") {
        await uploadPlugin(args, msg);
      } else if (cmd === "search" || cmd === "s") {
        await search(msg);
      } else if (cmd === "list" || cmd === "ls" || cmd === "lv") {
        await showPluginRecords(
          msg,
          ["-v", "--verbose"].includes(args[1]) || cmd === "lv"
        );
      } else if (cmd === "update" || cmd === "updateAll" || cmd === "ua") {
        // Parse force flag
        const force = args.includes("-f") || args.includes("--force");
        await updateAllPlugins(msg, { force });
      } else if (cmd === "source") {
        await handleSourceCommand(args, msg);
      } else {
        await sendOrEditMessage(msg, `❌ 未知命令: ${codeTag(cmd)}\n\n${this.description}`);
      }
    },
  };
}

export default new TpmPlugin();

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args?.[0] !== "install" || args?.length < 2) {
    logger.info("Usage: node tpm.ts install plugin1 plugin2 ...");
  }
  installPlugin(args, {
    edit: async ({ text }: { text: string }) => {
      logger.info(text);
    },
  } as unknown as MtcuteMessageContext)
    .then(() => {
      logger.info("Plugins processed successfully");
    })
    .catch((error) => {
      logger.error("Error processing plugins:", error);
    });
}
