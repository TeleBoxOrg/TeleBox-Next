import { Plugin } from "@utils/pluginBase";
import { getPrefixes } from "@utils/prefixes";
import { thtml as html } from "@mtcute/node";
import type { MessageContext } from "@mtcute/dispatcher";
import { logger, LogLevel } from "@utils/logger";

import { getGlobalClient } from "@utils/runtimeManager";

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];


class LogLevelPlugin extends Plugin {

  description = `📝 日志等级设置工具
  
<b>使用方法：</b>
• <code>${mainPrefix}loglevel [等级]</code> - 设置日志等级
• <code>${mainPrefix}loglevel</code> - 查看当前日志等级

<b>可用等级：</b>
• <code>debug</code> - 调试信息 (所有日志)
• <code>info</code> - 普通信息 (默认)
• <code>warning</code> - 警告及错误
• <code>error</code> - 仅错误
• <code>silent</code> - 静默模式`;

  cmdHandlers = {
    loglevel: this.handleLogLevel.bind(this)
  };

  private async handleLogLevel(msg: MessageContext): Promise<void> {
    const text = (msg.text || "").trim();
    const parts = text.split(/\s+/);
    
    // 查看当前等级
    if (parts.length === 1) {
      const currentLevel = logger.getLevel();
      const levelName = logger.getLevelName(currentLevel);
      await msg.edit({
        text: html(`📋 <b>当前日志等级：</b> <code>${levelName}</code>`),
      });
      return;
    }

    // 设置等级
    const levelStr = parts[1].toLowerCase();
    let newLevel: LogLevel;

    switch (levelStr) {
      case "debug":
        newLevel = LogLevel.DEBUG;
        break;
      case "info":
        newLevel = LogLevel.INFO;
        break;
      case "warning":
      case "warn":
        newLevel = LogLevel.WARNING;
        break;
      case "error":
      case "err":
        newLevel = LogLevel.ERROR;
        break;
      case "silent":
      case "off":
        newLevel = LogLevel.SILENT;
        break;
      default:
        await msg.edit({
          text: html("❌ <b>无效的日志等级</b>\n\n" +
                "💡 可用等级：<code>debug</code>, <code>info</code>, <code>warning</code>, <code>error</code>, <code>silent</code>"),
        });
        return;
    }

    await logger.setLevel(newLevel);
    
    // 尝试动态更新当前客户端的日志等级
    try {
        const client = await getGlobalClient();
        const lvl = logger.getGramJSLogLevel?.();
        const clientLog = (client as unknown as { log?: { mgr?: { level: number } } })?.log;
        if (client && typeof lvl === "string" && clientLog?.mgr) {
            // mtcute LogManager.level 是数字（0=OFF … 5=VERBOSE），不能赋值字符串
            const levelMap: Record<string, number> = {
                debug: 4,
                info: 3,
                warn: 2,
                error: 1,
                none: 0,
            };
            clientLog.mgr.level = levelMap[lvl] ?? 3;
        }
    } catch (e: unknown) {
      logger.error("[loglevel] 忽略客户端尚未初始化的错误:", e);
        // 忽略客户端尚未初始化的错误
    }

    await msg.edit({
      text: html(`✅ <b>日志等级已设置为：</b> <code>${logger.getLevelName(newLevel)}</code>\n` +
            `🔄 客户端日志等级已同步更新`),
    });
  }
}

export default new LogLevelPlugin();
