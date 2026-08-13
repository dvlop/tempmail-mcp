#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ApiError, TempMailApi } from "./api.js";

/**
 * MCP-сервер временной почты.
 *
 * Задача, ради которой он существует: агент проходит регистрацию где-то, где
 * нужен адрес и код из письма. Без такого сервера это делается руками человека
 * посреди автоматической цепочки, то есть цепочка перестаёт быть автоматической.
 *
 * Инструментов намеренно мало. Модель выбирает из короткого списка заметно
 * увереннее, чем из полного отражения HTTP-интерфейса, а всё, что не нужно
 * агенту (список доменов, пометки прочтения), только путает выбор.
 */

const KEY = process.env["TEMPMAIL_API_KEY"];
const BASE = process.env["TEMPMAIL_BASE_URL"];

if (!KEY) {
  console.error(
    "TEMPMAIL_API_KEY не задан. Ключ выдаётся в личном кабинете: https://tempmailgenerator.net/account/",
  );
  process.exit(1);
}

const api = new TempMailApi(KEY, BASE);

const server = new McpServer({
  name: "tempmail",
  version: "0.1.0",
});

/** Ответ инструмента. Ошибки возвращаются текстом: модель должна их прочитать, а не упасть. */
function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

async function guarded<T>(action: () => Promise<T>, describe: (value: T) => string) {
  try {
    return text(describe(await action()));
  } catch (error) {
    if (error instanceof ApiError) {
      return text(`Ошибка ${error.code}: ${error.message}`);
    }
    if (error instanceof Error && error.name === "TimeoutError") {
      return text("Запрос не уложился в таймаут. Попробуйте ещё раз с меньшим ожиданием.");
    }
    throw error;
  }
}

server.registerTool(
  "create_mailbox",
  {
    title: "Create a disposable mailbox",
    description:
      "Create a temporary email address. Returns the address to paste into a signup form and the id used by the other tools. Without arguments you get a random name on a random domain, which is what you usually want.",
    inputSchema: {
      localPart: z
        .string()
        .optional()
        .describe("Name before the @, if a specific one is needed. Random when omitted."),
    },
  },
  async ({ localPart }) =>
    guarded(
      () => api.createMailbox(localPart ? { localPart } : {}),
      (mailbox) =>
        `Address: ${mailbox.address}\nMailbox id: ${mailbox.id}\nExpires: ${mailbox.expiresAt}`,
    ),
);

server.registerTool(
  "wait_for_code",
  {
    title: "Wait for the confirmation code",
    description:
      "Wait for an email to arrive and return the confirmation code and activation link extracted from it. Call this right after triggering the signup. It blocks until the message lands, so there is no need to poll or to sleep between calls.",
    inputSchema: {
      mailboxId: z.string().describe("Mailbox id from create_mailbox"),
      wait: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe("Seconds to wait, default 30, maximum 120"),
      from: z
        .string()
        .optional()
        .describe("Only accept messages whose sender contains this text"),
      since: z
        .string()
        .optional()
        .describe("ISO timestamp: ignore messages older than this, to skip leftovers"),
    },
  },
  async ({ mailboxId, wait, from, since }) =>
    guarded(
      () =>
        api.waitForCode(mailboxId, {
          ...(wait !== undefined ? { wait } : {}),
          ...(from ? { from } : {}),
          ...(since ? { since } : {}),
        }),
      (result) =>
        [
          `Code: ${result.code ?? "not found in this message"}`,
          `Link: ${result.link ?? "none"}`,
          `From: ${result.message.from}`,
          `Subject: ${result.message.subject}`,
          `Message id: ${result.message.id}`,
        ].join("\n"),
    ),
);

server.registerTool(
  "list_messages",
  {
    title: "List messages in a mailbox",
    description:
      "List what has arrived in a mailbox, newest first, with a short preview of each. Use it when the code extraction found nothing and you need to look at the mail yourself.",
    inputSchema: {
      mailboxId: z.string().describe("Mailbox id from create_mailbox"),
    },
  },
  async ({ mailboxId }) =>
    guarded(
      () => api.listMessages(mailboxId),
      (messages) =>
        messages.length === 0
          ? "No messages yet."
          : messages
              .map(
                (message) =>
                  `${message.id}\n  from: ${message.from}\n  subject: ${message.subject}\n  ${message.preview}`,
              )
              .join("\n\n"),
    ),
);

server.registerTool(
  "read_message",
  {
    title: "Read a message",
    description:
      "Return the full body of one message, plain text where available. Use it when the preview is not enough or when the code sits in an unusual place.",
    inputSchema: {
      messageId: z.string().describe("Message id from list_messages or wait_for_code"),
    },
  },
  async ({ messageId }) =>
    guarded(
      () => api.readMessage(messageId),
      (message) =>
        [
          `From: ${message.from}`,
          `Subject: ${message.subject}`,
          `Received: ${message.receivedAt}`,
          "",
          // Текст предпочтительнее разметки: модели нужен смысл письма, а HTML
          // раздувает ответ в разы и почти ничего к смыслу не добавляет.
          message.text ?? message.html ?? "(empty body)",
        ].join("\n"),
    ),
);

server.registerTool(
  "delete_mailbox",
  {
    title: "Delete a mailbox",
    description:
      "Delete the mailbox and everything in it once you are done. Not required, since mailboxes expire on their own in 24 hours, but polite and it frees your quota.",
    inputSchema: {
      mailboxId: z.string().describe("Mailbox id from create_mailbox"),
    },
  },
  async ({ mailboxId }) =>
    guarded(
      async () => {
        await api.deleteMailbox(mailboxId);
        return null;
      },
      () => "Deleted.",
    ),
);

const transport = new StdioServerTransport();
await server.connect(transport);
