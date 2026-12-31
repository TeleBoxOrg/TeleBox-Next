import {
  listCommands,
  getPluginEntry,
} from "@utils/pluginManager";
import { getPrefixes } from "@utils/prefixes";
import { Plugin } from "@utils/pluginBase";
import { readDisplayVersion } from "@utils/teleboxInfoHelper";
import { thtml as html } from "@mtcute/node";
import type { MessageContext } from "@mtcute/dispatcher";
import { AliasDB } from "@utils/aliasDB";
import { logger } from "@utils/logger";
import { getErrorMessage } from "@utils/errorHelpers";
import { htmlEscape } from "@utils/htmlEscape";

/* ============================================================
 * Entity Planner: 管理 Telegram 100 个 Entity 的限制
 * ============================================================ */

class EntityPlanner {
  private readonly LIMIT = 100;          // 更新为 Telegram 当前上限
  private used = 0;

  consume(count: number) {
    this.used += count;
  }

  canFit(count: number): boolean {
    return this.used + count <= this.LIMIT;
  }
}

/* ============================================================
 * Utils
 * ============================================================ */

/* ============================================================
 * Formatter Logic
 * ============================================================ */

function formatCommandsSafely(
  commands: string[],
  aliasDB: AliasDB,
  prefix: string,
  planner: EntityPlanner
): { text: string } {
  const result: string[] = [];

  for (const cmd of commands) {
    const alias = aliasDB.getOriginal(cmd) || [];
    const need = 1 + alias.length;
    let text = "";

    if (planner.canFit(need)) {
      planner.consume(1);
      text = `<code>${prefix}${htmlEscape(cmd)}</code>`;
      if (alias.length) {
        const aliasText = alias.map(a => {
          planner.consume(1);
          return `<code>${htmlEscape(a)}</code>`;
        }).join(", ");
        text += ` (${aliasText})`;
      }
    } else {
      text = `${htmlEscape(prefix)}${htmlEscape(cmd)}`;
      if (alias.length) text += ` (${alias.map(a => htmlEscape(a)).join(", ")})`;
    }
    result.push(text);
  }

  return { text: result.join(" • ") };
}

function formatBasicCommands(
  commands: string[],
  planner: EntityPlanner
): { text: string } {
  const aliasDB = new AliasDB();
  const singles: string[] = [];

  for (const cmd of commands.sort()) {
    const entry = getPluginEntry(cmd);
    if (!entry?.plugin?.cmdHandlers) continue;
    const keys = Object.keys(entry.plugin.cmdHandlers);
    if (keys.length === 1 && keys[0] === cmd) {
      singles.push(cmd);
    }
  }

  let displayCommands = singles;

  // 回退策略：如果严格意义上的“单命令插件”为空，
  // 则展示所有非别名、非子命令的顶层命令，避免首页错误显示“暂无基础命令”。
  if (displayCommands.length === 0) {
    const fallback = new Set<string>();
    for (const cmd of commands.sort()) {
      const entry = getPluginEntry(cmd);
      if (!entry?.plugin?.cmdHandlers) continue;
      if (entry.original) continue; // 跳过别名
      if (cmd.includes(" ")) continue; // 跳过子命令
      fallback.add(cmd);
    }
    displayCommands = [...fallback];
  }

  planner.consume(1);
  const { text } = formatCommandsSafely(displayCommands, aliasDB, "", planner);
  aliasDB.close();

  if (!text) return { text: "暂无基础命令" };
  return { text: `📋 <b>基础命令:</b> ${text}` };
}

function formatModuleCommands(
  commands: string[],
  planner: EntityPlanner
): { text: string } {
  const aliasDB = new AliasDB();
  const groups = new Map<string, string[]>();

  for (const cmd of commands.sort()) {
    const entry = getPluginEntry(cmd);
    if (!entry?.plugin?.cmdHandlers) continue;
    const keys = Object.keys(entry.plugin.cmdHandlers).sort();
    if (keys.length > 1) {
      groups.set(keys[0], keys);
    }
  }

  if (!groups.size) {
    aliasDB.close();
    return { text: "" };
  }

  // 优先级预留：1.顶部BOLD 2.blockquote 3.结尾提示CODE
  planner.consume(3);
  for (const _ of groups.keys()) {
    if (planner.canFit(1)) planner.consume(1);
  }

  const lines: string[] = [];
  for (const [main, subs] of groups) {
    const { text } = formatCommandsSafely(subs, aliasDB, "", planner);
    lines.push(`<b>${htmlEscape(main)}:</b> ${text}`);
  }

  aliasDB.close();
  return {
    text: `🔧 <b>功能模块:</b>\n<blockquote expandable>${lines.join("\n")}\n</blockquote>`,
  };
}

const prefixes = getPrefixes();
const mainPrefix = prefixes[0];

class HelpPlugin extends Plugin {

  description = "查看帮助信息和可用命令列表";

  cmdHandlers = {
    help: this.handleHelp,
    h: this.handleHelp,
  };

  private async handleHelp(msg: MessageContext) {
    try {
      const args = msg.text.split(" ").slice(1);
      const commands = listCommands();

      /* ================= 主帮助信息 (消息1) ================= */
      if (args.length === 0) {
        const mainPlanner = new EntityPlanner();
        // 预扣：header bold(1) + 前缀数量 + prefixLine bold(1) + helpTip codes(2) + links(5)
        mainPlanner.consume(1 + prefixes.length + 1 + 2 + 5);

        const header = `🚀 <b>TeleBox-Next v${htmlEscape(readDisplayVersion())}</b> | ${commands.length} 个命令`;
        const basic = formatBasicCommands(commands, mainPlanner);
        const prefixLine = `❕ <b>指令前缀：</b> ${prefixes.map(p => `<code>${htmlEscape(p)}</code>`).join(" • ")}`;
        const helpTip = `💡 <code>${mainPrefix}help [命令]</code> 查看详情 | <code>${mainPrefix}tpm search</code> 显示远程插件列表`;
        const links = `🔗 <a href='https://github.com/TeleBoxOrg/TeleBox-Next'>📦仓库</a> | <a href='https://github.com/TeleBoxOrg/TeleBox-Next-Plugins'>🔌插件</a> | <a href='https://t.me/teleboxdevgroup'>👥群组</a> | <a href='https://t.me/teleboxdev'>📣频道</a> | <a href='https://telegra.ph/TeleBox-插件列表-03-03'>📚插件列表</a>`;

        await msg.edit({
          text: html([header, "", basic.text, "", prefixLine, helpTip, links].join("\n")),
          disableWebPreview: true,
        });

        /* ================= 模块列表 (消息2) ================= */
        const modulePlanner = new EntityPlanner();
        const modules = formatModuleCommands(commands, modulePlanner);

        if (modules.text) {
          await msg.replyText(
            html(modules.text + `\n💡 使用 <i><code>${mainPrefix}help [模块名]</code></i> 查看具体模块的使用方法`),
            { disableWebPreview: true }
          );
        }
        return;
      }

      /* ================= 单个命令/模块详情 ================= */
      const command = args[0].toLowerCase();
      const pluginEntry = getPluginEntry(command);

      if (!pluginEntry?.plugin) {
        await msg.edit({
          text: html(`❌ 未找到命令 <code>${htmlEscape(command)}</code>\n\n💡 使用 <code>${mainPrefix}help</code> 查看所有命令`),
        });
        return;
      }

      const plugin = pluginEntry.plugin;
      const aliasDB = new AliasDB();
      const planner = new EntityPlanner();
      planner.consume(6);

      const { text: cmdText } = formatCommandsSafely(
        Object.keys(plugin.cmdHandlers).sort(),
        aliasDB,
        mainPrefix,
        planner
      );
      aliasDB.close();

      let description: string;
      if (!plugin.description) description = "暂无描述信息";
      else if (typeof plugin.description === "string") description = plugin.description.replace(/\\n/g, "\n").replace(/\n/g, "\n");
      else {
        try {
          const d = await plugin.description({ plugin: pluginEntry });
          description = typeof d === "string" ? d.replace(/\\n/g, "\n").replace(/\n/g, "\n") : "生成描述信息出错";
        } catch (e: unknown) {
          description = "生成描述信息出错";
        }
      }

      let cronInfo = "";
      if (plugin.cronTasks && Object.keys(plugin.cronTasks).length) {
        const cronTasks = Object.entries(plugin.cronTasks)
          .map(([k, v]) => `• <code><b>${htmlEscape(k)}:</b></code> ${v.description} <code>(${htmlEscape(v.cron)})</code>`)
          .join("\n");
        cronInfo = `\n📅 <b>定时任务:</b>\n${cronTasks}\n`;
      }

      await msg.edit({
        text: html([
          `🔧 <b>${htmlEscape(command.toUpperCase())}</b>`,
          "",
          `📝 <b>功能描述:</b>`,
          description,
          "",
          `🏷️ <b>命令:</b>`,
          cmdText,
          "",
          `⚡ <b>使用方法:</b>`,
          `<code>${mainPrefix}${command} [参数]</code>`,
          cronInfo,
          `💡 <i>提示: 使用</i> <code>${mainPrefix}help</code> <i>查看所有命令</i>`,
        ].join("\n")),
        disableWebPreview: true,
      });
    } catch (e: unknown) {
      logger.error("Help plugin error:", e);
      const errMsg = getErrorMessage(e);
      const errorMsg = errMsg?.length > 100 ? errMsg.substring(0, 100) + "..." : errMsg;
      await msg.edit({
        text: html([
          "⚠️ <b>系统错误</b>",
          "",
          "📋 <b>错误详情:</b>",
          `<code>${htmlEscape(errorMsg || "未知系统错误")}</code>`,
          "",
          "🔧 <b>解决方案:</b>",
          "• 稍后重试命令",
          "• 重启 TeleBox-Next 服务",
          "• 检查插件配置是否正确",
          "• 查看控制台获取详细日志",
          "",
          "🆘 <a href='https://github.com/TeleBoxOrg/TeleBox-Next/issues'>反馈问题</a>",
        ].join("\n")),
      });
    }
  }
}

export default new HelpPlugin();
