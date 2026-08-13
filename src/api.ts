/**
 * Тонкий клиент публичного API.
 *
 * Отдельно от инструментов MCP: инструменты описывают, что модель может
 * сделать, а этот файл знает, как это делается по HTTP. Смешивать одно с
 * другим означает переписывать разбор ответов в каждом инструменте.
 */

const DEFAULT_BASE = "https://tempmailgenerator.net";

export type Mailbox = {
  id: string;
  address: string;
  createdAt: string;
  expiresAt: string;
};

export type MessageSummary = {
  id: string;
  from: string;
  fromName: string | null;
  subject: string;
  preview: string;
  receivedAt: string;
  seen: boolean;
  attachments: { id: string; filename: string; sizeBytes: number }[];
};

export type MessageFull = MessageSummary & {
  text: string | null;
  html: string | null;
};

export type CodeResult = {
  code: string | null;
  link: string | null;
  message: { id: string; from: string; subject: string; receivedAt: string };
};

/** Ошибка с кодом из API: по нему инструмент решает, что сказать модели. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class TempMailApi {
  private readonly base: string;
  private readonly key: string;

  constructor(key: string, base?: string) {
    this.key = key;
    this.base = (base ?? DEFAULT_BASE).replace(/\/+$/, "");
  }

  async createMailbox(input: { localPart?: string; domainId?: string }): Promise<Mailbox> {
    const body = await this.call<{ mailbox: Mailbox }>("POST", "/api/v1/mailboxes", input);
    return body.mailbox;
  }

  async deleteMailbox(id: string): Promise<void> {
    await this.call("DELETE", `/api/v1/mailboxes/${encodeURIComponent(id)}`);
  }

  async listMessages(mailboxId: string): Promise<MessageSummary[]> {
    const body = await this.call<{ messages: MessageSummary[] }>(
      "GET",
      `/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/messages`,
    );
    return body.messages;
  }

  async readMessage(messageId: string): Promise<MessageFull> {
    const body = await this.call<{ message: MessageFull }>(
      "GET",
      `/api/v1/messages/${encodeURIComponent(messageId)}`,
    );
    return body.message;
  }

  async waitForCode(
    mailboxId: string,
    options: { wait?: number; from?: string; since?: string },
  ): Promise<CodeResult> {
    const query = new URLSearchParams();
    if (options.wait !== undefined) query.set("wait", String(options.wait));
    if (options.from) query.set("from", options.from);
    if (options.since) query.set("since", options.since);

    return this.call<CodeResult>(
      "GET",
      `/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/code?${query.toString()}`,
    );
  }

  async listDomains(): Promise<{ id: string; domain: string }[]> {
    const body = await this.call<{ domains: { id: string; domain: string }[] }>(
      "GET",
      "/api/v1/domains",
    );
    return body.domains;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    /*
     * Таймаут на стороне клиента больше самого долгого ожидания сервера.
     *
     * Эндпоинт кода держит соединение до двух минут по нашей же просьбе, и
     * оборвать его раньше значит потерять письмо, которое вот-вот придёт.
     */
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.key}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(150_000),
    });

    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};

    if (!response.ok) {
      const error = parsed["error"] as { code?: string; message?: string } | undefined;
      throw new ApiError(
        error?.code ?? "unknown",
        error?.message ?? `HTTP ${response.status}`,
        response.status,
      );
    }

    return parsed as T;
  }
}
